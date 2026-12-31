# 01 — Plan bounded rolling compaction

Read the [execution guide](README.md) first. Start from the current compaction tests.

## Deliverable

Add a pure planner under `src/server/services/` and synthetic fixtures in `test/`. Leave production reads and writes unchanged. Inputs are ordered parent messages, an optional verified summary boundary and configurable budgets. Return the prior summary, newly covered range, exact last covered ID, retained range, size estimates and a reason when no progress is possible.

## Implementation

1. Estimate text locally using a documented deterministic heuristic with overhead for roles, framing and instructions. Count the serialized prompt and reserve output space. Keep provider input limits separate from the desired continuation size. Treat counts as estimates.
2. Work backwards from the newest turn to retain about 8,000 estimated tokens. Prefer at least three complete exchanges when they fit. Group a user request with its replies, preserve unmatched messages and always protect the newest exchange. Keep IDs, text, roles and order intact.
3. Skip the verified prefix. Split older eligible exchanges into chronological batches within the configured input budget including the previous summary. Target 2,000–4,000 summary tokens, capped by available space. Recalculate after each provider result. Never truncate a turn silently.
4. Return a no-op if nothing is eligible, and an actionable size warning if even one required exchange cannot fit. Never advance coverage on either outcome.

[Spec 10](10-preferences.md) adds explicit preset targets. Configured plans require the selected summary reservation to fit every batch and explain insufficient capacity. Callers that omit preferences keep adaptive legacy planning.

## Acceptance

- With a fixture budget retaining 20 messages in 200 paired messages, cover 1–180. After 100 appends, feed the previous summary plus 181–280 and retain 281–300. Repeating immediately does no work.
- Assert disjoint, gap-free coverage by ID for empty, tiny, uneven, Unicode, code-heavy, oversized and multi-batch inputs. Include repeated identical text with distinct IDs.
- Run the new planner tests and `node --test test/compacted-export.test.js`.
