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

## Implemented contract

- Consent is stored in protected extension-local storage and binds the local API origin, provider conversation and canonical archive to the disclosed settings. Effective settings changes permanently revoke affected consent, even when earlier values return. Consent under the former threshold requires a fresh opt-in.
- The separately disclosed **Automatic Compact** threshold defaults to 35% and leaves the **Suggest** threshold independent. The automatic threshold applies to a verified sequence of visible provider exchanges with both autosaves acknowledged. A gap disables the trigger. Compact only does not reset the provider estimate. An accepted below-threshold observation can arm a future crossing.
- A 10-second countdown precedes the first request. The worker uses a 20-second renewable lease and persists a short-lived permit before each provider click. Disable cancels pending local sends immediately and persists a worker revocation across tabs. Failed persistence leaves the owning tab blocked and offers a retry. Lost acknowledgements, expired ownership and provider failures never retry the crossing.
- Automatic runs use the V2 planner and commit and perform a read-only active-session and snapshot preflight. The planner subtracts verified provider usage and proves that the full one- or two-request run fits, including escaped memory and reserved output. Before each send, the extension rechecks the live remaining budget. Exceptional plans require manual review. Recovery can acknowledge a pause and resume watching future crossings.
