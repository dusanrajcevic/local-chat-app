# 10 — Add compaction presets and custom guidance

Read the [execution guide](README.md) first. Requires [Add persistent pinned memory](09-pins.md).

## Deliverable

Add accessible settings for Balanced, Programming, Research, Detailed, Aggressive and Custom. Default existing sessions to Balanced. Allow a one-run focus instruction and explicit saving of preferences.

## Implementation

1. Define a tested table of summary targets, tail budgets and focus guidance. Programming emphasizes paths, decisions and verification. Research emphasizes sources, uncertainty and open questions. Detailed retains more context. Aggressive aims for a smaller result. Display actual size targets and enforce planner limits.
2. Keep guidance separate from source text and required protocol instructions. Limit its length. Never allow it to alter the envelope, remove pins, override safety checks or cause extra provider actions. Include guidance overhead in planning.
3. Preview scope, destination, estimated sizes and message coverage. Persist only explicitly saved choices locally. Freeze settings per run. Explain that changes to older summarized material require rebuild. Keep dialog focus, cancel and restore-default behavior predictable.

## Acceptance

- Test all presets and custom input, including marker text, long guidance, incompatible budgets, cancellation and mid-run changes. Check settings isolation and default behavior after upgrade.
- Run `node --test test/extension-compaction-*.test.js test/content-sidebar.test.js`, new settings tests and `npm run test:compaction-e2e`.
