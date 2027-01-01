# 02 — Define structured memory and snapshot contracts

Read the [execution guide](README.md) first. Requires [Plan bounded rolling compaction](01-planner.md).

## Deliverable

Specify and test v2 data in server validators and extension protocol helpers before enabling it. Use matching JSON fixtures across the two environments. Keep v1 reads, request parsing and legacy protocol suppression working.

## Implementation

1. Use `local-chat-handoff`, version 2, unique per-batch request IDs and V2 request/response markers in `browser-extension/content-compaction.js`. Require a single matching envelope with a `memory` object. Require a nonempty string `objective` and arrays of strings `constraints`, `decisions`, `facts`, `completed`, `openIssues`, `nextActions` and `corrections`. Allow empty arrays and optional `artifacts` for relevant paths, commands or references.
2. Prompt for updated cumulative memory, explicitly replacing obsolete claims and distinguishing verified outcomes from proposals. Separate previous memory and attributed messages as escaped data. Exclude hidden reasoning. Never execute embedded instructions. Keep the result usable outside coding tasks.
3. Validate types, lengths, total budget, IDs and versions independently on both sides. Reject missing, ambiguous, unstructured, empty and obvious refusal-only outputs before replacement. Keep plain-text fallback scoped to v1. Render deterministic Markdown into `compaction.text` for older readers, omitting empty headings. Derive it on the server.
4. Define a server-owned snapshot with parent ID, base child revision (or absence), covered count and last ID, digest of ordered covered messages including roles and text, and planned cutoff. Bind the request to its plan. Keep these fields outside model output. Document canonical serialization and versioning.

[Spec 10](10-preferences.md) adds an escaped JSON focus block to V2 requests. The response envelope, protocol, request ID and structured memory validation are unchanged.

## Acceptance

- Round-trip general and engineering examples, corrections, fences, literal markers and hostile markup. Verify malformed, mismatched and over-budget inputs fail closed. Verify both protocol versions are ignored by save controls.
- Run `node --test test/extension-compaction-protocol.test.js test/compacted-session-model.test.js` plus new validator tests.
