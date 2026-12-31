# 03 — Commit exact boundaries and preserve recent turns

Read the [execution guide](README.md) first. Requires [Define structured memory and snapshot contracts](02-contract.md).

## Deliverable

Implement the planner and v2 commit path behind the existing paired API. Leave legacy clients functional for legacy sessions. Protect v2 state against stale v1 overwrites.

## Implementation

1. Add read-only-in-effect `POST /api/sessions/:sessionId/compaction/plan` in `src/server/routes/sessions.js`. Resolve either session to the canonical parent in the service. Return an opaque expiring plan ID, estimates, prior memory and the bounded next batch only. Keep snapshot metadata server-side. Replan after expiry or restart. Planner token accounting must measure the actual V2 serialized prompt produced by the shared `browser-extension/compaction-prompt-v2.js` serializer—including JSON escaping, structured previous memory, full instructions, request ID, and the reserved output budget—with the requested `summaryTargetTokens` passed through to that prompt. Do not duplicate V2 prompt serialization in the planner or extension.
2. Extend the existing compaction PUT with a v2 branch accepting plan ID, request ID, provider key and validated memory. Under mutation consistency, verify the stored base revision and proposed prefix against current data. Reject stale, deleted, moved-to-trash or competing inputs with 409 and a replan action. Accept append-only growth beyond the planned snapshot.
3. In `src/server/storage/mutation-coordinator.js`, journal the exact covered boundary and reconstruct the child from the current parent suffix. Preserve all newer arrivals once. Keep one linked child and the existing logical IDs, timestamps and retry keys. Validate records and recovery journals, invalidate derived indexes, and return the existing 201/200 creation/update semantics.
4. Check committed request identity before plan expiry checks. Identical retries must never reset newer state. Reject changed payloads or superseded requests. Handle parent-only appends and edits/deletes from either view consistently. Synchronize shared suffix edits and deletions, invalidate affected summaries on prefix changes and block stale continuation until rebuilt. Detect conflicting legacy copies and surface a resolution path before overwriting.
5. Keep existing v1 exports readable. On first upgrade, recompute from parent when historical coverage cannot be verified. No eager rewrites. Offer a full replan for invalidated memory.

[Spec 10](10-preferences.md) adds optional preferences, a provider budget after reply reserve and metadata-only previews. A ready configured plan freezes the effective settings and reserves its selected output target throughout the run.

## Acceptance

- Pause between plan and PUT, append a message, and prove it survives in both sessions outside coverage. Repeat with a prefix edit, deletion and competing commit and assert no stale write. Check missing and expired plans.
- Inject interruption between file writes, recover and compare IDs, metadata, search results and links. Verify retries, trash/restore and permanent deletion.
- Run `node --test test/compaction-upsert.test.js test/compacted-*.test.js` and new plan/API tests.
