import { scanWorkerReports } from './platform/worker-reports.js';
import { redactSecretText } from './secret-requests.mjs';

// A detached worker outlives its foreground turn. Worker names can be reused;
// bind a dispatch receipt to a verified PID, then to the runner's start time.
const validId = id => typeof id === 'string' && /^[\w-][\w.-]*$/.test(id) && !Object.hasOwn(Object.prototype, id);

export function createWorkerInbox({ directory, fsp, path, load, save, deliver, notify, alive, beginReview, onActivity, now = Date.now }) {
  const initial = load();
  const pending = initial.pendingWorkers ?? {};
  const seen = initial.workerReportsSeen ?? {};
  let firstInstall = !initial.workerReportsSeen;
  const missingSince = new Map();
  // Status is transient. Do not persist process state or revive a stale
  // 'running' badge on restart before checking the worker's identity.
  const status = new WeakMap();
  function publish() {
    if (!onActivity) return;
    const rows = [];
    for (const [id, run] of Object.entries(pending)) {
      if (!status.has(run) || run.warned) continue;
      rows.push({ id, root:run.target.root, startedAt:run.start ? run.start * 1000 : null, status:status.get(run) });
    }
    onActivity(rows);
  }
  const snapshot = () => ({ pendingWorkers: pending, workerReportsSeen: seen });
  async function read(id, file) {
    try { return (await fsp.readFile(path.join(directory, id, file), 'utf8')).trim(); }
    catch { return ''; }
  }
  async function identity(id, pid) {
    const [owner, started] = await Promise.all([read(id, 'worker.pid'), read(id, 'started')]);
    if (!Number.isSafeInteger(pid) || pid < 1 || Number(owner) !== pid) return null;
    return { pid, start: Number(started) || null };
  }
  async function started(target, { id, pid }) {
    if (!validId(id)) return;
    const run = await identity(id, pid);
    if (!run || (run.start && seen[id]?.start === run.start)) return;
    if (pending[id]?.pid === pid && (!pending[id].start || pending[id].start === run.start)) return;
    pending[id] = { target, ...run, reviewId:beginReview?.(target.root) };
    missingSince.delete(id);
    deliver(target, { who: 'worker', workerId: id, status: 'started',
      text: `Started ${id} in the background. Its result will appear in this chat.` }, snapshot());
    status.set(pending[id], 'Starting');
    publish();
  }

  async function checkMissing(id, run) {
    if (run.warned) return;
    const [owner, state] = await Promise.all([identity(id, run.pid), read(id, 'state')]);
    const matches = owner && (!run.start || run.start === owner.start);
    if (matches && state === 'running' && await alive(run.pid)) {
      status.set(run, run.start ? 'Running' : 'Starting');
      missingSince.delete(id);
      return;
    }
    // The runner sets done before writing the report. Don't discard the
    // binding after a warning: a late report must reach this same chat.
    if (matches) status.set(run, run.start ? 'Awaiting report' : 'Starting');
    else status.delete(run);
    if (!missingSince.has(id)) missingSince.set(id, now());
    if (now() - missingSince.get(id) < 15000) return;
    run.warned = true;
    deliver(run.target, { who: 'worker', workerId: id, status: 'missing',
      text: `${id} stopped without a report. Open Workers to check its output before retrying.` }, snapshot());
  }

  async function poll() {
    let changed = firstInstall;
    const stamps = {};
    for (const [id, value] of Object.entries(seen)) {
      if (validId(id) && !pending[id]) stamps[id] = Math.floor(value?.stamp ?? value);
    }
    const scan = await scanWorkerReports({ fsp, join: path.join, root: directory, seen: stamps });
    // Don't use the scanner's next mtime map directly: partial writes and
    // mismatched reports must be retried even when their mtime hasn't changed.
    for (const [id, run] of Object.entries(pending)) {
      if (!validId(id) || run.start) continue;
      // The dispatcher can return before the runner has written `started`.
      const owner = await identity(id, run.pid);
      if (owner?.start) { run.start = owner.start; changed = true; }
    }
    for (const { id, report } of scan.reports) {
      if (!validId(id) || report.fix_id !== id || typeof report.ok !== 'boolean' ||
          !Number.isFinite(report.started_at) || report.started_at <= 0) continue;
      const run = pending[id];
      if (run && (!run.start || report.started_at < run.start)) continue;
      const previous = seen[id];
      seen[id] = { stamp: scan.seen[id], start: report.started_at };
      changed = true;
      if (previous?.start === report.started_at) continue;
      const matched = run?.start === report.started_at;
      // Untracked jobs may only fall back to a known conversation for the
      // report's project, never whatever happens to be on screen.
      const root = report.workdir;
      const session = !firstInstall && typeof root === 'string' && load().chatActiveByProject?.[root];
      const target = matched ? run.target : typeof session === 'string' ? { root, session } : null;
      if (run) { delete pending[id]; missingSince.delete(id); }
      if (!target) continue;
      const status = report.ok ? 'finished' : 'failed';
      const summary = typeof report.summary === 'string' ? redactSecretText(report.summary) : '';
      const text = summary && !summary.startsWith('(no stdout;') ? summary : `${id} ${status} without a summary. See Workers for details.`;
      try {
        // Commit message and delivery marker in a single settings update.
        deliver(target, { who:'worker', workerId:id, status, text, workerStartedAt:report.started_at,
          id:matched ? run.reviewId : undefined }, snapshot());
      } catch (error) {
        if (previous) seen[id] = previous; else delete seen[id];
        if (run) pending[id] = run;
        throw error;
      }
      notify(id, status, text);
    }
    await Promise.all(Object.entries(pending).filter(([id]) => validId(id)).map(([id, run]) => checkMissing(id, run)));
    if (changed) save(snapshot());
    firstInstall = false;
    publish();
  }

  // Keep a slow bridge from interleaving a poll with a receipt or queuing
  // multiple interval ticks. An I/O error shouldn't permanently stall polling.
  let queue = Promise.resolve(), polling = null;
  function enqueue(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
  }
  return {
    started: (target, receipt) => enqueue(() => started(target, receipt)),
    poll: () => polling ??= enqueue(poll).finally(() => { polling = null; }),
  };
}
