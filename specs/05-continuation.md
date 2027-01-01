# 05 — Assemble and display continuation context

Read the [execution guide](README.md) first. Requires [Run incremental compaction through the extension](04-workflow.md).

## Deliverable

Make server exports, web/Electron copy and extension Load past agree on the working context. Update `src/server/services/export-service.js`, `public/app/export.mjs`, web rendering and composer integration. Keep full archive export available separately.

## Implementation

1. Define deterministic ordering for the continuation instruction, optional pinned context, validated summary, optional retrieved excerpts and exact recent messages. Reserve the optional sections for future steps. Include speaker attribution and boundaries. Treat quoted history as background. Keep the user's new prompt separate.
2. Use the verified cutoff to include retained and subsequently appended messages once, including appends through the parent. Never deduplicate by text. Rename “Messages after compaction” for v2 to reflect retained history. Handle stale or invalid coverage explicitly.
3. Show expandable sections, covered message count and retained count in the compacted view. Use existing sanitized Markdown, keyboard navigation and accessible status feedback. Keep older summaries readable. Keep internal IDs and envelopes out of the prompt.
4. Measure the final serialized context before insertion. Explain oversize results and offer budget adjustment. Never silently drop required content or overwrite drafts.

## Acceptance

- Compare the server and web output for identical fixtures under a fixed locale and timezone. Check actual clipboard and Load past content, including multiline code, repeated text, stale data, no tail, v1 and hostile Markdown.
- Run `node --test test/compacted-export.test.js test/compacted-context-render.test.js test/content-composer.test.js`, `npm run test:smoke` and `npm run test:compaction-e2e`.

Spec 09 resolves persistent pins from the canonical archive for continuation exports. Linked pins reference retained message numbers when their text already appears in history. Full archive exports contain the original conversation.

[Spec 12](12-retrieval.md) adds a separately approved section of quoted historical evidence between validated memory and retained history. The shared server export measures it against remaining capacity and preserves the ordinary continuation when no evidence is approved.
