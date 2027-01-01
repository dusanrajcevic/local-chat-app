# 04 — Run incremental compaction through the extension

Read the [execution guide](README.md) first. Requires [Commit exact boundaries and preserve recent turns](03-persistence.md).

## Deliverable

Wire Compact to v2 using `browser-extension/background.js`, `content-compaction-workflow.js` and existing composer helpers. Keep `content.js` focused on wiring. Update the controlled provider fixture and extension README alongside the switch.

## Implementation

1. Add a paired plan bridge and extend `UPSERT_LOCAL_CHAT_COMPACTION`. Check server compatibility before sending. On mismatch explain how to update. Never silently send the full archive as a fallback.
2. Capture the active session, provider, document and conversation. Require an idle composer with no draft or attachments. Show the provider, planned coverage and estimated batch count before a multi-request run. Offer cancel. Leave the provider conversation in place for Compact only.
3. Send only the previous memory, next batch and instructions. Match the exact request and final stable response, explicitly requiring protocol version 2 and its request ID. Preserve thinking, Stop, streaming, segmented Copy and resumed-generation protections. Exclude internal turns from manual Save, autosave and diagnostics even after refresh. Reuse the shared `browser-extension/compaction-prompt-v2.js` serializer and the planner's `summaryTargetTokens` so token accounting, prompt instructions, JSON escaping, structured previous memory, request ID, and output budget measure the exact prompt sent to the provider rather than a duplicated approximation.
4. For multiple batches stage intermediate validated summaries without replacing the live child. Extend the plan service with a next-batch operation tracking cumulative coverage and validating each response. Keep the initial cutoff fixed. Reject stalled progress, expired plans and size overruns. Commit once at the end.
5. Show loading, batch progress, validation, saving and completion. Cancel safely before commit, abandon staged work on navigation or session change, and avoid stealing activation during persistence. Retry uncertain PUTs with the same ID. Replan stale inputs. Never resend after uncertain provider delivery without user action.

[Spec 10](10-preferences.md) adds an optional escaped focus block to the same shared V2 prompt. A conflict replan uses the original effective settings and requires confirmation before resending.

## Acceptance

- Assert the second compaction excludes previously covered text and the retained tail. No-op sends nothing. Failed batch two leaves old memory and messages intact. Test cancellation, busy composer, duplicate clicks, reload, stale replies and concurrent tabs.
- Update `e2e/fixtures/chatgpt-compaction.html` and `e2e/compaction-workflow.mjs` with enough exchanges to trigger the planner. Preserve malformed-response and cancellation coverage.
- Run `node --test test/extension-*.test.js test/content-autosave.test.js test/content-runtime.test.js` and `npm run test:compaction-e2e`.
