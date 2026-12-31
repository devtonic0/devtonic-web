import React, { useEffect, useRef, useState } from "react";
import DockLayout, { isDragging } from "rc-dock";
import { GripVertical, Maximize2, Minimize2, Undo2 } from 'lucide-react';
import { defaultLayout, restoreLayout } from './dock-layout.mjs';
import "rc-dock/dist/rc-dock.css";
import "./workspace.css";
import Chat from "./panels/Chat.jsx";
import Review from './panels/Review.jsx';
import { beginWorkerReview, deliverWorker } from './reviews.js';
import Flow from "./panels/Flow.jsx";
import Progress from "./panels/Progress.jsx";
import Notes from "./panels/Notes.jsx";
import Browser from "./panels/Browser.jsx";
import Terminal from "./panels/Terminal.jsx";
import Git from "./panels/Git.jsx";
import Architecture from "./panels/Architecture.jsx";
import FeatureMap from "./panels/FeatureMap.jsx";
import Config from "./panels/Config.jsx";
import Secrets from "./panels/Secrets.jsx";
import Usage from "./panels/Usage.jsx";
import Workspace from "./panels/Workspace.jsx";
import Setup, { AgentBanner } from "./panels/Setup.jsx";
import Database from "./panels/Database.jsx";
import Settings from "./panels/Settings.jsx";
import Help from "./panels/Help.jsx";
import Processes from "./panels/Processes.jsx";
import Workers, { openWorker } from "./panels/Workers.jsx";
import Servers from "./panels/Servers.jsx";
import Agents, { CurrentTasks } from './panels/Agents.jsx';
import Schedules from './panels/Schedules.jsx';
import { agentMonitor } from './agent-monitor.mjs';
import Autosetup from "./panels/Autosetup.jsx";
import { lazyPanel } from "./panels/lazy.jsx";

// Heavy panels live in their own chunks (see src/panels/lazy.jsx).
const Map3D = lazyPanel(() => import("./panels/Map3D.jsx"), "Map");
const Code = lazyPanel(() => import("./panels/Code.jsx"), "Code");
import { bus, projectRoot, setProject, loadSettings, saveSettings } from "./store.js";
import Navigation, { PanelLabel } from './Navigation.jsx';

import { pickFolder, reloadApp, setUiScale, notify } from "./platform/web.js";
import { createWorkerInbox } from './worker-inbox.mjs';
import { hermesFound } from "./platform/hermes.js";
import { shouldShowWizard, shouldShowBanner } from "./platform/onboarding-model.js";

const TABS = {
  chat: { label: "Hermes", content: <Chat /> },
  usage: { label: "Usage", content: <Usage /> },
  // Keep the saved dock ID so existing split layouts reopen in place.
  tasks: { label: "Agents", content: <Agents /> },
  plan: { label: "Tasks", content: <CurrentTasks /> },
  schedules: { label: "Schedules", content: <Schedules /> },
  workers: { label: "Workers", content: <Workers /> },
  procs: { label: "Processes", content: <Processes /> },
  servers: { label: "Servers", content: <Servers /> },
  map: { label: "Map", content: <Map3D /> },
  browser: { label: "Browser", content: <Browser /> },
  arch: { label: "Architecture", content: <Architecture /> },
  features: { label: "Features", content: <FeatureMap /> },
  flow: { label: "Flow", content: <Flow /> },
  progress: { label: "Progress", content: <Progress /> },
  terminal: { label: "Terminal", content: <Terminal /> },
  git: { label: "Git", content: <Git /> },
  review: { label: "Git diff", content: <Review /> },
  notes: { label: "Notes", content: <Notes /> },
  code: { label: "Code", content: <Code /> },
  config: { label: "Config", content: <Config /> },
  secrets: { label: "Secrets", content: <Secrets /> },
  workspace: { label: "Workspace", content: <Workspace /> },
  database: { label: "Database", content: <Database /> },
  settings: { label: "Settings", content: <Settings /> },
  help: { label: "Help", content: <Help /> },
};

const layoutKey = 'devtonic.workspace.v1';
const VisibleTabs = React.createContext([]);

// Keep a mounted module alive when it changes panes, without initializing
// hidden modules (e.g. a terminal) just because they're in a saved layout.
function VisitedPanel({ id, children }) {
  const active = React.useContext(VisibleTabs).includes(id);
  const [visited, setVisited] = useState(false);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  return active || visited ? children : null;
}

