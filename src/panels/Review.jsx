import React, { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronRight, FileDiff, Files, MessageSquareText, RefreshCw, X } from 'lucide-react';
import { bus, loadSettings, projectRoot } from '../store.js';
import { reviewRequest } from '../review-request.js';
import { summary } from '../reviews.js';
import './review.css';

// Keep the first request for a lazily mounted dock panel. Only tab IDs go
// into the saved layout; a project switch invalidates the selection.
let selection;
bus.on('project', () => { selection = undefined; bus.emit('review-selected'); });
function show(diff, title, file) {
  selection = { root:projectRoot, diff, title, file };
  bus.emit('open-tab', { id:'review' });
  bus.emit('review-selected', selection);
}

function Counts({ file }) {
  return <span className="line-counts"><b>+{file.added}</b> <b>−{file.removed}</b></span>;
}

function Patch({ patch, small = false }) {
  const [limit,setLimit] = useState(240);
  const lines = patch.replace(/\n$/, '').split('\n');
  const visible = lines.slice(0, small ? 12 : limit);
  let old = 0, next = 0;
  return <pre className={small ? 'live-patch' : 'review-patch'}>{visible.map((line, i) => {
    const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (range) { old = Number(range[1]); next = Number(range[2]); }
    const add = line.startsWith('+'), del = line.startsWith('-');
    const meta = range || line.startsWith('\\');
    return <span key={i} className={`patch-line ${add ? 'added' : del ? 'removed' : meta ? 'range' : ''}`}>
      {!small && <><i aria-hidden>{meta || add ? '' : old++}</i><i aria-hidden>{meta || del ? '' : next++}</i></>}
      <code>{line}{'\n'}</code>
    </span>;
  })}{visible.length < lines.length && (small
    ? <span className="patch-line range">… {lines.length-visible.length} more lines</span>
    : <button className="patch-more" onClick={() => setLimit(limit + 500)}>
        Show {Math.min(500,lines.length-limit)} more lines
      </button>)}
  </pre>;
}

// Keep the file list complete, but don't create DOM nodes for every line of
// every file when a large review first opens.
function FilePatch({ file, expanded }) {
  const [open,setOpen] = useState(expanded);
  return <details open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><ChevronRight size={14}/><span>{file.path}</span><Counts file={file}/></summary>
    {open && (file.patch ? <Patch patch={file.patch} /> : <div className="review-note">{file.note}</div>)}
  </details>;
}

function FileButton({ file, select, active }) {
  return <button className="review-file" title={file.path} onClick={() => select(file.path)} aria-pressed={active}>
    <span dir="auto">{file.path}</span><Counts file={file} />
  </button>;
}

export function DiffBlock({ diff, title = 'Chat turn' }) {
  const [open,setOpen] = useState(false);
  const [snapshot,setSnapshot] = useState(null);
  const [loading,setLoading] = useState(false);
  useEffect(() => {
    if (!open || !diff?.id || diff.files) return;
    let ignore = false;
    setLoading(true);
    reviewRequest({op:'read',root:projectRoot,id:diff.id}).then(value => {
      if (ignore) return;
      // Don't retain megabytes of patch text just to show a file picker.
      setSnapshot({ id:diff.id, files:value?.files.map(({path,added,removed}) => ({path,added,removed})) });
      setLoading(false);
    });
    return () => { ignore = true; };
  }, [open, diff?.id, diff?.files]);
  if (!diff) return null;
  const files = diff.files ?? (snapshot?.id === diff.id ? snapshot?.files : null);
  return <div className="diff-card">
    <div className="diff-bar">
      <button className="diff-toggle" aria-expanded={open} aria-label={open ? 'Collapse file summary' : 'Expand file summary'} onClick={() => setOpen(!open)}>
        <ChevronRight size={15} /><span>{diff.id || files ? diff.stat : 'Git diff'}</span>
      </button>
      {(diff.id || files) && <button className="open-review" onClick={() => show(diff,title)} title="Open Git diff in a tab">
        <FileDiff size={14} /> Git diff <ArrowUpRight size={13} />
      </button>}
    </div>
    {open && <div className="diff-list">
      {files ? files.map(f => <FileButton key={f.path} file={f} select={path => show(diff,title,path)} />)
        : <span className="review-note">{loading ? 'Loading…' : diff.id ? 'This saved patch is no longer available.' : diff.stat}</span>}
      {!loading && !files && <button className="review-file" onClick={showWorking}>
        <FileDiff size={14} /> View current working tree
      </button>}
    </div>}
  </div>;
}

