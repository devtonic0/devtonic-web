// rc-dock attaches parents to the objects it receives. Always give it a fresh
// tree; never keep component references in the saved workspace.
export function defaultLayout(open = []) {
  const right = new Set(['code', 'terminal', 'git', ...open]);
  right.delete('chat');
  return { dockbox: { mode: 'horizontal', children: [
    { size: 48, activeId: 'chat', tabs: [{ id: 'chat' }] },
    { size: 52, activeId: 'code', tabs: Array.from(right, id => ({ id })) },
  ] } };
}

export function restoreLayout(raw, ids) {
  const seen = new Set();
  function restore(node, depth = 0) {
    if (depth > ids.length || (depth && !(Number.isFinite(node.size) && node.size > 0))) throw Error('Invalid pane');
    const size = depth ? { size: node.size } : {};
    if (Array.isArray(node.children) && node.children.length && ['horizontal','vertical'].includes(node.mode)) {
      return { ...size, mode: node.mode, children: node.children.map(child => restore(child, depth + 1)) };
    }
    if (!depth || !Array.isArray(node.tabs) || !node.tabs.length) throw Error('Invalid tabs');
    const tabs = node.tabs.map(({ id }) => {
      if (seen.has(id) || !ids.includes(id)) throw Error('Duplicate or obsolete tab');
      seen.add(id);
      return { id };
    });
    const activeId = tabs.some(t => t.id === node.activeId) ? node.activeId : tabs[0].id;
    return { ...size, tabs, activeId };
  }
  try {
    const dockbox = restore(JSON.parse(raw).dockbox);
    if (seen.has('code') && seen.has('chat')) return { dockbox };
  } catch { /* Corrupt or obsolete layout: restore a usable workspace. */ }
  return defaultLayout();
}
