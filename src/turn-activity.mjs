import { redactSecretText } from './secret-requests.mjs';
import { cleanPatch, reviewable } from './review-policy.mjs';

const labels = { patch:'Edit', write_file:'Write', read_file:'Read', search_files:'Search files',
  terminal:'Run command', execute_code:'Run code', web_search:'Search the web', web_extract:'Read webpage',
  delegate_task:'Delegate work', todo_list:'Update plan', browser_exec:'Use browser' };
const mayEdit = new Set(['patch','write_file','terminal','execute_code','delegate_task']);
function describe(name, input, root) {
  let text = Object.hasOwn(labels, name) ? labels[name] : name.replaceAll('_', ' ');
  if (name === 'terminal' && typeof input?.command === 'string') {
    const command = input.command.trim();
    if (/\bdispatch-fix\.sh\b/.test(command)) text = 'Start background worker';
    else if (/^(?:(?:npm|pnpm|yarn) (?:run )?test|node --test|pytest|cargo test|go test)\b/.test(command)) text = 'Run tests';
    else if (/^(?:npm|pnpm|yarn) (?:run )?build\b/.test(command)) text = 'Build project';
    else if (/^git (?:diff|status|log|show)\b/.test(command)) text = 'Inspect Git changes';
    return { text };
  }
  if (!['read_file','patch','write_file','search_files'].includes(name)) return { text };
  const paths = typeof input?.patch === 'string'
    ? Array.from(input.patch.matchAll(/^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm), m => m[1])
    : [input?.path];
  const prefix = root.replaceAll('\\','/').replace(/\/?$/, '/');
  const files = paths.map(p => {
    const file = typeof p === 'string' ? p.replaceAll('\\','/').replace(/^\.\//,'') : '';
    return file.startsWith(prefix) ? file.slice(prefix.length) : file;
  });
  if (!files.length || !files.every(reviewable)) return { text };
  const file = files[0];
  return { file, text:`${text} ${file}${files.length > 1 ? ` +${files.length - 1} more` : ''}` };
}

// Both transports can attach visibility metadata to the frame or its payload.
export function publicEvent(frame) {
  const visible = part => !part?.private && !part?.hidden &&
    (!part?.channel || ['commentary','final','public'].includes(part.channel));
  return !!frame && visible(frame) && visible(frame.data) && frame.event !== 'tool.progress';
}

const privateMarkup = /<\/?(?:think(?:ing)?|analysis|reasoning|private)\b|<\|channel\|>/i;

// The runtime list belongs to the whole session; this view owns one prompt.
// Only a confirmed write can introduce task IDs into this turn.
function planUpdate(value, previous) {
  if (!publicEvent(value) || !Array.isArray(value.todos) || value.todos.length > 256) return null;
  const rows = new Map();
  for (const item of value.todos) {
    if (!publicEvent(item) || typeof item.id !== 'string' || !item.id || rows.has(item.id)) return null;
    const prior = value.merge === true && previous?.get(item.id);
    const content = item.content ?? prior?.text;
    const status = item.status ?? prior?.status;
    if (!['pending','in_progress','completed','cancelled'].includes(status) ||
        typeof content !== 'string' || privateMarkup.test(content)) return null;
    const text = redactSecretText(content).replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!text) return null;
    rows.set(item.id, { text, status });
  }
  return { rows, merge:value.merge === true };
}

