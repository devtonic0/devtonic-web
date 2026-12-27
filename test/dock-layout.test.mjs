import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultLayout, restoreLayout } from '../src/dock-layout.mjs';

const ids = ['chat','code','terminal','git','notes'];
const saved = layout => restoreLayout(JSON.stringify(layout), ids);

test('restore nested splits, tab order and active tabs, not component data', () => {
  const layout = defaultLayout();
  layout.dockbox.children[1] = { mode:'vertical', size:52, children:[
    {size:70, tabs:[{id:'terminal'}, {id:'code'}], activeId:'code'},
    {size:30, tabs:[{id:'notes', title:'untrusted'}], activeId:'notes'},
  ] };
  const restored = saved(layout).dockbox.children[1];
  assert.equal(restored.mode, 'vertical');
  assert.deepEqual(restored.children[0], layout.dockbox.children[1].children[0]);
  assert.deepEqual(restored.children[1].tabs, [{id:'notes'}]);
});

test('fall back to a fresh layout for corrupt or obsolete workspaces', () => {
  assert.deepEqual(restoreLayout('{',ids), defaultLayout());
  for (const tabs of [[], ['code'], ['chat','chat','code'], ['chat','code','deleted']]) {
    const bad = {dockbox:{mode:'horizontal', children:[{tabs:tabs.map(id => ({id}))}]}};
    assert.deepEqual(saved(bad), defaultLayout());
  }
  const broken = defaultLayout();
  broken.dockbox.children[0].size = -25;
  assert.deepEqual(saved(broken), defaultLayout());
});

test('reset preserves extra open modules once without mutating the original layout', () => {
  const layout = defaultLayout(['notes','code','notes','chat']);
  assert.deepEqual(layout.dockbox.children.map(p => p.tabs.map(t => t.id)),[['chat'],['code','terminal','git','notes']]);
  assert.equal(defaultLayout().dockbox.children[1].tabs.length, 3);
});
