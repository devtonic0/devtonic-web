import { redactSecretText } from './secret-requests.mjs';
import { publicEvent } from './turn-activity.mjs';

export const maxTaskBytes = 128 * 1024;
const privateMarkup = /<\/?(?:_?think(?:ing)?|analysis|reasoning|private|hidden)\b|<\|channel\|>/i;
// Worker publications can mark the envelope, a row or a nested data payload.
function visible(value) {
  if (!value) return false;
  for (let part = value; part != null; part = part.data) {
    if (typeof part !== 'object' || Array.isArray(part) || !publicEvent(part) || part.public === false ||
        part._thinking || (part.visibility != null && part.visibility !== 'public')) return false;
  }
  return true;
}
const belongs = (value, id, run) => value?.fix_id === id && value.workdir === run.target.root &&
  Number.isSafeInteger(run.start) && run.start > 0 && run.start < 1e11 && value.started_at === run.start;

// A publication is a complete, public snapshot, never a patch to a chat plan.
// Reject it atomically: partial rows would make the completion count misleading.
export function workerTasks(value, id, run) {
  if (!belongs(value, id, run) || !visible(value) || !Array.isArray(value.todos) || value.todos.length > 256) return null;
  const ids = new Set(), rows = [];
  for (const item of value.todos) {
    if (!visible(item) || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 128 || ids.has(item.id) ||
        !['pending','in_progress','completed','cancelled'].includes(item.status) ||
        typeof item.content !== 'string' || item.content.length > 4096 || privateMarkup.test(item.content.normalize('NFKC'))) return null;
    const text = redactSecretText(item.content).replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!text) return null;
    ids.add(item.id);
    rows.push({ text, status:item.status });
  }
  return rows;
}

// Keep public rows off pendingWorkers, report markers and chat deliveries. The
// receipt object (not its reusable directory name) owns the last good snapshot.
export function createWorkerChecklists() {
  const tasks = new WeakMap(), recent = new Map();
  const empty = [];
  function view(id, run, status) {
    return { id, root:run.target.root, pid:run.pid, start:run.start, status, tasks:tasks.get(run) ?? empty };
  }
  return {
    forget(id) { recent.delete(id); },
    update(id, run, rows, report) {
      const prior = tasks.get(run);
      if (rows && (rows.length !== prior?.length || rows.some((row, i) =>
          row.status !== prior[i].status || row.text !== prior[i].text))) tasks.set(run, rows);
      // The inbox already matched the report to this receipt. Older reports
      // can supply an outcome without a workdir, but never supply task rows.
      if (!report) return;
      recent.set(id, view(id, run, report.ok ? 'Finished' : 'Failed'));
      if (recent.size > 24) recent.delete(recent.keys().next().value);
    },
    snapshot(pending, status) {
      const active = [];
      for (const [id, run] of Object.entries(pending)) {
        if (status.has(run)) active.push(view(id, run, run.warned ? 'Report overdue' : status.get(run)));
      }
      return active.concat([...recent.values()].reverse());
    },
  };
}
