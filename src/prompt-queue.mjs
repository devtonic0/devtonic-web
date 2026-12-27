// In-memory only. A prompt enters the transcript when it starts, not when
// accepted into the queue. A late transport close cannot settle a newer turn.
export function createPromptQueue(changed = () => {}) {
  let nextId = 0, active = null, stopping = false, replacement = null;
  const pending = [], paused = new Set();
  const has = key => pending.some(item => item.key === key);
  return {
    view(key) {
      const current = active?.key === key ? active : null;
      return { active:current, items:pending.filter(item => item.key === key),
        paused:paused.has(key), stopping:!!current && stopping };
    },
    add(key, text, interrupt = false) {
      text = text.trim();
      if (!text || (interrupt && (active?.key !== key || stopping))) return false;
      const item = { id:++nextId, key, text };
      if (interrupt) {
        stopping = true;
        replacement = item;
        pending.unshift(item);
      } else pending.push(item);
      changed();
      return interrupt ? 'interrupt' : 'queued';
    },
    take(key) {
      if (active || paused.has(key)) return null;
      const index = pending.findIndex(item => item.key === key);
      if (index < 0) return null;
      [active] = pending.splice(index, 1);
      active.startedAt = Date.now();
      changed();
      return active;
    },
    stop() {
      if (!active) return false;
      paused.add(active.key);
      const signal = !stopping;
      stopping = true;
      changed();
      return signal;
    },
    finish(item, outcome) {
      if (!active || active !== item) return;
      const { key } = item;
      if (!has(key)) paused.delete(key);
      else if (outcome !== 'success' && !(outcome === 'stopped' && replacement)) paused.add(key);
      active = replacement = null;
      stopping = false;
      changed();
    },
    remove(key, id) {
      const i = pending.findIndex(item => item.key === key && item.id === id);
      if (i < 0) return;
      const [removed] = pending.splice(i, 1);
      if (removed === replacement) {
        replacement = null;
        paused.add(key);
      }
      if (active?.key !== key && !has(key)) paused.delete(key);
      changed();
    },
    pause(key) {
      if (has(key)) { paused.add(key); changed(); }
    },
    resume(key) {
      if (!active && paused.delete(key)) changed();
    },
  };
}
