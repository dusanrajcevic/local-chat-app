# 10 — Add compaction presets and custom guidance

Read the [execution guide](README.md) first. Requires [Add persistent pinned memory](09-pins.md).

## Deliverable

Add accessible settings for Balanced, Programming, Research, Detailed, Aggressive and Custom. Default existing sessions to Balanced. Allow a one-run focus instruction and explicit saving of preferences.

## Implementation

1. Define a tested table of summary targets, tail budgets and focus guidance. Programming emphasizes paths, decisions and verification. Research emphasizes sources, uncertainty and open questions. Detailed retains more context. Aggressive aims for a smaller result. Display actual size targets and enforce planner limits.
2. Keep guidance separate from source text and required protocol instructions. Limit its length. Never allow it to alter the envelope, remove pins, override safety checks or cause extra provider actions. Include guidance overhead in planning.
3. Preview scope, destination, estimated sizes and message coverage. Persist only explicitly saved choices locally. Freeze settings per run. Explain that changes to older summarized material require rebuild. Keep dialog focus, cancel and restore-default behavior predictable.

## Effective targets

| Preset      | Summary tokens | Recent-history tokens |
| ----------- | -------------: | --------------------: |
| Balanced    |          3,000 |                 8,000 |
| Programming |          3,000 |                 8,000 |
| Research    |          3,000 |                 8,000 |
| Detailed    |          4,000 |                16,000 |
| Aggressive  |          2,000 |                 2,000 |
| Custom      |    2,000–4,000 |              0–16,000 |

Programming and Research provide domain-specific priorities. Aggressive also prioritizes essential information. The recent-history target preserves whole exchanges, including the newest exchange even if it runs over target. The output target is reserved separately within the request limit. The continuation estimate includes formatted recent exchanges and pins.

Saved defaults apply to the extension browser profile. One-run focus stays scoped to the selected local and provider conversation and is limited to 2,000 UTF-16 code units. Focus is serialized in an escaped JSON block, counted in the exact prompt estimate and excluded from saved defaults, session records and diagnostics. See the [extension guide](../browser-extension/README.md#compaction-settings) and [API contract](../docs/API.md#compaction-contracts-v2).

The preferences dialog isolates unsent input and previews in an extension-origin frame. Preview and initial execution share a generated request ID so its serialized overhead matches at exact budget boundaries. Preview creates no server plan.

## Acceptance

- Test all presets and custom input, including marker text, long guidance, incompatible budgets, cancellation and mid-run changes. Check settings isolation and default behavior after upgrade.
- Run `node --test test/extension-compaction-*.test.js test/content-sidebar.test.js`, new settings tests and `npm run test:compaction-e2e`.
