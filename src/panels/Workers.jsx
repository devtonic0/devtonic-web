import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { agentMonitor } from '../agent-monitor.mjs';
import WorkerChecklist from './WorkerChecklist.jsx';
import { bus } from "../store.js";
import { LiveWorkerDiff, WorkerDiff } from './Review.jsx';
import { redactSecretText } from '../secret-requests.mjs';

// Detached workers can outlive their chat. Never read shared agent logs here:
// an unrelated session can write to those while this job is running.
const fs = window.require("fs");
const path = window.require("path");
const os = window.require("os");
const { execFile } = window.require("child_process");

const ROOT = path.join(process.env.HERMES_HOME || path.join(os.homedir(), ".hermes"), "fix-workers");

// All reads go through fs.promises (fetch) so the 1.5–2 s polls never block
// the UI thread with synchronous XHR.
const fsp = fs.promises;

async function readText(p, tailBytes) {
  try {
    if (tailBytes) return fsp.readTail ? await fsp.readTail(p, tailBytes) : (await fsp.readFile(p, "utf8")).slice(-tailBytes);
    return await fsp.readFile(p, "utf8");
  } catch { return ""; }
}

// Never keep the report's raw todos in the directory list or review props.
async function readReport(p) {
  try {
    const { fix_id, started_at, workdir, ok, rc, duration_s, git } = JSON.parse(await fsp.readFile(p, 'utf8'));
    return { fix_id, started_at, workdir, ok, rc, duration_s, git };
  } catch { return null; }
}

// First open mounts the panel after the event; subsequent opens reuse it.
let requestedWorker = null;
export function openWorker(id, expected) {
  requestedWorker = { id, expected };
  bus.emit('open-tab', { id: 'workers' });
  bus.emit('select-worker', requestedWorker);
}

// A tail read and a Stop click can each race directory reuse between scans.
async function ownsRun(dir, {id, expected}, {alive, report}) {
  // A scan supplies its report. Between scans, check it again before the final PID/start read.
  if (report === undefined) report = await readReport(path.join(dir, 'report.json'));
  if (alive && (await readText(path.join(dir, 'state'))).trim() !== 'running') return false;
  const [pid, start] = await Promise.all([
    readText(path.join(dir, 'worker.pid')), readText(path.join(dir, 'started')),
  ]);
  return start.trim() === String(expected.start) &&
    !!agentMonitor.workerDetail({id, pid:pid.trim(), started:expected.start, alive, report}, expected);
}

// Enumerate worker state dirs and read their status without blocking.
async function scanWorkers() {
  let names = [];
  try {
    names = (await fsp.readdir(ROOT, { withFileTypes: true }))
      .filter(d => d.isDirectory() && d.name !== "specs")
      .map(d => d.name);
  } catch { return []; }
  const rows = await Promise.all(names.map(async id => {
    const dir = path.join(ROOT, id);
    const [stateTxt, pidTxt, startedTxt, report] = await Promise.all([
      readText(path.join(dir, "state")), readText(path.join(dir, "worker.pid")),
      readText(path.join(dir, "started")), readReport(path.join(dir, "report.json")),
    ]);
    const state = (stateTxt || "").trim();
    const pid = (pidTxt || "").trim();
    const started = /^[1-9]\d*$/.test(startedTxt.trim()) ? Number(startedTxt) : 0;
    // Alive check: state says running AND the pid is live.
    let alive = false;
    if (state === "running" && /^[1-9]\d*$/.test(pid)) {
      try { await process.kill(+pid, 0); alive = true; } catch { alive = false; }
    }
    return { id, dir, state, pid, started, report, alive };
  }));
  return rows.sort((a, b) => (b.started || 0) - (a.started || 0));
}

function fmtAgo(epoch) {
  if (!epoch) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - epoch);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// Only display this worker's own public output; stderr is diagnostic data.
