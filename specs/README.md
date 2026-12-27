# Rolling chat compaction implementation plan

These are proposed changes. The [current behavior](../README.md#compacted-conversations) is the starting point. The goal is to resume long conversations using bounded working context while preserving the complete local archive.

## Agent instructions

Give an agent this prompt to execute one step.

> Read specs/README.md and AGENTS.md. Implement the first unchecked step whose prerequisites are complete. Inspect the actual code and tests before editing. Work only on that step, including its tests and documentation. Follow the completion rules in the guide, commit locally, report the result and identify the next step. Stop after one step unless explicitly asked to continue.

## Ordered checklist

- [ ] [01 — Plan bounded rolling compaction](01-planner.md)
- [ ] [02 — Define structured memory and snapshot contracts](02-contract.md)
- [ ] [03 — Commit exact boundaries and preserve recent turns](03-persistence.md)
- [ ] [04 — Run incremental compaction through the extension](04-workflow.md)
- [ ] [05 — Assemble and display continuation context](05-continuation.md)
- [ ] [06 — Add Compact & Continue in a fresh chat](06-fresh-chat.md)
- [ ] [07 — Show estimates and suggest compaction](07-meter.md)
- [ ] [08 — Keep checkpoints and rebuild from the archive](08-checkpoints.md)
- [ ] [09 — Add persistent pinned memory](09-pins.md)
- [ ] [10 — Add compaction presets and custom guidance](10-preferences.md)
- [ ] [11 — Offer opt-in automatic compaction](11-automation.md)
- [ ] [12 — Retrieve relevant history on demand](12-retrieval.md)
- [ ] [13 — Verify the complete upgrade](13-verification.md)

Steps 01–06 deliver the core workflow. Step 07 adds estimates, step 08 adds recovery, steps 09–10 add user controls, and steps 11–12 add optional automation and retrieval. Step 13 tests the combined system. Do not enable unfinished behavior between steps.

## Completion rules

1. Start with `git status -sb` and `git log --no-merges -8 --oneline`. Follow [repository instructions](../AGENTS.md), [contributing guidance](../CONTRIBUTING.md), [architecture](../docs/ARCHITECTURE.md) and the [extension guide](../browser-extension/README.md). Preserve unrelated work. Confirm the previous step's contracts still exist.
2. Reproduce the relevant gap with synthetic tests first. Implement the smallest complete change satisfying the spec. Paths are relative to the repository root. Proposed defaults and module names may evolve. Document changes to shared contracts in dependent specs in the same commit.
3. Run the listed checks and all new tests, then `npm test` and `npm run verify` before submission. Use disposable data for destructive tests. Do not use real conversations or send provider requests during automated testing. Identify any blocked command and what remains unverified.
4. Check off the step here only when its acceptance criteria pass. If blocked, leave it open, record the remaining issue in the handoff and avoid dependent work. Update user-facing docs with behavior changes. Run `npx prettier --check "specs/*.md"`.
5. Stage only your changes, inspect the staged diff, run `git diff --cached --check`, commit locally using a Conventional Commit and check `git status --short`. Report the hash, tests, limitations and next file. For extension changes remind the owner to reload in `chrome://extensions` and refresh affected tabs.

## Invariants across steps

- The normal parent owns the complete ordered archive. One compacted child represents memory through an exact parent message plus the remaining messages. Never infer coverage from the latest message at save time.
- For a valid boundary at position K, memory covers messages 1 through K. The child contains K+1 through the end in order. A new plan sends previous memory and only newly eligible messages. Rebuild deliberately starts at the beginning.
- Keep loopback, origin checks, pairing, locks, atomic writes, recovery, index invalidation and sanitized rendering intact. Keep transcript content out of diagnostics. Do not introduce an API key requirement.
- Compact only updates local working context. A fresh provider chat is required to start a new provider history. Hiding internal turns does not reclaim provider context. Estimates cannot establish the provider's actual remaining capacity.
- Keep manual Save and autosave completion checks, sidebar scroll, keyboard focus and accessible status feedback covered. Test changed shared behavior against ChatGPT, Claude, Gemini and DeepSeek fixtures.
