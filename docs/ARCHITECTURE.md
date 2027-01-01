# Architecture

## Components

### Express API

`server.js` is now a small composition/compatibility entrypoint. It creates the app, starts the local listener, and re-exports the helpers used by tests and Electron. The actual server implementation lives under `src/server/`:

- `app.js`: Express app factory and middleware/route registration;
- `config.js`: process-env derived configuration, paths, and ID patterns;
- `middleware/security.js`: Host/origin checks, CORS policy, and paired-extension authorization;
- `middleware/security-headers.js`: Content Security Policy, Permissions Policy, frame/referrer, and MIME-sniffing headers;
- `http/collection-response.js`: offset pagination metadata, `Link` headers, and ETag/conditional-response helpers;
- `routes/`: route-level HTTP wiring for health, extension pairing, active-session, folders, sessions/messages/search, and trash;
- `services/`: session orchestration, extension pairing/authentication, search, export formatting, metadata-only context estimates (`context-estimate-service.js`), summary formatting, pure rolling-compaction planning (`compaction-planner.js`), server-side expiring plan storage (`compaction-plan-store.js`), compaction relationship/conflict/suffix helpers (`compaction-state.js`), the incremental plan and batch service (`compaction-plan-service.js`), and shared compaction memory/snapshot contracts (`compaction-contract.js`) with deterministic Markdown rendering and digest validation;
- `storage/`: symlink-resistant JSON reads/writes, atomic writes, file locks, mutation recovery, folder/state/session queries, storage-change events, and the derived session index;
- `validation.js`, `ids.js`, and `errors.js`: shared validation, ID/date helpers, and error handling.

The API exposes endpoints for folders, sessions, messages, trash, search, export, and active-session state.

Current hardening includes:

- loopback host binding by default;
- trusted-origin checks before CORS;
- short-lived browser-extension pairing codes with tokens bound to extension IDs and stored server-side only as SHA-256 hashes;
- optional manual-token fallback via `LOCAL_CHAT_AUTH_TOKEN` and optional extension-ID allowlisting via `LOCAL_CHAT_EXTENSION_IDS`;
- route ID validation;
- atomic JSON writes;
- private POSIX storage permissions (`0700` directories and `0600` files), including a startup migration for existing data;
- per-file write locks around read-modify-write operations;
- a process-wide mutation coordinator plus a persistent recovery journal for multi-file trash, restore, folder-delete, permanent-delete, compaction commit, paired message mirroring, and paired message edit/delete workflows;
- payload-bound idempotency keys for extension auto-save messages.

Memory checkpoints live inside the compacted child as a bounded array of up to five prior revisions. Each contains one summary and the digest and boundary of its cumulative parent prefix. The child write atomically replaces memory, suffix and checkpoint history. The paired mutation journal guards the parent and child before and after states, so replay can finish an interrupted write without duplicating a revision or overwriting an independent change. Trashing moves the checkpoint array with its child and permanent deletion removes it with the record.

Archive edits and deletes verify retained checkpoint digests against the updated prefix and erase invalid current memory. The mutation coordinator also cleans derived copies in detached trash and conflict backups before publishing the parent change. An archive edit with no attached child still uses a recovery journal. Replaying a pending purge precedes normal reads and subsequent mutations. Rebuild uses the expiring plan store and commits the exact verified boundary once after all bounded batches validate. Newer append-only messages stay in the canonical archive and the reconstructed child suffix.

The canonical parent owns optional `pinnedMemory` with a numeric revision and an ordered array. Linked pins store a stable pin ID and canonical message ID. Standalone notes store user text. Pin operations run under the global mutation lock after journal recovery and write through the atomic session store. Archive edits and deletes advance the pin revision as part of the same journaled change. Compaction history and derived records carry no pin copies. Continuation assembly resolves pins from the current parent and accounts for their serialized bytes before measuring the remaining context.

