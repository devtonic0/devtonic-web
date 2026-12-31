import { redactSecretText } from './secret-requests.mjs';

const label = text => redactSecretText(text).replace(/\s+/g, ' ').trim().slice(0, 320);
const prompt = ({ id, text }) => ({ id, text:label(text) || 'Prompt' });

function chatView({ root, session, view, activity, waiting, replying }) {
  const { active, items, paused, stopping } = view;
  const live = activity?.root === root && activity.session === session ? activity : null;
  let turn = null;
  if (active) {
    const entries = live?.entries ?? [];
    // Keep parallel actions visible even when newer tools have already finished.
    const actions = entries.filter((step, i) => step.live || i >= entries.length - 3)
      .map(({ kind, text, live }) => ({ kind, text:label(text), live:!!live }));
    turn = {
      ...prompt(active), startedAt:active.startedAt,
      status:stopping ? 'Stopping' : waiting || (replying && !actions.some(a => a.live) ? 'Replying' : 'Working'),
      actions, plan:live?.plan ?? [], steps:entries.filter(e => e.kind !== 'commentary').length,
    };
  }
  return { root, turn, items:items.map(prompt), paused, waiting };
}

// A renderer-local projection, not another queue. A newly opened or re-docked
// panel sees the current turn immediately, even if it missed the dispatch.
export function createAgentMonitor() {
  const listeners = new Set();
  const empty = { turn:null, items:[], paused:false };
  let chat = empty, workers = [], runs = [];
  let snapshot = { ...empty, workers:[], workerRuns:[] };
  function update() {
    const inProject = w => w.root && w.root === chat.root;
    snapshot = { ...chat, workers:workers.filter(inProject), workerRuns:runs.filter(inProject) };
    for (const notify of listeners) notify();
  }
  return {
    getSnapshot:() => snapshot,
    // The Workers directory list is global; never join on a reusable ID alone.
    workerDetail({ id, pid, started, alive, report }, expected) {
      if (expected) {
        if (!Number.isSafeInteger(expected.pid) || expected.pid <= 0 || String(pid) !== String(expected.pid)) return;
        if (!Number.isSafeInteger(started) || started <= 0 || started >= 1e11 || started !== expected.start) return;
        if (report && (report.fix_id !== id || report.workdir !== expected.root)) return;
        // Terminal state can precede a complete report. Keep the link, not the previous result.
        if (!alive && typeof report?.ok !== 'boolean') return;
      }
      const run = snapshot.workerRuns.find(run => run.id === id && run.pid === Number(pid) &&
        run.start === (started || null) && (!expected || run.root === expected.root));
      if (expected && alive && !['Starting', 'Running'].includes(run?.status)) return;
      if (expected && report && report.started_at !== started) {
        // A reused directory can retain this project's previous report until the new run finishes.
        if (alive !== true || !Number.isSafeInteger(report.started_at) || report.started_at <= 0 || report.started_at >= started) return;
      }
      return run;
    },
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    publishChat(current) {
      chat = current ? chatView(current) : empty;
      update();
    },
    publishWorkers(rows, checklists = []) {
      const next = rows.map(({ root, id, startedAt, status }) => ({ root, id, startedAt, status }));
      if (checklists.length === runs.length && checklists.every((r, i) => r.root === runs[i].root &&
          r.id === runs[i].id && r.pid === runs[i].pid && r.start === runs[i].start &&
          r.status === runs[i].status && r.tasks === runs[i].tasks) &&
          next.length === workers.length && next.every((w, i) => w.root === workers[i].root &&
          w.id === workers[i].id && w.startedAt === workers[i].startedAt && w.status === workers[i].status)) return;
      workers = next;
      runs = checklists;
      update();
    },
  };
}

export const agentMonitor = createAgentMonitor();
