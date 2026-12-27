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
  let chat = empty, workers = [];
  let snapshot = { ...empty, workers:[] };
  function update() {
    snapshot = { ...chat, workers:workers.filter(w => w.root && w.root === chat.root) };
    for (const notify of listeners) notify();
  }
  return {
    getSnapshot:() => snapshot,
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    publishChat(current) {
      chat = current ? chatView(current) : empty;
      update();
    },
    publishWorkers(rows) {
      const next = rows.map(({ root, id, startedAt, status }) => ({ root, id, startedAt, status }));
      if (next.length === workers.length && next.every((w, i) => w.root === workers[i].root &&
          w.id === workers[i].id && w.startedAt === workers[i].startedAt && w.status === workers[i].status)) return;
      workers = next;
      update();
    },
  };
}

export const agentMonitor = createAgentMonitor();