Before journaling archive edits or permanent deletion, cleanup identifies related copies using parent/child IDs and checks the complete set of targets. Parents retain detached child IDs so broken child and backup files can still be attributed after detachment. Older records may need a discovery pass over trash and conflict backups. That pass validates full session records only when ownership is established. A new journal records the exact paths by ID and the expected digests, so replay reads only its targets and accepts already scrubbed or deleted copies. Older journals use the same ownership checks during replay. If a known target is damaged before journaling, the operation fails before any deletion. If damage appears after journaling, recovery preserves the pending intent for repair. An unreadable legacy file with no remaining ownership evidence stays untouched. If repaired, a compacted child whose parent is gone is omitted from Trash listings and remains unavailable for session reads, exports, and restoration. File-by-file deletion of an unidentified damaged legacy copy requires ownership evidence.

A compacted session read from Trash checks its parent under the mutation coordinator. The preview hides unverified memory and uses the current parent suffix. An independently changed child copy remains inspectable when the original shared revision can still be proved from the parent's messages. The preview changes only the response. A stale continuation export fails and the archive export reads the current parent. Paired and detached restoration verify V1 coverage using the digest saved at compaction or the prefix evidence saved at detachment. Reattachment saves verified V1 coverage before removing detachment evidence so subsequent replay can verify it. With neither proof, restoration invalidates the summary and preserves the canonical messages. Paired trash moves record evidence for shared continuation copies. Restore checks both copies before journaling and again in recovery. A proven shared copy can be rebuilt from the archive, while ambiguous divergence leaves both files intact for conflict resolution.

### Web UI

`public/` is a vanilla JavaScript single-page UI served by Express. It is intentionally dependency-light and uses the same API as the extension. The old monolithic `public/app.js` has been replaced by native ES modules under `public/app/` and a single browser entrypoint:

- `main.mjs`: small browser bootstrap/composition root;
- `api.mjs`: fetch wrapper and API error handling;
- `state.mjs`: initial state, DOM element lookup, formatting helpers, and sender-name helpers;
- `render.mjs`: folder/session/trash/message rendering and sidebar state;
- `message-navigator.mjs`: right-side user-message markers, hover/focus previews, active-turn tracking, and jump navigation;
- `compaction-copies.mjs` compares parent and compacted message copies for web export, server export and compaction planning.
- `export.mjs`: deterministic continuation-context assembly and measurement shared with the server exporter, including v1/v2 validated summaries, optional pinned/retrieved sections, retained parent history from the verified cutoff, stale-coverage rejection, and separate full-archive support;
- `modals.mjs`: shared edit/prompt/search dialog state, focus containment, and focus restoration;
- `clipboard.mjs`: chat/message Markdown copy helpers and fenced-code copying;
- `controllers.mjs`: small controller composition root;
- `controllers/sessions.mjs`: session open/create/rename/pin/trash/restore workflows;
- `controllers/folders.mjs`: folder create/rename/delete/select and trash-section toggle behavior;
- `controllers/pinned-memory.mjs`: pin management and continuation preview with revision-checked copy;
- `controllers/checkpoint-history.mjs`: local revision listing, text preview, and confirmed restoration;
- `controllers/messages.mjs`: message create/edit/delete and edit-modal coordination;
- `controllers/active-session.mjs`: local/extension active-session persistence and external sync;
- `controllers/search.mjs`: recent-chat loading, debounced indexed search, highlighted snippets, and result opening;
- `events.mjs`: event delegation and keyboard wiring;
- `markdown.mjs`: escaping, URL sanitization, tables, lists, language-aware fenced-code headers/copy controls, and inline formatting.

`public/index.html` loads only `<script type="module" src="./app/main.mjs"></script>`, so browser execution no longer depends on global `window.LocalChat*` script ordering. Compacted v2 sessions render sanitized memory sections as keyboard-accessible expandable controls with covered and retained counts; v1 summaries remain readable as sanitized Markdown, and stale coverage shows an explicit status instead of stale content.

### Browser extension

The extension is split into:

- `local-api.js`: shared loopback-only local API URL validation;
- `background.js`: paired local API calls, protected extension storage, local context settings with cross-tab broadcasts, tab-scoped session storage for observed context metadata, request timeouts, message routing, and the structured-compaction persistence bridge;
- `providers/*.js`: provider-specific host matching, conversation identities, turn selectors, content selectors, and sender/container preferences;
- `content-providers.js`: provider adapter registry used by Node tests and the browser runtime;
- `content-dom.js`: shared DOM/extraction orchestration used by tests and the runtime;
- `content-diagnostics.js`: privacy-preserving provider health reporting for selector hits, message discovery, sender inference, and extraction coverage;
- `compaction-prompt-v2.js`: shared V2 prompt serializer used by both the extension protocol and server planner token accounting, including escaped data blocks for focus, structured previous memory and attributed messages, with fixed protocol instructions, request identity and optional summary target;
- `compaction-preferences.js`: shared preset definitions and validation. The background worker keeps explicitly saved defaults in protected `chrome.storage.local`. The sidebar dialog keeps focus in memory for the selected conversation and uses local preview plans. The server captures the effective configuration and request ceiling in its expiring plan store. Later batches reuse it and the original coverage, and the continuation estimate measures the retained suffix and pinned context separately from request capacity;
- `content-compaction.js`: versioned provider compaction prompt/response contracts for V1 and V2, request-ID generation, strict matching-envelope parsing with V2 structured-memory and duplicate-property validation, and local API payload conversion;
- `content-compaction-workflow.js`: V2 Compact orchestration across planning, guarded composer sends, stable response validation, intermediate batches, one final commit, conditional activation and protocol-turn hiding;
- `background-fresh-chat.js` and `fresh-chat-handoff.js`: expiring worker-local transfer bindings and revision checks for fresh provider destinations;
- `content-fresh-chat.js`: fresh composer review flow, manual fallback, and first-submission capture coordinated with autosave;
- `content-message-save.js`: selected-text preference, provider clipboard capture/restoration, DOM fallback, and visible-message-container filtering for manual/autosave extraction;
- `content-autosave.js`: submission identity, captured archive targets, assistant-readiness tracking, ordered archive writes, and idempotent retries;
- `content-context-meter.js`: shared context settings validation, per-provider/model window resolution, threshold evaluation, conversation identity hashing, dismissal tracking, and metadata-only observed-usage persistence;
- `content-sidebar.js`: local sidebar replacement, provider-sidebar hiding/restoration, folder/session rendering, refresh, session-selection behavior, compact context meter with expandable details, settings UI, dismissible compaction suggestions without duplicate primary actions, debounced revision-bound estimate refresh, send-evidence-gated new-chat baseline migration, and revalidated asynchronous observed-state updates;
- `content-composer.js`: composer detection, transcript insertion, attachment checks, verified insertion and conditional session activation, Load past conversations modal/search behavior, draft protection, context-budget measurement/dialog, and top active-folder controls;
- `content-runtime.js`: local-app availability checks, auto-save toggle state/UI, Save local button target selection/injection, and content-script runtime scheduling;
- `content.js`: small bootstrap/coordinator that wires the DOM, message-save, autosave, sidebar, composer, compaction workflow, and runtime modules together;
- `popup.*`: loopback local API URL and pairing-code configuration.

The content-script runtime remains the largest maintenance risk because provider UIs change often. Reduced DOM fixtures cover provider extraction and Save local injection behavior, mutation tests vary neutral wrappers and presentation-oriented attributes, and the popup can request a privacy-preserving live adapter diagnostic report from the active provider tab. Provider-specific selectors and sender/container preferences now live in `providers/*.js`, `content-dom.js` keeps shared extraction and markdown conversion testable, `content-message-save.js` isolates clipboard/manual extraction behavior, `content-autosave.js` isolates autosave timing/dedupe state, `content-sidebar.js` isolates local sidebar replacement and the context meter, `content-context-meter.js` holds shared estimate/settings logic, `content-composer.js` isolates composer loading plus modal/search behavior, and `content-runtime.js` isolates app availability, auto-send toggle coordination, and Save local injection from the bootstrap coordinator.