// Only public, complete commentary is a timeline entry. Unfinished answer fragments,
// hidden channels, commands, tool payloads, previews and stderr never enter history.
export function createActivity(root, publish, onEdit) {
  const entries = [], pending = new Map();
  let segment = '';
  let tasks = new Map(), plan = [], revision = -1, latest = null;
  const update = () => publish([...entries], plan);
  function confirmTasks(proposed, result, data) {
    if (!proposed) return; // read-only call, private input, or missing start
    const next = proposed.merge ? new Map([...tasks, ...proposed.rows]) : proposed.rows;
    // Hermes stream-json limits results to 5,000 Unicode characters. A paired
    // success can still confirm its validated input, never a partial JSON string.
    const capped = data.is_error === false && typeof data.output === 'string' &&
      data.output.endsWith('...') && Array.from(data.output).length === 5003;
    if (data.output == null || capped) { tasks = next; latest = null; }
    else {
      const snapshot = planUpdate(result);
      if (!snapshot) return;
      // Parallel writes can settle in reverse order. An older success confirms
      // its own IDs, but only the newest snapshot supplies their state/order.
      if (Number.isSafeInteger(result.revision) && result.revision < revision) {
        if (!latest) return;
        tasks = new Map([...latest].filter(([id]) => tasks.has(id) || proposed.rows.has(id)));
      } else {
        if (Number.isSafeInteger(result.revision)) revision = result.revision;
        latest = snapshot.rows;
        tasks = new Map([...latest].filter(([id]) => next.has(id)));
      }
    }
    plan = [...tasks.values()].filter(row => row.status !== 'cancelled');
  }
  function note(value) {
    if (typeof value !== 'string' || privateMarkup.test(value)) return;
    const text = redactSecretText(value).slice(0, 1600);
    if (!text || entries.at(-1)?.text === text) return;
    entries.push({ kind:'commentary', text });
    update();
  }
  function event(frame) {
    const type = frame?.event ?? frame?.type;
    const data = frame?.data ?? frame;
    if (!publicEvent(frame)) return;
    if (type === 'text') {
      const delta = data.text ?? data.delta;
      if (typeof delta === 'string' && segment.length < 8000) segment += delta.slice(0, 8000 - segment.length);
      return;
    }
    if (type === 'assistant.commentary') { segment = ''; note(data.text); return; }
    if (!['tool.started','tool.completed','tool.failed','tool_use','tool_result'].includes(type)) return;
    const name = data.tool_name ?? data.name;
    if (typeof name !== 'string' || !/^[a-zA-Z][\w.-]{0,63}$/.test(name)) return;
    const id = data.tool_call_id || name;
    if (type === 'tool.started' || type === 'tool_use') {
      // In CLI stream-json a tool boundary ends the preceding public text segment.
      note(segment); segment = '';
      const args = data.input ?? data.args ?? data.arguments;
      const info = describe(name, args, root);
      const proposed = name === 'todo_list' ? planUpdate(args, tasks) : null;
      pending.set(id, { index:entries.length, started:Date.now(), info, proposed });
      entries.push({ ...info, kind:'tool', live:true });
      update();
      return;
    }
    const task = pending.get(id);
    pending.delete(id);
    let result = data.output;
    if (typeof result === 'string') {
      try { result = JSON.parse(result); } catch { result = null; } // CLI may truncate tool results.
    }
    const failed = type === 'tool.failed' || data.is_error || data.error || result?.exit_code || result?.error || result?.success === false || result?.ok === false;
    if (!failed && name === 'todo_list') confirmTasks(task?.proposed, result, data);
    const info = task?.info ?? describe(name, null, root);
    const ms = Number.isFinite(data.duration_ms) ? data.duration_ms : task ? Date.now() - task.started : null;
    const step = { ...info, kind:failed ? 'error' : 'tool', ms };
    if (!failed && name === 'patch' && info.file && typeof result?.diff === 'string') {
      const hunk = result.diff.search(/^@@ /m);
      if (hunk >= 0) step.preview = cleanPatch(result.diff.slice(hunk)).split(/\n(?:--- |diff --git )/)[0].split('\n').slice(0,14).join('\n').slice(0,1600);
    }
    entries[task?.index ?? entries.length] = step;
    update();
    if (!failed && mayEdit.has(name)) onEdit(info.file);
  }
  function finish() {
    return entries.map(({ live, preview, ...step }) => live ? { ...step, kind:'interrupted' } : step);
  }
  return { event, finish };
}
