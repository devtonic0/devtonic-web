import { appendChatMessage, attachChatDiff } from './store.js';
import { createActivity } from './turn-activity.mjs';
import { reviewRequest } from './review-request.js';

export function summary(files) {
  const added = files.reduce((n,f) => n+f.added, 0);
  const removed = files.reduce((n,f) => n+f.removed, 0);
  return `${files.length} file${files.length === 1 ? '' : 's'} · +${added} −${removed}`;
}

const starting = new Map();
function begin(root, id, worker = false) {
  const task = reviewRequest({ op:'begin', root, id, worker });
  starting.set(id,task);
  task.finally(() => starting.delete(id));
  return task;
}

async function complete(target, id, worker = false) {
  await starting.get(id);
  const diff = await reviewRequest({ op:'finish', root:target.root, id, worker });
  if (diff?.files.length) {
    // Keep long conversations lightweight. Read patches on demand once saved.
    const stat = summary(diff.files);
    attachChatDiff(target, id, diff.id ? { id:diff.id, stat } : { ...diff, stat });
  } else if (worker) {
    attachChatDiff(target, id, { stat:diff?.available ? 'No file changes recorded' : 'No Git snapshot available' });
  }
}

export function beginWorkerReview(root) {
  const id = crypto.randomUUID();
  begin(root,id,true);
  return id;
}

export function deliverWorker(target, message, patch) {
  appendChatMessage(target, message, patch);
  if (message.id) void complete(target, message.id, true);
}

// One owner per turn. Tool completions trigger an early refresh; polling also
// covers shell edits. A late preview can never overwrite the next turn.
export function startTurn(target, setActivity, setDiff) {
  const { root } = target;
  const id = crypto.randomUUID(), startedAt = Date.now();
  const baseline = begin(root,id);
  let done = false, pending = false, refreshAgain = false, lastFile;
  const publish = (entries, plan = []) => setActivity({ entries, plan, live:true, startedAt, ...target });
  async function refresh(file) {
    if (file) lastFile = file;
    if (pending) { refreshAgain = true; return; }
    pending = true;
    if (await baseline && !done) {
      const diff = await reviewRequest({ op:'preview',root,id });
      if (!done) setDiff(diff?.files.length ? { ...diff, lastFile } : null);
    }
    pending = false;
    if (refreshAgain && !done) { refreshAgain = false; void refresh(); }
  }
  publish([]);
  const activity = createActivity(root,publish,refresh);
  const poll = setInterval(refresh,3000);
  return {
    // Don't hold up a conversation indefinitely on a slow repository.
    ready:Promise.race([baseline,new Promise(resolve => setTimeout(resolve,1500))]),
    event:activity.event,
    finish(text) {
      done = true;
      clearInterval(poll);
      setActivity(null);
      setDiff(null);
      appendChatMessage(target, { id, who:'hermes', text, activity:{ entries:activity.finish(),
        live:false, startedAt, duration:Date.now()-startedAt } });
      void complete(target,id);
    },
  };
}
