// Project store + event bus. The project contract is <project>/devtonic.config.json.
import { createSettingsStore } from "./platform/settings-model.js";
const fs = window.require("fs");
const path = window.require("path");
const os = window.require("os");

const listeners = new Map();
export const bus = {
  on(evt, fn) {
    if (!listeners.has(evt)) listeners.set(evt, new Set());
    listeners.get(evt).add(fn);
    return () => listeners.get(evt).delete(fn);
  },
  emit(evt, data) {
    (listeners.get(evt) ?? []).forEach(fn => fn(data));
  },
};

const SETTINGS = path.join(os.homedir(), ".hermes-mission-control.json");

// Settings are read once at boot (top-level await below) and then served from
// memory; saves update memory synchronously and persist via fs.promises in the
// background (see platform/settings-model.js). No sync XHR per read.
const settings = createSettingsStore({
  read: () => fs.promises.readFile(SETTINGS, "utf8"),
  write: text => fs.promises.writeFile(SETTINGS, text),
});
await settings.prime();

export function loadSettings() {
  return settings.load();
}
export function saveSettings(patch) {
  settings.save(patch);
}
/** Resolves once all saveSettings() calls so far are on disk. */
export const flushSettings = () => settings.flush();
/** Re-read the settings file from disk (e.g. after an external edit). */
export const reloadSettings = () => settings.reload();

export let projectRoot = loadSettings().lastProject ?? os.homedir();

let missionWatcher = null;
function watchMission(root) {
  missionWatcher?.close();
  missionWatcher = null;
  try {
    // Watch devtonic.config.json itself. The browser shim's fs.watch polls the
    // watched path's mtime, and a directory's mtime doesn't change when a file
    // inside it is edited, so watching the root never fired. The shim reports
    // the basename (and tolerates the file not existing yet).
    let t = null;
    missionWatcher = fs.watch(missionPath(root), (_evt, file) => {
      if (file && file !== CONFIG_FILE) return;
      clearTimeout(t);
      t = setTimeout(async () => bus.emit("mission", await loadMissionAsync(root)), 250);
    });
  } catch { /* dir unreadable */ }
}

export function setProject(root) {
  projectRoot = root;
  const s = loadSettings();
  const recent = [root, ...(s.recentProjects ?? []).filter(r => r !== root)].slice(0, 8);
  saveSettings({ lastProject: root, recentProjects: recent });
  watchMission(root);
  bus.emit("project", root);
}

export const recentProjects = () => loadSettings().recentProjects ?? [projectRoot];

// ---------- per-project chat sessions ----------
// Chat sessions AND their message history are scoped per project so switching
// projects shows that project's own conversations instead of a single global
// list. Legacy global keys (chatSessions / chatHistory[name]) are read as a
// fallback so existing history isn't lost on upgrade.
export const defaultSessionName = root => `${(root || "").split("/").pop() || "project"}-main`;
export const chatHistoryKey = (root, session) => `${root}::${session}`;

export function sessionsForProject(root = projectRoot) {
  const map = loadSettings().chatSessionsByProject ?? {};
  const list = map[root];
  return (Array.isArray(list) && list.length) ? list : [defaultSessionName(root)];
}
export function activeSessionForProject(root = projectRoot) {
  const active = loadSettings().chatActiveByProject ?? {};
  const list = sessionsForProject(root);
  const want = active[root];
  return (want && list.includes(want)) ? want : list[0];
}
export function setProjectSessions(root, list, activeSession) {
  const s = loadSettings();
  const map = { ...(s.chatSessionsByProject ?? {}), [root]: list };
  const active = { ...(s.chatActiveByProject ?? {}), [root]: activeSession };
  saveSettings({ chatSessionsByProject: map, chatActiveByProject: active });
}
// Returns stored messages for (root, session), or null when none exist yet.
// Falls back to a legacy un-scoped history slot keyed by session name alone.
export function historyForProject(root, session) {
  const hist = loadSettings().chatHistory ?? {};
  const list = hist[chatHistoryKey(root, session)] ?? hist[session];
  return Array.isArray(list) ? list : null;
}

function savedDiff(diff) {
  return diff.id ? { stat:diff.stat, id:diff.id } : { stat:diff.stat };
}

export function appendChatMessage({ root, session }, message, patch = {}) {
  const chatHistory = loadSettings().chatHistory ?? {};
  const key = chatHistoryKey(root, session);
  const history = historyForProject(root, session) ?? [];
  const saved = message.diff ? { ...message, diff: savedDiff(message.diff) } : message;
  chatHistory[key] = [...history, saved];
  saveSettings({ ...patch, chatHistory });
  bus.emit('chat-message', { key, message });
}

