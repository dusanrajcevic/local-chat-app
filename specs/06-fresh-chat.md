# 06 — Add Compact & Continue in a fresh chat

Read the [execution guide](README.md) first. Requires [Assemble and display continuation context](05-continuation.md).

## Deliverable

Keep Compact only. Add a separate sidebar action that prepares a fresh conversation with the same provider and the same local child. Completion means the context is ready for review in the new composer. The user sends it.

## Implementation

1. Reuse the compaction workflow. If no new messages qualify, offer continuation with the current valid context. Preserve the source tab and draft. Open an allowed new-chat destination through provider adapters in `browser-extension/providers/`. Avoid broad new permissions.
2. Use the background worker to bind a short-lived, one-use handoff to the initiating session revision, provider origin and destination tab. Pass identifiers only. Never put chat content in URLs, logs or persistent extension storage. Revalidate before fetching context. Clear abandoned transfers.
3. Wait for an empty new conversation and ready composer. Reject login pages, redirects to other origins, existing histories, drafts, session changes and ambiguous destinations. Insert once with `content-composer.js`. Suppress auto-send for this operation. Show “Ready to review” and focus the composer.
4. When sent, exclude the restored context from capture. Save only new user text and the completed reply once. Use exact prefix matching and explicit handling of edited context to avoid discarding user edits or archiving the whole handoff. Keep ordinary messages unaffected.
5. If blocked, time out safely and offer Copy context or Load past in a new chat. Retrying transfer must reuse the committed result. Never claim hiding messages reset provider history.

## Acceptance

- Exercise ChatGPT, Claude, Gemini and DeepSeek adapter fixtures, including unsupported navigation. Test wrong tab, reused token, reload, worker restart, delayed composer, edited draft and manual fallback.
- Extend Chromium E2E through a second conversation and the next saved exchange. Assert no duplicate summary, no automatic submission and an intact source tab.
- Run `node --test test/content-*.test.js test/extension-*.test.js` and `npm run test:compaction-e2e`. Record live-provider checks separately.
