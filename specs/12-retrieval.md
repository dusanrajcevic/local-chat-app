# 12 — Retrieve relevant history on demand

Read the [execution guide](README.md) first. Requires [Offer opt-in automatic compaction](11-automation.md).

## Deliverable

Offer optional local retrieval of older evidence for the next continuation. Keep it off by default. Start with deterministic lexical search of the current parent only.

## Implementation

1. Reuse normalization in `src/server/services/search-text.js` and inspect `search-service.js`. Rank exact identifiers, paths and phrases before term overlap, with deterministic ties. Search authoritative messages within the verified summarized prefix. Never search other chats, trash, protocol turns or checkpoint text.
2. Exclude pinned and retained IDs. Return bounded excerpts, source IDs, roles and dates. Show why each matched and let the user inspect, select or remove it. Link to the local original. Mark omissions and distinguish older statements from current decisions.
3. Revalidate source revisions before assembly. Insert approved excerpts as quoted history after memory and before recent turns. Use only remaining budget. Drop the lowest-ranked optional items first and show omissions. Never displace pinned text or the newest exchange.
4. Keep queries local. Do not upload an index or request remote embeddings. Exclude excerpts from subsequent autosave and automatic runs unless explicitly selected for that transfer.

## Acceptance

- Use synthetic chats with overlapping identifiers. Verify ranking, no cross-session results, edited and deleted sources, no matches, stale selections, exact budget limits and hostile content. Show that a selected command omitted from memory is recoverable in the next composer exactly once.
- Run `node --test test/search-modal.test.js test/compacted-export.test.js test/content-composer.test.js`, new retrieval tests and `npm run test:compaction-e2e`.

## Implemented contract

The authenticated local API takes explicit, short-lived search references rather than client-authored excerpt text. The continuation serializer measures the actual quoted section after required context and applies a 2,000-token retrieval ceiling. The local app and Electron use the same API as the extension. Queries and previews on provider pages stay in an extension-origin dialog until approval. See the [API](../docs/API.md#historical-retrieval), [architecture](../docs/ARCHITECTURE.md#on-demand-historical-evidence) and [extension guide](../browser-extension/README.md#find-historical-evidence) for the detailed contract.