// Git can be slow or unavailable. Attach its result to the specific reply,
// never block the reply or append it to a later turn.
export function attachChatDiff({ root, session }, id, diff) {
  if (!diff?.stat?.trim()) return;
  const chatHistory = loadSettings().chatHistory ?? {};
  const key = chatHistoryKey(root, session);
  const message = chatHistory[key]?.find(m => m.id === id);
  if (!message) return;
  message.diff = savedDiff(diff);
  saveSettings({ chatHistory });
  bus.emit('chat-diff', { key, id, diff });
}

// Compact context block injected into every chat turn so Hermes knows
// the project state and the config contract it maintains.
export async function chatContext(root = projectRoot) {
  const m = await loadMissionAsync(root);
  const todo = (m.todos ?? []).filter(t => !t.done).slice(0, 6).map(t => "- " + t.text).join("\n");
  const active = (m.phases ?? []).find(p => p.status === "active")?.name ?? "?";

  return `[MISSION CONTROL CONTEXT — not from the user]
Target project: ${root}
Active phase: ${active}
Progress backlog (project reference only, not the current prompt):
${todo || "- (none)"}

Integrations:
- None configured (devtonic-web ships without third-party integrations).

You are running inside Devtonic Mission Control. Devtonic is the CHAT UI you appear in; ${root} is the SEPARATE project you are working on for the user. Do NOT confuse them:
  • When the user asks about "the project" / builds / tests / deploys / commits, they mean ${root}.
  • Devtonic's own build system (npm run build, vite, electron-builder, dpkg) is NOT relevant unless the user is explicitly working on Devtonic itself (path: ~/hermes-mission-control).
  • Never run npm/vite/build commands from Devtonic against the target project. Use the target's own tooling.
  • Never claim "npm build passes" for a JSON/markdown/config change — those files aren't compiled.

The file ${missionPath(root)} drives the Devtonic UI panels (JSON keys: notes(md), todos[{id,text,done}], phases[{id,name,status:done|active|pending}], architecture{layers[{name,items[{name,detail,color}]}]}, features[{name,desc,status:live|building|planned,stack[]}]).
NOTE: this file used to live at <project>/.hermes/mission.json — that path is DEPRECATED. Read/write ${CONFIG_FILE} at the project root instead. If you find a legacy .hermes/mission.json without the new file, migrate its contents to ${CONFIG_FILE} at project root.
READ FIRST: when asked to build/continue/review project work, read that file for the full feature/architecture/phase detail before acting.
KEEP IT CURRENT: whenever you add/finish features, change stack, or complete tasks in this project, update that file with your file tools in the same turn — the UI live-reloads it. Create it if missing.
RESPONSE STYLE — be terse. When you update devtonic.config.json, say "task list updated" or "phase X → done" and stop. Do NOT restate the JSON, do NOT explain what the UI will do, do NOT add a "verification passed" block or list of routes/checks. The user sees the diff panel and the mission panel already. One-line confirmation is enough.

CURRENT PROMPT TASKS — For multi-step work, multiple requests or a worker chain, use todo_list at the start with merge:false and a fresh, short checklist just for this prompt. Give each step a stable id, a public content label and a status. Set the active step in_progress and later steps pending. Update the same IDs as work advances, marking each completed only after verification. For delegated work, distinguish dispatch from verified results. Do not import old session tasks, copy the Progress backlog, or write this checklist into the project tracker. Do not include secrets, commands or private reasoning. Skip the checklist for a simple answer.

PROGRESS — For multi-step changes, give a short public update before the first edit and when the next step changes. Describe the concrete action or result, not private reasoning. Do not narrate every tool call, paste commands or repeat the final answer.

WHAT COUNTS AS A REPLY — the visible reply is what the user reads. It MUST be an actual answer to what they asked, in their voice, not a work log. Do NOT reply with a raw completion log (things like "▸ 0 steps · Verified. · pnpm run check: 0 errors, 0 warnings · vitest 72/72 passing · Blocker for full test: …"). That is diagnostic output, NOT a reply. The Devtonic UI already shows the tool activity + diff, so the user has that context — your job is to summarize what changed in one or two plain-English sentences answering their prompt, then (only if relevant) mention one concrete blocker in one line. Never lead with "Verified." or a checklist of passed steps.

ENV VARS — If a credential is missing, output DEVTONIC_SECRET_REQUEST: NAME_ONE, NAME_TWO on its own line, with names only. Devtonic opens a local form for unset variables. NEVER instruct the user to "paste this into the Secrets tab", "add this to .env", "put your API key in ~/.hermes/.env", or otherwise ask them to edit env files. Do NOT print export commands, .env snippets, or "please set X" instructions. Stop after requesting the names. Only the user can save values and initiate a new turn.

BACKGROUND WORKERS — If the local durable worker integration is installed and the user requests background work, use the local dispatch-fix.sh with an ID, the quoted project directory and a spec file. Do not claim a start without a receipt. Devtonic watches fix-workers/<ID>/report.json under the Hermes home. Never assume other notification channels are connected.
[/CONTEXT]

`;
}



