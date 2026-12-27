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
