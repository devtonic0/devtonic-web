# devtonic-web

**Devtonic in your browser.** A dockable mission-control workspace for building software with AI coding agents.

Point it at a project folder and you get a living view of the codebase and of the agent working on it:

- **⚡ Hermes chat**: drives a real [Hermes](https://github.com/NousResearch/hermes-agent) agent (or [devtonic-agent](https://github.com/devtonic0/devtonic-agent)) against your project, with a live tool-call feed and git diffs per turn
- **🏛 Architecture / 🧩 Features / 🗺 Flow / ▣ Progress**: living diagrams driven by `devtonic.config.json` at the project root; the agent edits it, panels update in real time
- **🌐 Map**: 3D import graph of the codebase
- **⌥ Code**: CodeMirror 6 editor with lint/typecheck
- **❯ Terminal, ⎇ Git, 🚀 Servers, ⚙ Processes, 🗄 Database, 🔑 Secrets, ✎ Notes**

This is the open-source, browser-based, integration-free edition of the Devtonic desktop app. There's no Notion, Gmail, or Calendar: just the dev workspace.

## Quick start

Once the package is on npm (see [ROADMAP.md](./ROADMAP.md)):

```bash
npx devtonic-web                         # prints http://127.0.0.1:4777/?token=… and opens it
npx devtonic-web --port 4800 --no-open
npx devtonic-web --help
```

The npm package ships the UI prebuilt, so there's no build step, and its only runtime dependency is `ws`.

From source:

```bash
git clone https://github.com/devtonic0/devtonic-web && cd devtonic-web
npm ci
npm run build
npm start          # prints http://127.0.0.1:4777/?token=… and opens it
```

You need Node ≥ 20 on Linux or macOS. For the chat panel, install Hermes first: `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash` (or devtonic-agent).

The bridge looks for the agent CLI in this order: the `DEVTONIC_HERMES` env var (e.g. `DEVTONIC_HERMES=/path/to/devtonic-agent npm start`), then `hermes` on `PATH`, then common install directories (`~/.local/bin`, `~/.hermes/bin`, `/opt/homebrew/bin`, `/usr/local/bin`). On startup the server prints which binary it picked. If no agent is found, the UI opens a first-run setup screen with copyable install steps for your platform (and can run the official installer for you); if you skip it, a banner stays at the top with a re-check button until the agent is installed.

## Using the workspace

Start with **Hermes** and **Code** side by side. Click a sidebar item or press **Ctrl/⌘ K** to search all panels and actions. Use the project button to switch folders, create a project or rescan it. Collapse the sidebar or toggle the light/dark theme with its icon buttons.

- Select **Workspace** or **Project** to fold just that group. Project starts folded. Both sidebar widths remember your choices, and the finder can still open hidden tools. [Compare the layouts](docs/images/sidebar.png).
- Chat follows new replies, activity and worker reports. Scroll up to read without losing your place. Select **Latest** or scroll to the bottom to follow again.
- **Code** looks at the filename and contents to identify the language, including scripts without an extension. Select the syntax error count to jump to an error. **Tab** accepts a displayed local suggestion and **Esc** dismisses it. Suggestions use the open document and its language, not a model. Run **Problems** separately for project checks.
- Drag a sidebar item or tab to the middle of a pane to add a tab, or to an edge to split. Drag the dotted grip to move a whole pane. **Esc** cancels a drag. Use the pane's expand button to maximize or restore it.
- **Undo** appears briefly after a move. Find **Reset workspace layout** to return to the initial split without losing open modules. Layout is saved in this browser. Terminal and Git don't start until first displayed.
- Drafts follow each project and conversation while the page is open. Reloading clears unsent drafts. You can move the chat and compose the next message during a turn; finish or stop the turn before switching conversations or projects.
- Press **Enter** to send, or **Shift+Enter** for a new line. While a turn is running, **Enter** or **Queue** adds a follow-up. Prompts run in order. Remove any pending prompt before it starts.
- **Interrupt & send** (**Ctrl+Enter**, or **⌘+Enter** on Mac) stops the current turn and puts your new prompt ahead of earlier follow-ups. It waits for the current turn to end. It cannot undo actions already taken.
- **Stop** leaves any remaining queue paused. Use **Resume queue** to continue. Failures also pause the queue. A request for secrets or an uncertain connection pauses automatic sending; check the session before resuming. This controls foreground chat, not detached workers. Queues belong to one project and conversation, stay in memory and clear on reload or exit.
- With a local fix-worker runner installed, verified background jobs post status cards and results to the originating chat, including after a reload. **View worker** opens the details. Workers are independent of the foreground stop button. See [the receipt contract](./ARCHITECTURE.md#worker-inbox-and-notifications) for API adapter requirements.
- **Activity** shows public progress notes, tool results and live edits, then folds away. Expand the file count below a reply or finished worker report to choose a file. **Git diff** opens the run in a docked tab with line numbers and a path filter. **Working tree** switches to current files instead. Changes are measured over a time interval, so overlapping work can appear too. [Local review storage and limits](./ARCHITECTURE.md#git-reviews).

## Find model prices

Open **Usage → Find prices**. The app downloads the public models.dev catalog and matches provider and model IDs locally. It refreshes estimates for the last 30 days, including separate cache reads and writes. Choose a period to see totals, daily values and individual models.

Manual fields take **USD per million tokens**, not token counts. For example, enter `0.40` for a cache read price of $0.40 per million. Blank uses the listed price; `0` means free. The app ignores saved manual prices outside $0–$10,000 per million and uses listed prices when available. **Reset manual rates** clears only that model’s overrides.

Hermes amounts win over estimates. Subscription usage such as OpenAI Codex stays **Included**. Its **API equivalent** is a comparison, not a bill, and does not count toward daily alerts. List prices are current base rates, not historical invoices or long-context tiers. Missing amounts remain unknown, not free.

## Follow live work in Agents

Open **Workspace → Tasks** or choose **View tasks** on a running plan. The current prompt's checklist clears when the turn ends, including after a confirmed stop. Background work appears separately. Select a run in **Workers** to inspect its reported steps. A runner that doesn't publish a checklist still shows its status; Devtonic doesn't guess steps from logs. Use **Agents** for queued prompts and **Progress** for the saved project backlog.

Open **Agents** next to Hermes in the sidebar. The top card follows the current chat: the prompt, elapsed time, what Hermes is doing and which messages are waiting. A check marks a finished step, a spinning ring marks work in progress and a dotted ring marks a pending step. With a reported plan, the bar counts completed steps. Without one, the panel shows recent activity without guessing a percentage. Motion respects your system’s reduced-motion setting.

- **Open chat** returns to the composer to stop the turn or manage queued prompts. A paused queue stays put until you resume it.
- **Background workers** lists verified dispatches for this project, even from another chat. Select a worker for details. Finished runs leave the panel; their reports stay in the original chat.
- **Schedules** opens recurring jobs. **Progress** still holds the project checklist. Existing layouts keep the former Tasks tab in place under its new name.

![Agents showing a live three-step plan and one queued follow-up in an isolated test project](docs/images/agents.png)

## Chat transports

**Structured streaming chat (recommended):** when the agent's API server is running (set a strong `API_SERVER_KEY` in the agent's `.env`, which enables it, then start the gateway with `hermes gateway`), the chat panel streams each turn over the agent's HTTP API instead of spawning the CLI. You get the reply token by token, per-tool start/finish steps, a stop button that cancels the run, and **approval prompts for dangerous commands right in the chat**. The bridge proxies `/api/agent/*` to `http://127.0.0.1:8642` (override with `DEVTONIC_AGENT_URL`, or the agent's `API_SERVER_PORT`) and adds the API key itself (`DEVTONIC_AGENT_KEY`, else `API_SERVER_KEY` from the environment or `$HERMES_HOME/.env`), so the key never reaches the browser. The badge in the chat header shows `api` or `cli`; hover it to see why. Set `DEVTONIC_AGENT_API=0` to always use the CLI. If the API is unavailable before submission, Chat can fall back to the CLI. A lost connection after submission is never an automatic retry: check the session first. When the agent supports session model locks, the model (including smart routing's per-prompt tier pick) is pinned on the agent session with `POST /api/sessions/{id}/model` whenever it changes, instead of being sent on every turn; the chat notes each new pin. Older agents, or a model the agent can't route, get the model per turn as before.

**CLI fallback:** use a Hermes build supporting `--cli chat --format stream-json` for both resume and `--create-if-missing`. Chat reads this turn’s structured output, not a shared agent log. The CLI keeps separate sessions per project, conversation and model route. Tool diagnostics and reasoning are not shown in the conversation. When a tool needs credentials, review the requested names and choose where to save them locally. Saving does not rerun the task.

**Resume agent sessions:** with the API available, the session dropdown in the chat header has **⟲ resume agent session…**. It lists the agent's sessions (from any surface: CLI, gateway, desktop, API), most recent first, with pinned ones on top, a filter box, an archived toggle and paging. Picking one loads its conversation (user/assistant messages from the latest 200 rows; scroll up for older pages), adds it to this project's session list, and makes it active, so the next turn continues that session on the agent.

Each row also has actions (shown on hover): **✎ rename** (Enter saves; an empty title clears it), **📌 pin/unpin**, **🗄 archive/unarchive**, **⑂ fork** (the agent copies the conversation into a new session and marks the original as branched; the chat switches to the fork) and **🗑 delete** (asks to confirm, then deletes it on the agent and drops it from this project's session list; if it was the active session, the chat switches to the next one).

When the badge says `cli` because no API key is configured, a hint bar under the chat header offers **enable agent API**: the bridge generates a random 64-hex-char `API_SERVER_KEY` into the agent's `.env` (`$HERMES_HOME/.env`, mode 0600; it never overwrites an existing key and never sends the key to the browser). Then click **restart gateway** (the bridge runs `hermes gateway restart` with the CLI it resolved and waits for the API to come up), or copy the command from the hint and click **re-check**. The hint also explains a rejected key or an unreachable gateway, and can be hidden for the session.

### Development

```bash
npm run serve   # bridge server on :4777 without opening a browser (prints the token URL)
npm run dev     # vite on :5173 with /api proxied; open http://localhost:5173/?token=<token>
npm run build && npm test   # unit + bridge integration tests, plus a headless-Chrome UI smoke test
```

The UI smoke suite (`test/ui-smoke.test.mjs`) boots the bridge against `dist/` with a throwaway `HOME` and Chrome profile. It opens every panel, checks onboarding, drags a running chat between panes, and exercises drafts, worker delivery, API session resume and approvals using local fixtures. It auto-detects Chrome/Chromium (override with `DEVTONIC_CHROME=/path/to/chrome`). Locally it is skipped when no browser or `dist/` is found; in CI a missing browser is a failure.

## How it works

The UI runs in a browser tab. A **local bridge** handles host operations:

```
browser tab ──HTTP /api/fs, /api/exec──▶ server/index.mjs (127.0.0.1 only, token-guarded)
            ──WebSocket /api/proc─────▶   spawns git / hermes / rg / bash with streamed stdio
```

`src/platform/shim.js` installs `window.require("fs" | "path" | "os" | "child_process")` backed by that bridge. Browser-only features (opening links, clipboard, notifications, zoom, file pickers) come from `src/platform/web.js`; there is no `window.require("electron")`, so custom panels should import `web.js` directly. File IO is async only: use `await fs.promises.readFile(...)` etc.; the old `fs.*Sync()` methods throw `ERR_SYNC_FS_REMOVED`. For details, see [ARCHITECTURE.md](./ARCHITECTURE.md).

**Notifications:** to get a desktop notification when a background agent worker finishes while you're in another tab, open **⚙ Settings → notifications** and click **enable**.

## Security

The bridge gives the page **full local shell and filesystem access as your user**. That's the whole point, and it's also why:

- it binds to `127.0.0.1` only
- API requests and process sockets require a per-launch token (or `DEVTONIC_TOKEN`); keep the printed URL private. The browser removes its query from history, but stores the token locally
- the bridge rejects foreign hosts and cross-origin requests, and chat and Notes sanitize Markdown and block embedded images
- you should never put it behind a reverse proxy or expose the port

## Roadmap

See [ROADMAP.md](./ROADMAP.md). This repo is improved continuously by an autonomous agent loop: each change lands as a documented PR that must pass CI.

## License

MIT