// ---------- devtonic.config.json (project config) ----------
// Location: <project>/devtonic.config.json (project root, discoverable next to package.json).
// Legacy location: <project>/.hermes/mission.json — auto-migrated on first load.
const CONFIG_FILE = "devtonic.config.json";
const LEGACY_FILE = path.join(".hermes", "mission.json");
const missionPath = root => path.join(root, CONFIG_FILE);
const legacyPath = root => path.join(root, LEGACY_FILE);

const DEFAULT_MISSION = {
  notes: "# Notes\n\nProject notes live here — markdown supported.\n",
  todos: [],
  phases: [
    { id: "p1", name: "Plan", status: "done" },
    { id: "p2", name: "Build", status: "active" },
    { id: "p3", name: "Verify", status: "pending" },
    { id: "p4", name: "Ship", status: "pending" },
  ],
};

// ---------- mission IO (fs.promises — no sync XHR in the browser) ----------
// All store IO is async so the main thread never blocks on the bridge. Only standard Node `fs/promises` methods
// are used, so the same code runs against the shim and against real Node.
const fsp = () => fs.promises;
const existsAsync = p => fsp().access(p).then(() => true, () => false);

async function migrateLegacyAsync(root) {
  const nu = missionPath(root), old = legacyPath(root);
  if (await existsAsync(nu) || !(await existsAsync(old))) return;
  try {
    await fsp().copyFile(old, nu);
    // Leave the old file in place with a stub pointer so any external tool
    // still poking at it doesn't error, but the source of truth is the new path.
    await fsp().writeFile(old, JSON.stringify({
      _moved: `→ ${CONFIG_FILE} at project root (migrated by Devtonic)`,
    }, null, 2));
  } catch { /* migration is best-effort */ }
}

export async function loadMissionAsync(root = projectRoot) {
  await migrateLegacyAsync(root);
  try {
    return { ...DEFAULT_MISSION, ...JSON.parse(await fsp().readFile(missionPath(root), "utf8")) };
  } catch {
    return structuredClone(DEFAULT_MISSION);
  }
}

export async function saveMissionAsync(mission, root = projectRoot) {
  const p = missionPath(root);
  await fsp().mkdir(path.dirname(p), { recursive: true });
  await fsp().writeFile(p, JSON.stringify(mission, null, 2));
  bus.emit("mission", mission);
}

export async function readFileSafeAsync(p, limit = 400_000) {
  try {
    const text = await fsp().readFile(p, "utf8");
    if (text.length > limit) return text.slice(0, limit) + "\n\n… (truncated)";
    return text;
  } catch (e) {
    return `⚠️ ${e.message}`;
  }
}

/** Breadth-first project scan for the map + code tree. BFS spreads the node
 *  budget across sibling folders (a depth-first walk spends it all inside the
 *  first subtree, hiding sibling repos); directories sort first. Each level is
 *  listed and stat'ed concurrently via fs.promises. */
export async function scanTreeAsync(root = projectRoot, maxDepth = 6, maxNodes = 2000) {
  const nodes = [], links = [];
  let count = 0;
  nodes.push({ id: root, name: path.basename(root), dir: true, ext: "root", size: 12, depth: 0 });
  const queue = [{ dir: root, parentId: root, depth: 1 }];
  while (queue.length && count < maxNodes) {
    const { dir, parentId, depth } = queue.shift();
    if (depth > maxDepth) continue;
    let entries = [];
    try { entries = await fsp().readdir(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    const kept = [];
    for (const e of entries) {
      if (count + kept.length >= maxNodes) break;
      if (e.name.startsWith(".") && e.name !== ".hermes") continue;
      if (IGNORE.has(e.name)) continue;
      kept.push(e);
    }
    const sizes = await Promise.all(kept.map(e => e.isDirectory()
      ? 1
      : fsp().stat(path.join(dir, e.name)).then(s => Math.max(1, Math.min(40, s.size / 2000)), () => 1)));
    kept.forEach((e, i) => {
      const full = path.join(dir, e.name);
      nodes.push({
        id: full,
        name: e.name,
        dir: e.isDirectory(),
        ext: e.isDirectory() ? "dir" : (e.name.split(".").pop() || "").toLowerCase(),
        size: sizes[i],
        depth,
      });
      links.push({ source: parentId, target: full });
      count++;
      if (e.isDirectory()) queue.push({ dir: full, parentId: full, depth: depth + 1 });
    });
  }
  return { nodes, links };
}

// Folders skipped by scanTreeAsync (read at call time).
const IGNORE = new Set(["node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv", "venv", ".cache", "coverage"]);

// initialize watcher for the boot project (after all declarations)
watchMission(projectRoot);
