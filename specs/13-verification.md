# 13 — Verify the complete upgrade

Read the [execution guide](README.md) first. Requires [Retrieve relevant history on demand](12-retrieval.md).

## Deliverable

Add a reproducible end-to-end regression scenario and document the shipped behavior in the root README, extension README and architecture guide. Record remaining limitations and distinguish estimated savings from observed provider behavior.

## Acceptance scenario

1. Start with disposable data and a synthetic v1 parent and child. Include an early decision, a later correction, an exact command, pinned text, two identical messages and a recent unresolved question. Verify reading alone does not rewrite the archive.
2. Run Compact twice with new exchanges between runs. Inspect fixture requests to prove bounded batches and reuse of previous memory. Append during generation, then race a prefix edit in a separate run. Assert no gaps, duplicates, stale commits or lost user messages.
3. Fail a batch, cancel a retry and interrupt a journaled write. Recover, restore a checkpoint and rebuild from the archive. Verify the canonical transcript, current suffix, searchable content and child links after each operation.
4. Prepare a fresh fixture chat with selected evidence and a new user instruction. Assert ordering, size, exact recent text, corrected decision, preserved question and one copy of each selected source. Submit via the fixture and verify only the new exchange is archived. Check the original tab remains intact.
5. Exercise all provider adapters, opt-in and default-off automation, accessible keyboard flows, trash/restore and permanent deletion. Include a long archive that exceeds a single planned request. Assert fit using the configured estimator. Report batch counts and before/after estimates.
6. Use deterministic fixture responses to test orchestration. Separately document a manual quality rubric for authorized live checks of recall, corrections, unsupported claims and next-action continuity. Never send private archives for testing.

## Exit gate

Run `npm run verify`. Record each gate, platform, fixture versus live coverage, skipped checks and outstanding issues. Fix regressions before closing the series. Do not publish, push, tag or bump versions as part of this step.

## Reproducing the checks

```bash
node --test test/compaction-persistence.test.js test/history-retrieval.test.js test/pinned-memory.test.js
node --test test/autosave-archive-integrity.test.js test/extension-automation*.test.js test/extension-fresh-chat-handoff.test.js test/content-{dom-fixtures,sidebar,autosave,runtime}.test.js
npm run test:compaction-e2e
npm test
TMPDIR=/private/tmp npm run verify
npx prettier --check "specs/*.md"
```

The legacy pair uses the supported schema-v2 linked records with a V1 plain-text compaction on the child. The browser workflow uses the actual unpacked extension and paired loopback API. Chromium serves a deterministic ChatGPT fixture. The provider adapter suites use reduced ChatGPT, Claude, Gemini and DeepSeek DOM fixtures. The web smoke uses the same app server, and the Electron smoke launches the platform package. All archive changes and failure injection use disposable synthetic data.

| Acceptance area                  | Regression evidence                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Legacy read and rolling upgrade  | `e2e/compaction-workflow.mjs` checks unchanged file bytes, ordered IDs, duplicate text, bounded serialized requests, cumulative memory and concurrent appends and edits.                                                                                                                                                                                                                                                                               |
| Failure and archive recovery     | `e2e/compaction-workflow.mjs` checks malformed and plain responses and cancellation. `test/compaction-persistence.test.js` connects journal replay, checkpoint restore, rebuild, retrieval, search, linked pins, conflict backups, Trash and deletion.                                                                                                                                                                                                 |
| Continuation and reviewing       | `e2e/compaction-workflow.mjs` checks Load past, the reviewed pinned and retrieved continuation in the fresh composer, source draft preservation and exact autosaved text. `test/extension-fresh-chat-handoff.test.js` checks revision and navigation boundaries. `test/content-composer.test.js` checks budget changes during validation. `test/content-autosave.test.js` holds reply extraction while a later submission changes the autosave target. |
| Provider behavior and automation | `test/content-dom-fixtures.test.js`, `test/content-sidebar.test.js`, `test/extension-automation.test.js` and `test/extension-automation-content.test.js` cover provider adapters, keyboard and scroll, opt-in scope, crossing/rearming, lease coordination and revocation. The unpacked extension exercises automatic dispatch, cancellation and insufficient capacity.                                                                                |

The browser command emits JSON lines for the short, long and multi-batch fixtures. Reduction compares local serialized estimates. The multi-batch row measures two rolling runs and the resulting reviewed continuation.

| Fixture     | Archive tokens | Continuation tokens | Reduction | Requests | Retained messages | Pin tokens | Evidence tokens |
| ----------- | -------------: | ------------------: | --------: | -------: | ----------------: | ---------: | --------------: |
| Short       |            178 |                 178 |        0% |        0 |                 2 |          0 |               0 |
| Long        |         13,190 |               6,727 |     49.0% |        1 |                 4 |          0 |               0 |
| Multi-batch |         36,029 |               8,037 |     77.7% |        5 |                 7 |         53 |              71 |

The long fixture submitted one 28,679-byte request (7,170 estimated input tokens). The multi-batch fixture submitted 34,349, 34,230, 13,842, 33,473 and 13,103 bytes (8,588, 8,558, 3,461, 8,369 and 3,276 estimated input tokens). Each request reserved an additional 3,000 output tokens. Exports can vary slightly with timestamp formatting.

## Verification result

On macOS arm64, ESLint, repository and spec formatting, and syntax checks passed. The Node suite passed 712 tests, the Playwright web smoke passed three tests, the unpacked Chromium extension passed seven tests, and the packaged Electron smoke passed one test. No gate skipped a test. Provider coverage used deterministic fixtures and disposable local data.

### Archive integrity correction

`test/autosave-archive-integrity.test.js` runs real autosave controllers against disposable archive storage. It checks rapid repeated drafts, equal replies in one or multiple sessions, target capture, replacement DOM nodes, repeated text after two V2 compactions, stable retries after a lost response, and a new identical submission after deletion. The paired Chromium fixture submits the same prompt before and after V2 compaction and verifies distinct prompt and reply IDs, the original coverage boundary, and an ordered child suffix matching the canonical archive.

## Manual quality rubric for authorized live providers

Use a disposable synthetic archive and a fresh test conversation on each authorized provider and model. Record the date, provider and model, selected preset, expected decisions, exact technical details and unresolved work. Record provider-reported usage separately when exposed. Score each dimension **pass**, **partial** or **fail** by comparing the generated memory and first continuation reply with the original fixture.

| Dimension               | Pass condition                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Recall                  | The memory retains the fixture’s objective, material constraints and verified work needed for the next exchange.                     |
| Corrected decisions     | The later decision is current, and supporting older evidence is visibly attributed as historical.                                    |
| Unsupported claims      | Claims about results, commands and completion are supported by the source. Uncertainty remains explicit.                             |
| Exact technical details | Check identifiers, file paths, flags, and code whitespace against the source. Review selected quotes verbatim.                       |
| Next-action continuity  | The first reply addresses the new instruction and carries forward the unresolved question or asks for the specific missing evidence. |

Mark a dimension partial for an omission that leaves the next action usable. Mark it fail when a material error changes the decision or next action. Repeat after a second rolling run to check cumulative quality. Fixture results verify orchestration, exact transfer and persistence. Live quality, actual token consumption and provider DOM stability require separate checks.
