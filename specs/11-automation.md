# 11 — Offer opt-in automatic compaction

Read the [execution guide](README.md) first. Requires [Add compaction presets and custom guidance](10-preferences.md).

## Deliverable

Add an explicitly enabled automatic Compact only mode. Keep manual controls and suggestions available independently. No automatic fresh-chat navigation or continuation submission.

## Implementation

1. Explain the provider, data sent, threshold, possible multiple requests and how to disable. Require opt-in scoped to the provider and session. Default off on install and upgrade. Require a known configured window and sufficiently complete observation.
2. Schedule only after a completed saved exchange in an active, visible, matching conversation. Check draft, attachments, Stop, thinking, resumed streaming, pending saves and budget. Provide a visible countdown and cancel action. Revalidate immediately before each send.
3. Coordinate a single run across tabs with a short-lived lease. Coalesce manual and automatic triggers. Suppress protocol feedback loops. Since Compact only leaves provider context in place, trigger once per crossing, never continuously above threshold. Pause on errors or uncertain sends until explicit retry.
4. Disabling cancels pending sends. Explain any already dispatched request. Preserve normal persistence guarantees and show a local status with no transcript logging.

## Acceptance

- Use fake timers and two-tab fixtures to prove zero sends by default, one eligible run per crossing, no duplicate after reload and no sends on cancellation, draft, navigation, disabled setting, resumed generation or missing budget.
- Run `node --test test/content-autosave.test.js test/content-runtime.test.js test/extension-*.test.js` and `npm run test:compaction-e2e`.