A send-button press holds a provisional draft and transcript position until a matching click or form submission confirms the exchange and captures its local archive target. Cancellation, an independent gesture, and a changed draft discard the provisional capture. Confirmed pointer, keyboard, form and DOM routes share one document-local exchange ID until a new draft or provider turn identifies the next send. Provider turn positions and the pre-submit transcript help associate delayed or replaced DOM nodes with the original exchange. Prompt and reply use separate keys derived from the exchange ID. Autosave keeps the chosen local target and request payload across extraction and an uncertain transport retry. The server still binds every key to its payload and retains deleted-message tombstones. Archives created with earlier keys remain readable.

### Electron shell

`electron/main.js` starts the same Express server on `127.0.0.1`, stores user data in Electron's app data directory, and opens the local UI in a sandboxed BrowserWindow. `electron/security.js` isolates navigation/external-link policy from Electron APIs so it can be unit-tested, while `electron/server-lifecycle.js` coordinates graceful HTTP shutdown before the app exits. Renderer-created child windows are denied, top-level navigation is limited to the local app document, and only allowlisted external URL schemes are delegated to the operating system.

## Storage layout

```text
data/
  .compaction-conflicts/  # private copies preserved during explicit conflict resolution
  .session-index.json     # derived summary/Bloom search index; safe to delete and rebuild
  .mutation-journal.json  # present only while a recoverable multi-file mutation is in progress
  extension-auth.json     # paired extension IDs and SHA-256 token hashes
  app-state.json
  folders.json
  YYYY-MM-DD/
    chat_<timestamp>_<random>.json
  trash/
    chat_<timestamp>_<random>.json
```

The format is intentionally inspectable and portable. Every chat file contains metadata and a `messages` array. A derived `.session-index.json` file stores only summary metadata, filesystem signatures, and a fixed-size Bloom search projection; canonical chat JSON remains authoritative, and a missing or malformed index is rebuilt. In-app file writes/deletes invalidate only the affected index entry, while periodic full reconciliation detects manual edits made outside the app. On macOS and Linux, the app creates data directories with mode `0700`, creates JSON and temporary files with mode `0600`, and tightens existing regular files during startup without following symlinks. Windows does not expose equivalent POSIX mode bits, so access remains governed by the user's Windows account and filesystem ACLs.

Multi-file mutations are serialized through a process-wide coordinator. Before changing more than one storage record, the server writes a small intent journal and flushes atomic file/directory metadata where supported. If the process stops after only part of a trash, restore, folder-delete, permanent-delete, compaction commit, paired message mirror, or paired message edit/delete workflow, startup replays the idempotent operation and removes the journal only after the intended state is complete. Compaction journals carry the exact covered boundary and validated V2 snapshot metadata; recovery verifies the snapshot against the current parent before reconstructing the child suffix. New compaction and paired message journals record digests of both files before and after the operation. Replay accepts only the initial pair, the expected intermediate pair in write order, or the completed pair. Unexpected changes stop recovery and preserve the journal. Session reads and continuation exports share the coordinator with mutations. Corrupted journal data is rejected rather than discarded.

## Scaling and future directions

The largest structural blockers have now been reduced: the server has focused route/service/storage modules, the browser content script is split by responsibility, and the web UI uses native ES modules without global script ordering. The controller layer has also been split by domain under `public/app/controllers/`, while `controllers.mjs` remains a small composition root.

Large-archive listing and search use the derived session index, including dirty-entry invalidation, Bloom-filter candidate pruning, offset pagination, and revision-based conditional responses. `/api/sessions` preserves its legacy unpaginated body when no page parameters are supplied; newer callers can request bounded windows without changing the array response type. Search walks sorted Bloom candidates and stops after the requested exact-match page plus one look-ahead result. Session-index revisions back process-local ETags, so unchanged extension/web refreshes can return `304` without repeating transcript-level search work. If archive sizes eventually justify a larger migration, SQLite/FTS can still be evaluated as an optional storage backend while retaining JSON import/export.