function WorkerTail({ dir, live, request, recheck }) {
  const [text, setText] = useState("");
  const preRef = useRef(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const out = await readText(path.join(dir, "worker.out"), 24000);
      if (request.expected && !await ownsRun(dir, request, {alive:live})) {
        if (!cancelled) recheck();
        return;
      }
      if (!cancelled) setText(redactSecretText(out));
    };
    load();
    const iv = setInterval(load, live ? 1500 : 10000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [dir, live, request, recheck]);
  useEffect(() => {
    if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [text]);
  return (
    <pre className="worker-tail" ref={preRef}>
      {text.trim() || (live ? 'Running. The summary will appear here when ready.' : 'No output recorded.')}
    </pre>
  );
}

export default function Workers() {
  const [request, setRequest] = useState(requestedWorker);
  const [listing, setListing] = useState(null);
  const refresh = useRef(null);

  // Retire the cached row and any in-flight scan, but retry the same linked
  // identity. Clearing the request would expose the directory's old report.
  const recheck = useCallback(() => {
    setRequest(current => current === request ? {...request} : current);
  }, [request]);

  useEffect(() => bus.on('select-worker', setRequest), []);
  useEffect(() => {
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const rows = await scanWorkers();
        if (refresh.current !== load) return;
        const row = rows.find(w => w.id === request?.id);
        const selected = row && request.expected && !await ownsRun(row.dir, request, row) ? null : row;
        if (refresh.current === load) setListing({request, rows, selected});
      } finally { busy = false; }
    };
    refresh.current = load;
    load();
    const iv = setInterval(load, 2000);
    return () => { refresh.current = null; clearInterval(iv); };
  }, [request]);

  // Do not paint a cached selection while a new request is crossing the bridge.
  const loading = listing?.request !== request;
  const workers = loading ? [] : listing.rows;
  const row = loading ? null : listing.selected;
  const run = useSyncExternalStore(agentMonitor.subscribe, () => row && agentMonitor.workerDetail(row, request.expected));
  const selected = !request?.expected || run ? row : null;
  // Keep the verified row selected, but never render its predecessor's report.
  const open = request?.expected && selected?.report && selected.report.started_at !== selected.started
    ? {...selected, report:null} : selected;

  async function kill() {
    const {pid, dir} = open;
    if (!/^[1-9]\d*$/.test(pid)) return;
    const load = refresh.current;
    if (request.expected && (!await ownsRun(dir, request, {alive:true}) || !load || refresh.current !== load)) {
      recheck();
      return;
    }
    execFile("kill", ["-15", String(pid)], () => setTimeout(() => refresh.current?.(), 600));
  }

  return (
    <div className="panel-body">
      <div className="db-head">
        <span style={{ fontWeight: 600 }}>⚙ Background workers</span>
        <span style={{ marginLeft: "auto", opacity: 0.6, fontSize: 11 }}>
          {workers.filter(w => w.alive).length} running · {workers.length} total · auto-refresh 2s
        </span>
      </div>
      <div className="worker-layout">
        <div className="worker-list">
          {!loading && workers.length === 0 && (
            <div className="empty-hint">
              No workers yet. Dispatch one from chat:<br />
              <code>~/.hermes/scripts/dispatch-fix.sh FIX-6 &lt;workdir&gt; &lt;spec.md&gt;</code>
            </div>
          )}
          {workers.map(w => {
            const report = request?.expected && w.id === request.id ? open?.report : w.report;
            const badge = w.alive ? "run" : report ? (report.ok ? "ok" : "fail") : "?";
            return (
              <button
                key={w.id}
                className={`worker-row ${w === selected ? "sel" : ""} ${w.alive ? "alive" : ""}`}
                onClick={() => setRequest({id:w.id})}
              >
                <span className={`worker-badge ${badge}`}>
                  {w.alive ? <span className="dot busy" /> : <span className="dot" />}
                  {badge}
                </span>
                <span className="worker-id">{w.id}</span>
                <span className="worker-meta">
                  {w.alive ? `running ${fmtAgo(w.started)}` : report ? `${report.duration_s}s` : w.state}
                </span>
              </button>
            );
          })}
        </div>
        <div className="worker-detail">
          {!open && <div className="empty-hint">{loading ? 'Loading workers…' : request?.expected
            ? 'This worker run is unavailable.' : 'select a worker to see live output + report'}</div>}
          {open && (
            <React.Fragment key={`${open.id}:${open.pid}:${open.started}`}>
              <div className="worker-detail-head">
                <b>{open.id}</b>
                <span className={`worker-badge ${open.alive ? "run" : open.report?.ok ? "ok" : open.report ? "fail" : "?"}`}>
                  {open.alive ? "running" : open.report ? (open.report.ok ? "done ✓" : `exit ${open.report.rc}`) : open.state}
                </span>
                {open.alive && (
                  <>
                    <span className="worker-meta">pid {open.pid} · {fmtAgo(open.started)}</span>
                    <button className="tb-btn" style={{ marginLeft: "auto", color: "var(--red)" }}
                            onClick={kill}>stop</button>
                  </>
                )}
              </div>

              {run && <WorkerChecklist run={run} />}
              {open.alive && <LiveWorkerDiff key={`${open.id}:${open.started}`} worker={open} />}
              {!open.alive && open.report && (
                <div className="worker-report">
                  <WorkerDiff key={`${open.id}:${open.report.started_at}`} worker={open} />
                  <div className="worker-report-title">Git state at completion</div>
                  {(Array.isArray(open.report.git) ? open.report.git : []).map(g => (
                    <div key={g.repo} className={`worker-git ${g.dirty > 0 ? "dirty" : ""}`}>
                      <span className="worker-git-repo">{g.repo}</span>
                      <span className="worker-git-branch">{g.branch}</span>
                      <span className="worker-git-dirty">{g.dirty > 0 ? `${g.dirty} uncommitted` : "clean"}</span>
                      <span className="worker-git-head" title={g.head}>{g.head}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="worker-report-title">
                {open.alive ? "worker output" : "final output"}
              </div>
              <WorkerTail dir={open.dir} live={open.alive} request={request} recheck={recheck} />
            </React.Fragment>
          )}
        </div>
      </div>
    </div>
  );
}