function loadTab({ id }) {
  const { label, content } = TABS[id];
  const pinned = id === 'chat' || id === 'code';
  return {
    id, title: <PanelLabel id={id} label={label} />,
    content: pinned ? content : <VisitedPanel id={id}>{content}</VisitedPanel>,
    cached: true, group: 'workspace', minWidth: 200, minHeight: 150, closable: !pinned,
  };
}
const groups = {
  workspace: {
    floatable: false, animated: false, maximizable: true,
    panelExtra(panel, dock) {
      const full = panel.parent.mode === 'maximize';
      return <div className="pane-tools">
        {!full && <span className="pane-grip" title="Drag to move this entire pane"><GripVertical size={16} /></span>}
        <button title={full ? 'Restore pane' : 'Maximize pane'} onMouseDown={e => e.stopPropagation()}
          onClick={() => dock.dockMove(panel, null, 'maximize')}>
          {full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
      </div>;
    },
  },
};

// Global restart banner — surfaces whenever any panel emits `config-dirty`.
// Config panel emits it after `hermes config set`; Secrets emits it after
// any env-file edit; extend anywhere else you save state that requires re-init.
function RestartBanner() {
  const [reason, setReason] = React.useState("");
  React.useEffect(() => bus.on("config-dirty", ({ reason }) => setReason(reason || "settings changed")), []);
  if (!reason) return null;
  return (
    <div style={{
      display: "flex", alignItems: "center", gap: 10,
      padding: "8px 14px", background: "rgba(125,211,252,0.10)",
      borderBottom: "1px solid var(--accent)", color: "var(--text)", fontSize: 12,
    }}>
      <span style={{ color: "var(--accent)" }}>↻</span>
      <span style={{ flex: 1 }}>{reason} — reload Devtonic to apply everywhere.</span>
      <button className="send-btn" onClick={reloadApp}>Reload now</button>
      <button className="tb-btn" onClick={() => setReason("")}>Later</button>
    </div>
  );
}

export default function App() {
  const dockRef = useRef(null);
  const previousLayout = useRef(null);
  const [initialLayout] = useState(() => restoreLayout(localStorage.getItem(layoutKey), Object.keys(TABS)));
  const [undo, setUndo] = useState(null);
  useEffect(() => { trackPanels(dockRef.current.saveLayout()); }, []);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), 8000);
    return () => clearTimeout(timer);
  }, [undo]);
  useEffect(() => {
    const z = loadSettings().uiScale;
    if (z && z !== 100) setUiScale(z);
    // Notification permission is requested from Settings → notifications,
    // because browsers only allow the prompt from a user gesture.
  }, []);

  useEffect(() => {
    const path = window.require('path');
    const inbox = createWorkerInbox({
      fsp: window.require('fs').promises, path,
      directory: path.join(process.env.HERMES_HOME || path.join(window.require('os').homedir(), '.hermes'), 'fix-workers'),
      onActivity: agentMonitor.publishWorkers,
      load: loadSettings, save: saveSettings, deliver: deliverWorker, beginReview: beginWorkerReview,
      async alive(pid) { try { await process.kill(pid, 0); return true; } catch { return false; } },
      notify(id, status, text) {
        if (loadSettings().workerNotifications === false) return;
        notify(`${id} ${status}`, { body: text, tag: `worker-${id}`, onClick: () => openWorker(id) });
      },
    });
    const off = bus.on('worker-started', ({ target, receipt }) => inbox.started(target, receipt));
    inbox.poll();
    const timer = setInterval(inbox.poll, 3000);
    return () => { off(); clearInterval(timer); };
  }, []);

  const [proj, setProj] = useState(projectRoot);
  const [theme, setTheme] = useState(loadSettings().theme ?? "dark");
  const [active, setActive] = useState([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => bus.on('chat-busy', setBusy), []);
  const [needsSetup, setNeedsSetup] = useState(() =>
    shouldShowWizard({ setupDone: loadSettings().setupDone, found: hermesFound() }));
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const showAgentBanner = !needsSetup &&
    shouldShowBanner({ setupDone: loadSettings().setupDone, found: hermesFound(), dismissed: bannerDismissed });
  const [ask, setAsk] = useState(null); // { title, value, cb }
  const [setupRoot, setSetupRoot] = useState(null); // trigger auto-setup modal
  // Check if project needs setup; show modal or open it as-is.
  // A project is "set up" if it has devtonic.config.json at root OR the legacy
  // .hermes/mission.json (which we'll migrate on first load).
  async function openProject(root) {
    const fsp = window.require("fs").promises;
    const p = window.require("path");
    const exists = f => fsp.access(f).then(() => true, () => false);
    const [hasConfig, hasLegacy] = await Promise.all([
      exists(p.join(root, "devtonic.config.json")),
      exists(p.join(root, ".hermes", "mission.json")),
    ]);
    if (!hasConfig && !hasLegacy) {
      setSetupRoot(root);
    } else {
      switchProject(root);
    }
  }

  function switchProject(root) {
    // Check after async picking/setup, before setProject persists the root and resets panels.
    const change = new Event("before-project-switch", { cancelable: true });
    bus.emit(change.type, change);
    if (change.defaultPrevented) return;
    setProject(root);
    setProj(root);
  }

  // New project: create folder + git init + starter mission.json, then focus
  // the chat — Hermes sets everything else up from the docs you paste.
  async function newProject() {
    const base = await pickFolder({ title: "Create the new project inside…" });
    if (!base) return;
    setAsk({
      title: "Project name",
      value: "new-project",
      cb: name => createProject(base, name),
    });
  }

  async function createProject(base, name) {
    if (!name?.trim()) return;
    const fsp = window.require("fs").promises;
    const path = window.require("path");
    const { execFile } = window.require("child_process");
    const root = path.join(base, name.trim());
    await fsp.mkdir(root, { recursive: true });
    // The shim's child_process is async-only (no execFileSync).
    await new Promise(res => execFile("git", ["init"], { cwd: root }, () => res()));
    // Empty project → open the auto-setup modal so Hermes scans and populates.
    await openProject(root);
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    saveSettings({ theme });
  }, [theme]);

  async function pickProject() {
    const folder = await pickFolder({ title: "Open project" });
    if (folder) openProject(folder);
  }

  function openTab(key) {
    const dock = dockRef.current;
    if (!dock || !Object.hasOwn(TABS, key)) return;
    const existing = dock.find(key);
    const full = dock.getLayout().maxbox?.children[0];
    const target = existing || dock.find('code');
    if (!target) return;
    if (full && target.parent !== full) {
      dock.dockMove(full, null, 'maximize');
      requestAnimationFrame(() => openTab(key));
      return;
    }
    if (existing) {
      dock.updateTab(key, null, true);
    } else {
      dock.dockMove(loadTab({ id: key }), target.parent, 'middle');
    }
    if (key === 'chat') requestAnimationFrame(() => document.querySelector('.chat-input')?.focus());
  }

  // Cross-panel navigation restores a maximized sibling first.
  useEffect(() => bus.on("open-tab", ({ id }) => id && openTab(id)), []);

  useEffect(() => bus.on('open-file', () => openTab('code')), []);
  useEffect(() => bus.on('chat-prefill', () => openTab('chat')), []);

  function dragModule(id, event) {
    const dock = dockRef.current;
    const full = dock.getLayout().maxbox?.children[0];
    if (full) dock.dockMove(full, null, 'maximize');
    const tab = dock.find(id) || loadTab({ id });
    event.setData({ tab, tabGroup: tab.group }, dock.getDockId());
    const source = event.component.element;
    event.startDrag(source, source.querySelector('.panel-label'));
  }

  function applyLayout(layout, reset = false) {
    setUndo(reset ? previousLayout.current : null);
    dockRef.current.loadLayout(layout);
    trackPanels(layout);
  }

  function resetLayout() {
    const open = Object.keys(TABS).filter(id => dockRef.current.find(id));
    applyLayout(defaultLayout(open), true);
  }

  function trackPanels(layout, id, direction) {
    if (direction === 'remove') bus.emit('tab-closed', id);
    const visible = [];
    function visit(node) {
      if (node.activeId) visible.push(node.activeId);
      node.children?.forEach(visit);
    }
    if (layout.maxbox?.children.length) visit(layout.maxbox);
    else {
      visit(layout.dockbox);
      if (isDragging() && ['before-tab', 'after-tab', 'middle', 'left', 'right', 'top', 'bottom'].includes(direction)) {
        setUndo(previousLayout.current);
      } else if (['middle', 'remove', 'move'].includes(direction)) setUndo(null);
      // A maximized layout contains a temporary placeholder, not the actual pane.
      previousLayout.current = layout;
      try { localStorage.setItem(layoutKey, JSON.stringify({ dockbox: layout.dockbox })); } catch { /* storage full */ }
    }
    setActive(visible);
  }

  return (
    <div className="studio">
      <Navigation tabs={TABS} open={openTab} drag={dragModule} project={proj} active={active} busy={busy}
        theme={theme} toggleTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        actions={{ reset: resetLayout, pick: pickProject, create: newProject, switch: openProject, scan: () => setSetupRoot(proj),
          reload: () => { if (confirm('Reload Devtonic now?')) reloadApp(); } }} />
      <main className="workbench">
      {needsSetup && <Setup onDone={() => { saveSettings({ setupDone: true }); setNeedsSetup(false); }} />}
      {showAgentBanner && <AgentBanner onOpenSetup={() => setNeedsSetup(true)} onDismiss={() => setBannerDismissed(true)} />}
      <RestartBanner />
      {setupRoot && (
        <Autosetup
          root={setupRoot}
          onDone={() => { const r = setupRoot; setSetupRoot(null); switchProject(r); }}
          onCancel={() => setSetupRoot(null)}
        />
      )}
      {ask && (
        <div className="modal-back" onClick={() => setAsk(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="modal-title">{ask.title}</div>
            <input
              autoFocus
              defaultValue={ask.value}
              onKeyDown={e => {
                if (e.key === "Enter") { ask.cb(e.target.value); setAsk(null); }
                if (e.key === "Escape") setAsk(null);
              }}
            />
            <div className="modal-hint">Enter to confirm · Esc to cancel</div>
          </div>
        </div>
      )}
      <div style={{ flex: 1, position: "relative" }}>
        <VisibleTabs.Provider value={active}>
          <DockLayout
            ref={dockRef}
            defaultLayout={initialLayout}
            groups={groups}
            loadTab={loadTab}
            onLayoutChange={trackPanels}
            style={{ position: "absolute", inset: 0 }}
          />
        </VisibleTabs.Provider>
        {undo && <div className="layout-toast" role="status">Layout changed
          <button title="Undo layout change" onClick={() => applyLayout(undo)}><Undo2 size={14} /> Undo</button>
        </div>}
      </div>
      </main>
    </div>
  );
}