The current test suite covers large-archive index invalidation/search pruning, pagination/ETag revalidation and client cache invalidation, server API/storage behavior, crash-recovery injection for multi-file mutations, security boundaries, concurrent writes, idempotency, markdown rendering and code-block copying, the chat-search modal, message navigation and per-message hover actions, web UI API/render/controller/event seams, a browser-level jsdom flow through the real web UI runtime, native ES module entrypoint loading, extension background API calls, provider-adapter resolution, content-script DOM fixtures plus mutation-resistance and diagnostics for provider extraction/injection, manual clipboard/message extraction, autosave idempotency/dedupe behavior, sidebar fixture behavior, composer/load-past modal behavior, runtime behavior for auto-send toggles, local-app availability, Save local delegation, dependency-free Electron navigation/security/shutdown helpers, a packaged-Electron launch smoke test, web UI accessibility contracts, modal focus behavior, browser-level accessibility assertions, and Chromium layout regression checks for the compact sidebar context meter in normal, unknown-window, suggestion, and warning states at narrow sidebar widths.

## Quality gates

The repo now has public-portfolio quality gates:

- ESLint flat config in `eslint.config.mjs` for Node, browser, WebExtension, CommonJS, and native ES module files.
- Prettier config in `.prettierrc.json` with `.prettierignore` for generated/runtime artifacts.
- `npm run verify` runs linting, format checks, syntax checks, unit/jsdom tests, the required web Playwright smoke test, the real browser-extension compaction E2E workflow, and a packaged-Electron launch smoke test built with `electron-builder --dir`.
- `e2e/playwright-smoke.mjs` starts the real local server against an isolated temporary data directory and drives the actual web UI in Chromium, including accessible-name/ARIA checks and modal focus containment/restoration.
- `e2e/compaction-workflow.mjs` loads the real Manifest V3 extension in an isolated Chromium profile, pairs it to an isolated server, and drives the compact/continue/export/render/lifecycle plus malformed-response and cancellation paths against a controlled ChatGPT fixture. Load past coverage checks exact text, drafts, attachments, partial insertion, stale exports, competing selections and subsequent autosave routing.
- The required smoke test fails when Chromium is unavailable and also rejects uncaught page errors, browser `console.error` messages, and failed network requests.
- `npm run test:smoke:optional` is available only for lightweight local development where a missing browser may be skipped.
- CI installs Chromium with Playwright and runs `xvfb-run -a npm run verify` on Linux so the packaged Electron smoke test has a display; it never uses the optional smoke command.

## Automatic compaction coordination

`content-autosave.js` supplies a completed exchange only when a trusted provider submission matches both successful local saves and the newest completed assistant turn. `content-automation.js` verifies consecutive rendered provider turns from a known empty chat. The worker stores fingerprints, counts, estimates and local message identifiers in protected extension storage. Local archive size, copied context, settings writes and sidebar renders do not count as provider activity.

`background-automation.js` serializes worker access to consent, crossing state and the lease. Consent is bound to the configured local API origin, provider conversation identity and canonical archive. A 20-second renewable lease binds a run to its tab, document and active session. Manual provider compaction also acquires the lease. The worker persists a single-use, short-lived dispatch permit before the content script can click Send. A local Disable invalidates the pending run synchronously. The worker serializes relevant settings writes with consent invalidation, and writes revocations before publishing the new settings. Returning to an earlier configuration leaves the revoked record off. A lost reply or abandoned lease can leave an uncertain request, so expiry pauses that scope and preserves its crossing state. Provider clicks cannot be transactionally coupled to extension storage.

The automatic path delegates to the V2 compaction workflow, uses saved defaults, checks the live plan and triggering exchange through the local API, and gates each batch on the foreground tab, active session, consent, composer, generation signals and remaining estimates. It uses the existing atomic commit for the final validated memory. The provider page can change while a request is in progress, and an already dispatched request remains outside the extension’s control.

