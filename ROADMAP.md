# Roadmap

Items are worked top-down by the autonomous improvement loop. When an item lands, its PR checks it off here and links to it.

## Phase 1: Solid browser port
- [x] Replace `prompt()` folder picker with an in-app directory browser (via `/api/fs readdirSync`) ([#2](https://github.com/devtonic0/devtonic-web/pull/2))
- [x] Remove dead Electron-only code paths (desktop notifications for workers → Web Notifications API; `.desktop` launcher refs) ([#3](https://github.com/devtonic0/devtonic-web/pull/3))
- [x] Migrate the remaining compatibility-only `window.require("electron")` callers (third-party panels) and then drop the stand-in from the shim ([#4](https://github.com/devtonic0/devtonic-web/pull/4))
- [x] Make process listing panels (Tasks, Processes, Servers) cross-platform: they currently assume Linux `ps --sort` / `ss` ([#5](https://github.com/devtonic0/devtonic-web/pull/5))
- [x] Remove hard-coded `~/.local/bin/hermes`; resolve via `which hermes` / `DEVTONIC_HERMES` env ([#6](https://github.com/devtonic0/devtonic-web/pull/6))
- [x] Code-split heavy panels (Map3D/three.js, CodeMirror) and drop the main chunk below 800 kB ([#7](https://github.com/devtonic0/devtonic-web/pull/7))
- [x] Browser panel: detect frame-blocked sites and offer "open in new tab" ([#8](https://github.com/devtonic0/devtonic-web/pull/8))

## Phase 2: Quality
- [ ] ESLint + Prettier config and CI step (needs new devDependencies; the unattended loop's package-install guard blocks this, so it needs a maintainer-run `npm i -D`)
- [x] Unit tests for `store.js` config IO and `routing.js` tier selection (also fixes the config watcher, which never fired in the browser shim) ([#9](https://github.com/devtonic0/devtonic-web/pull/9))
- [x] UI smoke test: boot server, load UI, assert each default panel renders without console errors (headless Chrome over CDP instead of Playwright, no new dependency) ([#17](https://github.com/devtonic0/devtonic-web/pull/17))
- [x] Async fs migration (first slice): add `fs.promises` to shim; async `fs.watch`; convert polling panels Tasks, Usage, Workers off sync XHR ([#10](https://github.com/devtonic0/devtonic-web/pull/10))
  - [x] Convert remaining panels (Hermes chat model/env reads, Notes, Config, Progress, Code file tree/open/save/replace) to `fs.promises`; async store helpers ([#11](https://github.com/devtonic0/devtonic-web/pull/11))
  - [x] Convert the mission readers in Architecture, Features, Flow, Map (incl. import scan) and Secrets (env discovery/edit via `secrets-model.js`) to `fs.promises`; shared `useMission()` hook ([#12](https://github.com/devtonic0/devtonic-web/pull/12))
  - [x] Settings IO: in-memory cache primed at boot (`settings-model.js`), coalesced async writes via `fs.promises` ([#13](https://github.com/devtonic0/devtonic-web/pull/13))
  - [x] Convert `env-prompt.js` (async, injectable `fsp`/`home`, tested on node + shim), the Code lint/fix helpers, and the one-shot reads in Servers, Database, Autosetup and Workspace ([#14](https://github.com/devtonic0/devtonic-web/pull/14))
  - [x] Convert `llm.js` env/config reads (async `llmClient`), the Tasks output reader, and the picker's `platform/web.js` directory listing (stale-listing guard) to `fs.promises` ([#15](https://github.com/devtonic0/devtonic-web/pull/15))
  - [x] Convert the remaining sync callers (App worker reports + project open, `store.js` mission/legacy-migrate/scan helpers, Git's `gh` lookup); then remove sync XHR from the shim ([#16](https://github.com/devtonic0/devtonic-web/pull/16))

## Phase 3: Agent integration
- [x] Structured streaming chat via devtonic-agent's API (replace log tailing): bridge `/api/agent/*` proxy (key stays server-side), SSE turn reducer, streamed replies, tool steps, in-chat approvals, run stop; CLI retained as fallback ([#19](https://github.com/devtonic0/devtonic-web/pull/19))
  - [x] Show a one-click "enable the agent API" hint (generates `API_SERVER_KEY` into the agent's `.env`) when the badge says `cli` because the API is off; also explains restart / rejected-key states ([#20](https://github.com/devtonic0/devtonic-web/pull/20))
    - [x] Restart the agent gateway from the hint (`POST /api/agent/restart` runs the CLI's gateway restart via the bridge, then waits for the API) ([#21](https://github.com/devtonic0/devtonic-web/pull/21))
  - [x] Pin the session's model with `POST /api/sessions/{id}/model` when smart routing picks a different tier, instead of passing `model` per turn (gated on the agent's `session_model_lock` capability; per-turn fallback) ([#22](https://github.com/devtonic0/devtonic-web/pull/22))
- [x] Session list and resume from agent API (bridge `GET /api/agent/sessions[/:id/messages]`, resume picker in the chat session dropdown, transcript loaded into the chat) ([#23](https://github.com/devtonic0/devtonic-web/pull/23))
  - [x] Session management from the picker: rename, pin/archive, delete (`PATCH`/`DELETE /api/sessions/{id}`) and fork (`POST /api/sessions/{id}/fork`) ([#24](https://github.com/devtonic0/devtonic-web/pull/24))
  - [x] Load older messages of a resumed session on scroll-up (offset paging) instead of only the latest 200 ([#25](https://github.com/devtonic0/devtonic-web/pull/25))
- [x] First-run onboarding: detect missing agent and show install instructions (wizard with per-platform steps + broken `DEVTONIC_HERMES` detection, persistent banner after skip) ([#18](https://github.com/devtonic0/devtonic-web/pull/18))

## Browser workspace parity
- [x] Find provider prices in Usage, recalculate estimates locally and separate subscription comparisons from spend.
- [x] Validate manual unit prices, ignore invalid saved overrides and reset prices per model.
- [x] Replace Tasks with live Agents: show the current prompt, reported plan steps, pending follow-ups and verified project workers. Keep cron controls in Schedules.
- [x] Clear the prompt checklist at turn end. Show verified worker checklists separately in Tasks and Workers when the runner publishes them.
- [x] Remember folded sidebar groups. Follow chat activity until the reader scrolls up, with a shortcut back to Latest.
- [x] Detect extensionless scripts, mark syntax errors and offer local completions in Code.
- [x] Queue follow-ups, interrupt with a priority prompt, remove queued items and resume after a stop.
- [x] Show public progress and live edits, collapse completed activity and review per-run Git patches from chat and Workers.
- [x] Sidebar, searchable panels and projects, compact mode, light/dark theme and a lazy, cached dock with tab/pane drag, split, reorder, cancel, undo, reset and validated restore.
- [x] Project/session drafts, immediate replies and scoped diffs; retain API session management and approvals. Read CLI `stream-json` on both resume and create, without tailing a shared log or replaying uncertain submissions.
- [x] Route verified worker receipts and reports back to their originating chat after navigation or reload. Keep Web Notifications opt-in.
- [x] Sanitize Markdown, restrict local host/origin and environment exposure, and cover real dock movement and both chat transports with isolated Chrome fixtures.
- [ ] Gateway adapter: supply paired terminal events with a stable call ID and a complete dispatch receipt for reliable worker attribution on preview-only API streams. See [worker inbox](./ARCHITECTURE.md#worker-inbox-and-notifications).
- [ ] Coordinate settings writes and worker notifications between concurrently open browser tabs.

## Phase 4: Distribution
- [ ] `npx devtonic-web` publish (npm), including build-on-install or prebuilt `dist/`
  - [x] Make the package npm-ready: `bin/devtonic-web.mjs` CLI (`--port`, `--no-open`, `--version`, `--help`), prebuilt `dist/` via `prepack`, runtime deps trimmed to `ws`, pack-contents tests ([#26](https://github.com/devtonic0/devtonic-web/pull/26))
  - [ ] Publish to npm (needs a maintainer `npm login` + `npm publish`; optionally a tag-triggered release workflow with an `NPM_TOKEN` secret)
- [ ] Optional: bundle as the web frontend for the devtonic-agent standalone app
