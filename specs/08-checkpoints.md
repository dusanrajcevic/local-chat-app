# 08 — Keep checkpoints and rebuild from the archive

Read the [execution guide](README.md) first. Requires [Show estimates and suggest compaction](07-meter.md).

## Deliverable

Keep prior committed memory versions for the same child. Add local history, preview, restore and Rebuild from original archive actions. Preserve one visible child.

## Implementation

1. Extend storage validation, mutation journal and recovery to version memory atomically with each successful replacement. Store immutable ID, time, provider, memory, coverage and digest. Avoid transcript copies. Bound retention with a documented policy visible before pruning. Keep history out of default exports and search.
2. Restore only after verifying the parent prefix. Reconstruct the entire current suffix by ID, preserving newer messages. Warn if the restored context exceeds budget. Record restoration as a new revision. Block stale restores and offer rebuild.
3. Rebuild starts at the first parent message with no prior summary. Reuse bounded batches, preview expected provider work, and commit only after full validation. Preserve the last good state on failure. Support cancellation and replan after conflicts.
4. Integrate history with trash, restore and permanent deletion. Purge derived versions affected by deletion or redaction so history cannot resurrect removed content. Keep invalidation and cleanup recoverable. Add accessible preview and confirmation to the web app and expose rebuild from the extension.

## Acceptance

- Generate three versions, restore the first after appends and prove exact suffix coverage. Test prefix edits, deletion, retention limits, interrupted restore, rebuild cancellation and failed final validation. Ensure no orphan records survive permanent deletion.
- Run `node --test test/compacted-*.test.js test/compaction-upsert.test.js`, new history tests, `npm run test:smoke` and `npm run test:compaction-e2e`.