Automatic planning keeps the configured post-reserve provider budget for the continuation preview and uses the remaining provider budget for requests. It proves the complete eligible range fits in one or two requests before countdown. The second-request bound uses the same V2 serializer and allows up to six times the preceding normalized JSON memory budget for data-block escaping. Before later clicks, the extension counts visible protocol turns and retains an estimated usage floor from the prior dispatch. This conservatively pauses runs that need a longer sequence or whose visible provider state no longer fits.

### On-demand historical evidence

`history-retrieval.js` resolves the canonical archive and its attached child under the mutation coordinator after pending journal recovery. It uses the continuation exporter's V2 coverage and memory checks and ranks the verified prefix in archive order. It excludes retained and linked-pin message IDs, protocol envelopes, and messages with a known provider different from the intended extension destination. Legacy records without per-message provider metadata are scoped by canonical archive membership. Local clipboard review is provider-neutral. Protocol filtering recognizes matching V1, V2 and legacy markers with a request introduction or structured response, including when wrapped in Markdown fences or surrounded by commentary. A leading standalone opening marker can also identify an interrupted turn.

`history-ranking.js` uses punctuation-preserving exact matches with Unicode word boundaries. Exact technical identifiers and symbols outrank paths and commands, then phrases, then multiple and single distinct terms. An exact path match uses the whole written path. Directory prefixes, filename suffixes, and longer extensions qualify only for term overlap, while surrounding punctuation and Markdown delimiters can separate a path from prose. Quoted queries require an exact match. Whitespace and case are flexible. Term counts measure distinct matches and ties favor newer archive positions. This lexical search does not infer synonyms, distinguish meaning, or certify that an old statement remains current.

The ranker keeps only the best 12 matches as it walks the prefix. It excerpts at most 1,600 UTF-8 bytes per result (19,200 bytes across one result page), keeps exact source text and records omitted surrounding lengths. Line boundaries and complete technical tokens are preferred where they fit. Very long lines may be clipped. Search and validation reuse the verified snapshot contract and its existing digest pass.

Search returns expiring references scoped to one review. The records contain source positions and revisions, plus a binding to the live parent, child revision and coverage, pin revision, local active state, and transfer. Extension requests are additionally bound to the source tab, source document, provider and provider conversation. Assembly rechecks eligibility and source revisions, uses the archive text at the verified offsets, and checks the exact artifact revision before transfer. The final continuation budget includes framing, pins, generated memory, recent turns, and the complete serialized quotes. Optional evidence can add at most 2,000 estimated tokens. It drops the lowest-ranked selections until the ranked prefix fits and reports omitted source IDs. The estimate uses one token per four UTF-8 bytes, rounded up.

The local Web and Electron workflows use the server serializer for retrieval copying. Provider tabs open an extension-origin frame in a closed shadow root, with search and preview responses passed over a private message port. The composer receives an approved artifact after validation. This is the point at which the page can read the text. Retrieved continuations use protected draft tracking even with no pins. Searches and selections do not feed compaction planning, presets, memory checkpoints or Automatic Compact.

## Integrated compaction verification

The unpacked-extension test captures the real submitted V2 payloads from the fixture composer. It compares escaped message batches with the canonical archive range, checks distinct request IDs and cumulative memory, and measures each full request against the configured cap after reserving output. A held fixture reply lets the test append or edit the archive between dispatch and response. This makes the ordering of those mutations reproducible. The same archive moves from legacy storage to a reviewed continuation with both persistent pins and selected historical evidence. The paired server test separately injects a failure after the canonical write, replays recovery twice, and checks active search, checkpoints, pins, retrieval, conflict backups and Trash for the redacted source.

`npm run test:compaction-e2e` reports the short, long and multi-batch fixtures. It estimates serialized archive and continuation text with one token per four UTF-8 bytes rounded up. Request input includes the instructions and escaped JSON sent to the fixture. Reserved output is a separate planner allowance. Pin usage reports its serialized section, and evidence usage is the measured increase over the same continuation without evidence. Estimates depend on the exported text and formatting. Provider tokenization, hidden context, output quality and usage remain unmeasured.
