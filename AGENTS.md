# Local Chat App

These instructions apply throughout the repository. Local Chat archives conversations locally through a web app, a Chromium extension, and an Electron desktop shell.

## Working with the owner

- Start with `git status -sb` and inspect the relevant code, tests, and recent commits. Preserve existing work, including staged changes. Leave the branch unchanged for read-only tasks.
- **Never commit or push directly to `main`.** If you are on `main`, create and switch to a dedicated branch before editing anything, including documentation. Use `git switch -c <type>/<short-description>`, for example `git switch -c docs/compaction-specs`. On an existing task branch, stay there unless the user asks to switch.
- For a bug report, trace the cause, reproduce it with a focused regression test where possible, fix it, and verify the result. Respect requests for investigation or discussion only.
- **Commit completed changes automatically**, including documentation, unless the user asks otherwise. Stage only your changes, review the staged diff, and run `git diff --cached --check`. Immediately before committing, confirm `git branch --show-current` prints the intended task branch. If it prints `main` or nothing, create a task branch first. Keep unrelated changes out of the commit. Never discard someone else's edits to get a clean tree.
- Match recent commit subjects with a concise imperative Conventional Commit, such as `fix(extension): preserve chat list scroll position on sidebar refresh`. Check `git log --no-merges -8 --oneline` for examples. Leave commits local unless asked to push.
- Check `git status --short` afterward. Report the cause and fix, checks run, remaining limitations, and commit hash. For extension changes, remind the user to reload the unpacked extension in `chrome://extensions` and refresh affected tabs.

## Where to work

Read [CONTRIBUTING.md](CONTRIBUTING.md) for quality gates and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for component boundaries.

- **Server** — Keep `server.js` small. Put HTTP handling, business logic, and file access in `src/server/routes/`, `services/`, and `storage/` respectively. Preserve loopback access, origin checks, extension pairing, atomic writes, locking, and index invalidation.
- **Web UI** — Native ES modules under `public/app/` start at `main.mjs`. Keep rendering, event wiring, and controllers separate. Preserve keyboard focus, accessible labels, and Markdown sanitization.
- **Extension** — Read [browser-extension/README.md](browser-extension/README.md). Keep `content.js` focused on wiring. Provider selectors belong in `providers/`. Shared DOM detection lives in `content-dom.js`, button injection in `content-runtime.js`, completion checks in `content-autosave.js`, extraction in `content-message-save.js`, and the provider sidebar in `content-sidebar.js`.
- **Desktop** — See `electron/` and [DESKTOP_BUILD.md](DESKTOP_BUILD.md) for packaging and platform checks.

## Extension regressions to protect

- ChatGPT can show Copy between response segments. Keep manual Save and autosave gated on completion of the newest response. Check for thinking, streaming, a visible Stop control, and stable text. A resumed response must retain its autosave opportunity. Test other providers when changing shared logic.
- Preserve chat list scroll position during background and manual refreshes. Read it just before replacing the list so scrolling during a request counts. Switching folders starts at the top.

## Running and verifying

- Use `npm ci` for a fresh install. Run `npm start` for the web app at `http://127.0.0.1:3000`, `npm run desktop` for Electron, or load `browser-extension/` unpacked in Chromium.
- Use a disposable data directory for destructive tests, for example `LOCAL_CHAT_DATA_DIR="$(mktemp -d)" npm start` on macOS/Linux. Never commit private chats, credentials, runtime data, logs, or generated packages.
- Start with focused tests, for example `node --test test/content-runtime.test.js test/content-autosave.test.js test/content-sidebar.test.js`. Run `npm test` for the Node suite. Some tests require localhost access.
- Before submission or release, run `npm run verify`. It includes lint, formatting, syntax, Node tests, Playwright smoke, extension compaction E2E, and packaged Electron smoke checks. Report blocked or skipped checks clearly. Distinguish fixture coverage from live provider testing.
- For documentation edits, check changed files with `npx prettier --check AGENTS.md` or the corresponding paths and verify links and commands. Avoid repository-wide formatting for a small change.
