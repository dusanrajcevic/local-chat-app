# 09 — Add persistent pinned memory

Read the [execution guide](README.md) first. Requires [Keep checkpoints and rebuild from the archive](08-checkpoints.md).

## Deliverable

Let users pin exact messages and maintain standalone notes shared by a parent and its compacted child. Keep pins separate from generated summaries.

## Implementation

1. Store ordered pins on the canonical session through validated, locked storage operations. Reference message IDs for linked pins and store text for standalone notes. Show source, preview, edit, reorder and unpin actions. Linked pins follow edits and disappear on deletion. Manual notes remain independent.
2. Include pins once before memory in the continuation. If a pinned message is already retained, reference its position or ID internally and avoid duplicating its text. Preserve verbatim content and speaker attribution. Never promote quoted text to privileged instructions.
3. Count pins against the budget first. Explain overflow and let the user reduce pins or change limits. Recheck pin revision before transfer. Keep current pins intact during checkpoint restores and rebuilds. Preview what will leave the device.

## Acceptance

- Test pinning through either view, duplicate clicks, identical messages with different IDs, deletion, ordering, oversized notes, HTML, reload, restore and cross-session isolation. Verify export parity and no pin leakage to unrelated providers.
- Run `node --test test/compacted-*.test.js test/content-composer.test.js`, new pin tests and `npm run test:smoke`.
