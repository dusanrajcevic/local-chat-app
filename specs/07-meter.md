# 07 — Show estimates and suggest compaction

Read the [execution guide](README.md) first. Requires [Add Compact & Continue in a fresh chat](06-fresh-chat.md).

## Deliverable

Add a local context meter and dismissible suggestions in `browser-extension/content-sidebar.js`. Do not send anything to a provider in this step.

## Implementation

1. Expose a metadata-only estimate using the planner. Distinguish archived size, assembled continuation size and observed provider activity. Compact only changes the continuation estimate. Reset the observed estimate only on a verified fresh conversation. Label partial history and unknown limits.
2. Support a user-configured window per provider and optional model. Show approximate counts without a percentage when the window is unknown. Never infer a provider's hidden state. Start with configurable 70% suggestion and 85% stronger warning, reserving 15% for replies. Validate coherent ranges.
3. Show before/after estimates, reduction, retained count and a route to Compact. Debounce updates, suppress repeated warnings until a threshold crossing or reset, and keep unrelated tabs and sessions independent. Preserve scroll at replacement time and focus during refresh.

[Spec 10](10-preferences.md) applies saved preset and numeric defaults to the estimate and uses the provider/model window after reply reserve. One-run focus is measured in the separate compaction preview.

## Acceptance

- Test just below, at and above thresholds, unknown windows, zero history, partial capture, changed settings and dismissal. Prove no provider request occurs. Verify labels, keyboard use and no scroll jump during an in-flight refresh.
- Run `node --test test/content-sidebar.test.js test/extension-compaction-ux.test.js test/extension-background.test.js` and new estimate tests.