const unavailable = { stat:'No saved patch for this run in the selected project.' };
export function WorkerSummary({ message }) {
  // A report from a worker started outside this chat has no recorded baseline.
  if (!['finished','failed'].includes(message.status)) return null;
  // A reload can happen between saving the report and attaching its stats.
  const review = message.diff ?? (message.id ? {id:message.id, stat:'Worker changes'} : unavailable);
  return <DiffBlock diff={review} title={`Worker · ${message.workerId}`} />;
}

export function WorkerDiff({ worker }) {
  const [diff,setDiff] = useState(null);
  const { id, report } = worker;
  const start = report?.started_at;
  useEffect(() => {
    function sync() {
      if (!Number.isFinite(start)) { setDiff(null); return; }
      const history = loadSettings().chatHistory || {};
      for (const [key,messages] of Object.entries(history)) {
        if (!key.startsWith(`${projectRoot}::`) || !Array.isArray(messages)) continue;
        const found = messages.find(m => m.workerId === id && m.workerStartedAt === start && (m.diff || m.id));
        if (found) { setDiff(found.diff ?? {id:found.id, stat:'Worker changes'}); return; }
      }
      setDiff(null);
    }
    sync();
    const off = bus.on('chat-diff', sync), leave = bus.on('project',sync);
    return () => { off(); leave(); };
  },[id,start]);
  return <DiffBlock diff={diff ?? unavailable} title={`Worker · ${id}`} />;
}

function elapsed(ms) {
  const s = Math.floor(ms/1000);
  return s >= 60 ? `${Math.floor(s/60)}m ${s%60}s` : `${s}s`;
}

export function Activity({ act, diff }) {
  const [open,setOpen] = useState(act.live);
  const [,tick] = useState(0);
  const list = useRef(null), follow = useRef(true);
  useEffect(() => {
    if (!act.live) return;
    const timer = setInterval(() => tick(n => n+1),1000);
    return () => clearInterval(timer);
  },[act.live]);
  useEffect(() => {
    const el = list.current;
    if (el && act.live && follow.current) el.scrollTop = el.scrollHeight;
  }, [act.entries,diff,open,act.live]);
  const steps = act.entries.filter(e => e.kind !== 'commentary').length;
  const last = act.entries.at(-1);
  const recent = diff?.files.find(f => f.path === diff.lastFile) ?? diff?.files.at(-1);
  const time = act.live ? Date.now()-act.startedAt : act.duration;
  const preview = !recent ? act.entries.findLast(step => step.preview)?.preview : recent.patch;
  return <div className="activity-box turn-feed">
    <button className="activity-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={14} />{act.live && <span className="dot busy" />}
      {act.live ? 'Working' : 'Activity'} · {steps} {steps === 1 ? 'step' : 'steps'}{time != null && ` · ${elapsed(time)}`}
      {!open && act.live && <span className="feed-tail">{last?.text}</span>}
    </button>
    {open && <div className="activity-body" ref={list} onScroll={({currentTarget:el}) => {
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
    }}>
      {!act.entries.length && !recent && <div className="feed-step">Waiting for Hermes…</div>}
      {act.entries.map((step,i) => <div key={i} className={`feed-step ${step.kind}`}>
        {step.kind === 'commentary' ? <MessageSquareText /> : step.live ? <span className="dot busy" />
          : step.kind === 'error' || step.kind === 'interrupted' ? <X aria-label={step.kind} /> : <Check />}
        <span>{step.text}{step.kind === 'interrupted' && ' · interrupted'}</span>
        {step.ms != null && <time>{(step.ms/1000).toFixed(1)}s</time>}
      </div>)}
      {act.live && <LivePatch diff={diff} recent={recent} preview={preview} />}
    </div>}
  </div>;
}

