import React, { useEffect, useRef, useState } from 'react';
import { Activity, Blocks, Boxes, ChartNoAxesCombined, ChevronDown,
  CircleHelp, CirclePlus, Database, FileCode2, FileDiff, FolderOpen, FolderSync, GitBranch, Globe,
  KeyRound, Bot, CalendarClock, MessageSquare, Moon, Network, NotebookPen, PanelLeft,
  PanelsTopLeft, RefreshCw, Search, Server, Settings2, SlidersHorizontal, SquareTerminal,
  ListChecks, Sun, Users, Waypoints, Workflow, X } from 'lucide-react';
import { AgentIndicator } from './panels/Agents.jsx';
import { DragDropDiv } from 'rc-dock';
import logo from '../assets/logo-small.png';
import { loadSettings, saveSettings, recentProjects } from './store.js';

const icons = { chat: MessageSquare, code: FileCode2, git: GitBranch, review: FileDiff, terminal: SquareTerminal,
  tasks: Bot, plan: ListChecks, schedules: CalendarClock, progress: ChartNoAxesCombined, notes: NotebookPen, map: Boxes, browser: Globe,
  servers: Server, database: Database, procs: Activity, config: SlidersHorizontal, secrets: KeyRound,
  workers: Users, arch: Network, features: Blocks, flow: Workflow, workspace: PanelsTopLeft,
  usage: Waypoints,
  settings: Settings2, help: CircleHelp };
const groups = {
  Workspace: ['chat', 'tasks', 'workers', 'plan', 'code', 'terminal', 'git', 'servers', 'browser'],
  Project: ['progress', 'notes', 'map', 'database'],
  Hermes: ['config', 'usage'],
};

export function PanelLabel({ id, label }) {
  const Icon = icons[id];
  return <span className="panel-label"><Icon size={16} aria-hidden />{label}</span>;
}

function SidebarGroup({ name, compact, children }) {
  const key = `collapsedNav${name}`;
  const [collapsed, setCollapsed] = useState(() => {
    const saved = loadSettings()[key];
    return typeof saved === 'boolean' ? saved : name === 'Project';
  });
  if (name === 'Hermes') return <section><h2>{name}</h2>{children}</section>;
  const id = `sidebar-${name}`;
  function toggle() {
    saveSettings({ [key]: !collapsed });
    setCollapsed(!collapsed);
  }
  return <section>
    <h2 className="group-heading">
      <button type="button" aria-label={name} title={`${collapsed ? 'Expand' : 'Collapse'} ${name}`}
        aria-expanded={!collapsed} aria-controls={id} onClick={toggle}>
        {compact ? name[0] : name}<ChevronDown aria-hidden />
      </button>
    </h2>
    <div id={id} hidden={collapsed}>{children}</div>
  </section>;
}

export default function Navigation({ tabs, open, drag, project, actions, theme, toggleTheme, active, busy }) {
  const [compact, setCompact] = useState(() => loadSettings().compactNav ?? false);
  const [mode, setMode] = useState('');
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const dialog = useRef(null);
  function show(next) {
    setQuery(''); setIndex(0); setMode(next);
    dialog.current.showModal();
  }
  useEffect(() => {
    function shortcut(e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (dialog.current.open) dialog.current.close(); else show('panels');
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  useEffect(() => {
    dialog.current.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [index, query, mode]);
  const projects = mode === 'projects';
  const items = (projects ? [
    [FolderOpen, 'Open folder…', actions.pick], [CirclePlus, 'New project…', actions.create],
    [FolderSync, 'Rescan project', actions.scan],
    ...recentProjects().map(path => [FolderOpen, path.split('/').pop() || path, () => actions.switch(path), path]),
  ] : [
    ...Object.entries(tabs).map(([id, tab]) => [icons[id], tab.label, () => open(id)]),
    [PanelsTopLeft, 'Reset workspace layout', actions.reset],
    [RefreshCw, 'Reload Devtonic', actions.reload],
  ]).filter(([, label, , detail]) => `${label} ${detail || ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  function choose(i) {
    if (!items[i]) return;
    dialog.current.close();
    items[i][2]();
  }
  function link(id) {
    const label = tabs[id].label;
    return <DragDropDiv key={id} className="module-drag" onDragStartT={event => drag(id, event)}>
      <button title={`${label} — click to open or drag into a pane`} aria-label={label} data-panel={id}
        aria-pressed={active.includes(id)} onClick={() => open(id)}>
        <PanelLabel id={id} label={label} />{id === 'tasks' && <AgentIndicator />}
      </button>
    </DragDropDiv>;
  }
  return <aside className={'rail' + (compact ? ' compact' : '')}>
    <div className="identity"><img src={logo} alt="" /><strong>Devtonic</strong>
      <button title={compact ? 'Expand sidebar' : 'Collapse sidebar'} onClick={() => {
        saveSettings({ compactNav: !compact }); setCompact(!compact);
      }}><PanelLeft /></button>
    </div>
    <button className="project-switch" aria-label="Switch project" disabled={busy} title={busy ? 'Finish the current turn to switch projects' : project} onClick={() => show('projects')}>
      <FolderOpen /><span>{project.split('/').pop() || project}</span><ChevronDown />
    </button>
    <button className="find" aria-label="All panels" title="Find a panel (Ctrl+K)" onClick={() => show('panels')}><Search />All panels<kbd>Ctrl K</kbd></button>
    <nav aria-label="Workspace">{Object.entries(groups).map(([group, ids]) =>
      <SidebarGroup key={group} name={group} compact={compact}>{ids.map(link)}</SidebarGroup>
    )}</nav>
    <footer>{link('settings')}
      <div className="footer-row">{link('help')}<button title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`} onClick={toggleTheme}>{theme === 'dark' ? <Sun /> : <Moon />}</button></div>
    </footer>
    <dialog className="finder" ref={dialog} onClose={e => { if (!e.currentTarget.open) setMode(''); }} onClick={e => { if (e.target === e.currentTarget) dialog.current.close(); }} aria-label={projects ? 'Switch project' : 'All panels'}>
      {mode && <div>
        <header><Search /><input autoFocus value={query} placeholder={projects ? 'Find a project…' : 'Find a panel or action…'} onChange={e => { setQuery(e.target.value); setIndex(0); }} onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); choose(index); }
          if (items.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault(); setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
          }
        }} /><button title="Close" onClick={() => dialog.current.close()}><X /></button></header>
        <div className="matches" role="listbox">{items.map(([Icon, label, , detail], i) => <button key={detail || label} role="option" aria-selected={index === i} onClick={() => choose(i)}>
          <Icon />{label}<small title={detail}>{detail}</small>
        </button>)}{!items.length && <p>No matches. Try another name.</p>}</div>
        <div className="finder-hint">↑ ↓ Navigate　 Enter Open　 Esc Close</div>
      </div>}
    </dialog>
  </aside>;
}