function LivePatch({ diff, recent, preview, title = 'Live snapshot' }) {
  if (!preview && !recent) return null;
  return <div className="live-review">
    {recent && <button className="live-file" onClick={() => show(diff,title,recent.path)} title="Open Git diff in a tab">
      <FileDiff size={14}/><span>{recent.path}</span><Counts file={recent} />
      {diff.files.length > 1 && <small>+{diff.files.length-1} files</small>}<ArrowUpRight size={14} />
    </button>}
    {preview ? <Patch patch={preview} small /> : <span className="review-note">{recent.note}</span>}
  </div>;
}

// The Workers list is global. Only preview the currently selected project's
// pending run, not the latest job with the same display name.
export function LiveWorkerDiff({ worker: { id, pid, started } }) {
  const [root,setRoot] = useState(projectRoot);
  const [diff,setDiff] = useState(null);
  useEffect(() => bus.on('project', next => { setDiff(null); setRoot(next); }), []);
  useEffect(() => {
    let cancelled = false, timer;
    async function refresh() {
      const run = loadSettings().pendingWorkers?.[id];
      if (!run?.reviewId || run.target.root !== root || run.pid !== Number(pid) || !started || run.start !== started) {
        setDiff(null);
      } else {
        const snapshot = await reviewRequest({ op:'preview', root, id:run.reviewId });
        if (!cancelled && loadSettings().pendingWorkers?.[id]?.reviewId === run.reviewId) setDiff(snapshot);
      }
      if (!cancelled) timer = setTimeout(refresh, 3000);
    }
    refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [id,pid,started,root]);
  const recent = diff?.files.at(-1);
  return <LivePatch recent={recent} diff={diff} preview={recent?.patch} title={`Live worker · ${id}`} />;
}

function ReviewContent({ request }) {
  const [data,setData] = useState(request?.diff?.files ? request.diff : undefined);
  const [selected,setSelected] = useState(request?.file);
  const [filter,setFilter] = useState('');
  useEffect(() => {
    if (request?.diff?.files) return;
    let active = true;
    const payload = request ? { op:'read', id:request.diff.id, root:request.root } : { op:'working',root:projectRoot };
    reviewRequest(payload).then(result => { if (active) setData(result); });
    return () => { active = false; };
  }, [request]);
  const files = data?.files ?? [];
  const filtered = files.filter(f => f.path.toLowerCase().includes(filter.toLowerCase()));
  const shown = selected ? files.filter(f => f.path === selected) : filtered;
  const error = data === undefined ? 'Loading changes…' : !data ? 'This snapshot is unavailable. No current changes have been substituted.'
    : !data.available ? 'No Git repository in this project.' : 'No file changes.';
  return <div className="panel-body git-review">
    <header><div><strong>{request?.title || 'Working tree'}</strong>{files.length > 0 && <span>{summary(files)}</span>}</div>
      <button title="View current working tree" onClick={() => showWorking()}><RefreshCw size={14} />{request ? 'Working tree' : 'Refresh'}</button>
    </header>
    {!files.length ? <div className="review-note" role="status">{error}</div> : <div className="review-columns">
      <aside aria-label="Changed files">
        <input aria-label="Filter changed files" placeholder="Filter files…" value={filter} onChange={e => {setFilter(e.target.value); setSelected(null);}} />
        <button className="review-all" aria-pressed={!selected} onClick={() => setSelected(null)}><Files size={14} /> All files ({filtered.length})</button>
        {filtered.map(f => <FileButton key={f.path} file={f} active={selected === f.path} select={setSelected} />)}
      </aside>
      <div key={selected ? `file:${selected}` : 'all'} className="review-content" tabIndex={0}>
        {!shown.length && <p className="review-note">No matching files.</p>}
        {shown.map((f,i) => <FilePatch key={f.path} file={f} expanded={i < 8} />)}
      </div>
    </div>}
  </div>;
}

function showWorking() {
  selection = undefined;
  bus.emit('open-tab', { id:'review' });
  bus.emit('review-selected');
}

export default function Review() {
  const [view,setView] = useState({ request:selection, version:0 });
  useEffect(() => bus.on('review-selected', request => setView(v => ({request,version:v.version+1}))),[]);
  return <ReviewContent key={view.version} request={view.request} />;
}
