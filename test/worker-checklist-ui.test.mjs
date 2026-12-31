import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { compileFunction } from 'node:vm';
import test from 'node:test';
import { transformSync } from 'esbuild';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import * as icons from 'lucide-react';
import * as secrets from '../src/secret-requests.mjs';
import { createAgentMonitor } from '../src/agent-monitor.mjs';

// Render the real cards in memory without a dock, worker process or profile.
function panel(name, imports, host = {}) {
  const src = readFileSync(new URL(`../src/panels/${name}.jsx`, import.meta.url), 'utf8');
  const { code } = transformSync(src, { loader:'jsx', format:'cjs' });
  const mod = {};
  compileFunction(code, ['module','require',...Object.keys(host)])(mod, key => imports[key], ...Object.values(host));
  return mod.exports;
}

test('Tasks keeps current-prompt content separate, marks terminal snapshots and never makes up steps', () => {
  const agentMonitor = createAgentMonitor();
  const imports = { react:{...React, useSyncExternalStore:(_, get) => get()}, 'lucide-react':icons,
    '../secret-requests.mjs':secrets, '../agent-monitor.mjs':{agentMonitor}, '../store.js':{}, './Workers.jsx':{} };
  imports['./WorkerChecklist.jsx'] = panel('WorkerChecklist', imports);
  const { CurrentTasks } = panel('Agents', imports);
  agentMonitor.publishChat({ root:'/project', session:'original', view:{items:[]} });
  const show = (status, tasks) => {
    agentMonitor.publishWorkers([], [{id:'BUILD', root:'/project', pid:7, start:123, status, tasks}]);
    return renderToStaticMarkup(React.createElement(CurrentTasks));
  };
  const basic = show('Starting', []);
  assert.match(basic, /Run status: <b>Starting/);
  assert.doesNotMatch(basic, /<li\b|data-worker-checklist|progressbar/);
  const tasks = [{status:'in_progress',text:'Review <input>'},{status:'cancelled',text:'Skip deploy'}];
  const [prompt, workers] = show('Running', tasks).split('<section class="worker-task-section"');
  assert.match(prompt, /No active tasks in this chat/);
  assert.doesNotMatch(prompt, /BUILD|Review|Skip deploy/);
  assert.match(workers, /data-worker-checklist.*BUILD.*worker-live.*Review &lt;input&gt;.*In progress.*Cancelled/);
  const done = show('Finished', tasks);
  assert.match(done, /Last reported checklist.*0 of 2 complete/);
  assert.doesNotMatch(done, /worker-live/);
});

// Mount the two real panels on either side of the dock event. No real process,
// filesystem or clock: a worker directory can change between any two reads.
async function workspace(t) {
  const files = { 'worker.pid':'7', started:'123', state:'running', 'worker.out':'Original' };
  const nodes = {}, timers = new Map(), events = new Map(), signals = [];
  const host = { process:{ env:{HERMES_HOME:'/fixture'}, kill:() => true },
    setInterval(fn, ms) { timers.set(ms, fn); return ms; }, clearInterval:ms => timers.delete(ms) };
  const read = file => files[path.basename(file)] ?? '';
  const fs = { promises:{ readdir:async () => [{name:'BUILD', isDirectory:() => true}],
    readFile:async file => read(file), readTail:async file => read(file) } };
  const child_process = { execFile:(cmd, args) => signals.push([cmd, ...args]) };
  globalThis.window = { HTMLIFrameElement:class {}, require:key => ({fs,path,child_process})[key] };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(Object.assign(new EventTarget(), {nodeType:1, tagName:'DIV', ownerDocument:new EventTarget()}));
  t.after(() => {
    act(() => root.unmount());
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  function useNode(name, value) {
    React.useLayoutEffect(() => {
      if (!name) return;
      nodes[name] = value;
      return () => { if (nodes[name] === value) delete nodes[name]; };
    });
  }
  const Control = React.forwardRef((props, ref) => {
    useNode(props.className?.split(' ')[0] || (props.children?.[0] === 'View worker ' && 'view'), props);
    return React.Children.toArray(props.children).filter(React.isValidElement);
  });
  const agentMonitor = createAgentMonitor();
  const run = {id:'BUILD', root:'/project', pid:7, start:123, status:'Running', tasks:[{text:'Build',status:'pending'}]};
  agentMonitor.publishChat({root:run.root, session:'launch', view:{items:[]}});
  agentMonitor.publishWorkers([], [run]);
  const bus = { on(name, fn) { events.set(name, fn); return () => events.delete(name); },
    emit(name, data) { events.get(name)?.(data); } };
  const imports = { react:{...React, createElement:(type,...args) => React.createElement(typeof type === 'string' ? Control : type,...args)},
    'lucide-react':new Proxy({}, {get:() => () => null}), '../secret-requests.mjs':secrets,
    '../agent-monitor.mjs':{agentMonitor}, '../store.js':{bus},
    './Review.jsx':{LiveWorkerDiff:({worker}) => { useNode('live', worker); return null; },
      WorkerDiff:({worker}) => { useNode('report', worker.report); return null; }} };
  const Checklist = panel('WorkerChecklist', imports).default;
  imports['./WorkerChecklist.jsx'] = props => {
    useNode(!props.onOpen && 'detailChecklist', props.run.tasks);
    return React.createElement(Checklist, props);
  };
  const workers = imports['./Workers.jsx'] = panel('Workers', imports, host);
  const { CurrentTasks } = panel('Agents', imports);
  const render = open => root.render(React.createElement(React.Fragment, null,
    React.createElement(CurrentTasks), open && React.createElement(workers.default)));
  bus.on('open-tab', ({id}) => render(id === 'workers'));
  await act(async () => render(false));
  const unavailable = () => {
    for (const key of ['worker-detail-head','worker-tail','tb-btn','detailChecklist','live','report']) assert.equal(!!nodes[key], false, key);
    assert.doesNotMatch(nodes['worker-row']?.className ?? '', /\bsel\b/);
  };
  return { files, fs, nodes, signals, host, agentMonitor, run, unavailable, timers,
    click:key => act(async () => { await nodes[key].onClick(); }),
    tick:(ms = 2000) => act(async () => { timers.get(ms)(); }),
    legacy:() => act(async () => workers.openWorker(run.id)) };
}

test('View worker refuses reused IDs on mount and re-selection; manual and legacy links still work', async t => {
  const {files, nodes, click, legacy, unavailable} = await workspace(t);
  files['worker.pid'] = '8';
  files['worker.out'] = 'Replacement';
  await click('view');
  unavailable();
  await click('worker-row');
  assert.equal(nodes['worker-tail'].children, 'Replacement');
  files['worker.pid'] = '7';
  for (const start of ['124', '', '123suffix']) {
    files.started = start;
    await click('view');
    unavailable();
  }
  await legacy();
  assert.equal(nodes['worker-tail'].children, 'Replacement');
});

test('a linked detail never displays replacement output between scans', async t => {
  const {files, nodes, click, tick, unavailable} = await workspace(t);
  await click('view');
  assert.equal(nodes['worker-tail'].children, 'Original');
  assert.ok(nodes['tb-btn']);
  files.started = '124';
  files['worker.out'] = 'Replacement';
  await tick(1500);
  assert.notEqual(nodes['worker-tail']?.children, 'Replacement');
  await tick();
  unavailable();
});

test('refresh cannot switch a linked detail to a newly verified run with the same ID', async t => {
  const {files, nodes, click, tick, unavailable, agentMonitor, run} = await workspace(t);
  await click('view');
  assert.equal(nodes['worker-tail'].children, 'Original');
  files['worker.pid'] = '8';
  files['worker.out'] = 'Replacement';
  act(() => agentMonitor.publishWorkers([], [{...run, pid:8}]));
  await tick();
  unavailable();
  await click('view');
  assert.equal(nodes['worker-tail'].children, 'Replacement');
  files['report.json'] = JSON.stringify({fix_id:'BUILD', started_at:123, workdir:'/another', ok:true});
  await tick();
  unavailable();
});

test('View worker opens the new live run without the prior report, output or Stop target', async t => {
  const {files, nodes, click, tick, unavailable, agentMonitor, run, signals} = await workspace(t);
  await click('view');
  assert.equal(nodes['worker-tail'].children, 'Original');
  const oldStop = nodes['tb-btn'].onClick, oldView = nodes.view.onClick;
  files['report.json'] = JSON.stringify({fix_id:run.id, workdir:run.root, started_at:run.start,
    ok:true, duration_s:91, git:[{repo:'Old repository'}], todos:[{content:'Old task'}]});
  files['worker.pid'] = '8';
  files.started = '124';
  files['worker.out'] = 'New run output';
  act(() => agentMonitor.publishWorkers([], [{...run, pid:8, start:124}]));
  await tick();
  unavailable();
  await act(async () => { await oldView(); });
  unavailable();
  await click('view');
  assert.equal(nodes['worker-tail']?.children, 'New run output');
  assert.match(nodes['worker-row'].className, /\bsel\b/);
  assert.equal(nodes.live.pid, '8');
  assert.equal(nodes.live.started, 124);
  assert.ok(!nodes.live.report);
  assert.equal(nodes.report, undefined);
  await act(async () => { await oldStop(); });
  assert.deepEqual(signals, []);
  await click('tb-btn');
  assert.deepEqual(signals, [['kill', '-15', '8']]);
  files.state = 'done';
  await tick();
  unavailable();
  assert.equal(nodes.report, undefined);
  assert.equal(nodes['worker-meta'].children, 'done', 'do not attribute the previous duration to this run');
  files['report.json'] = JSON.stringify({fix_id:run.id, workdir:run.root, started_at:124, ok:true, duration_s:3});
  await tick();
  assert.equal(nodes.report.started_at, 124);
  assert.equal(nodes['worker-tail'].children, 'New run output');
  assert.equal(nodes['tb-btn'], undefined);
});

for (const first of ['tail', 'directory']) {
  test(`a linked run waits for its own final report when the ${first} poll sees completion first`, async t => {
    const {files, nodes, click, tick, timers, unavailable, run, signals} = await workspace(t);
    const final = {fix_id:run.id, workdir:run.root, started_at:run.start, ok:true, duration_s:3};
    files['report.json'] = JSON.stringify({...final, started_at:122, duration_s:91,
      git:[{repo:'Old repository'}], todos:[{content:'Old task'}]});
    await click('view');
    assert.equal(nodes['worker-tail'].children, 'Original');
    assert.equal(nodes.live.report, null);
    assert.deepEqual(nodes.detailChecklist, run.tasks);
    const stop = nodes['tb-btn'].onClick;
    // Both callbacks may already be queued when the detail unmounts.
    const tail = timers.get(1500), scan = timers.get(2000);
    files.state = 'done';
    for (const poll of first === 'tail' ? [tail, scan] : [scan, tail]) {
      await act(async () => { await poll(); });
      unavailable();
      assert.notEqual(nodes['worker-meta']?.children, '91s');
    }
    await tick();
    assert.equal(nodes['worker-meta'].children, 'done');
    assert.equal(nodes.report, undefined);
    await act(async () => { await stop(); });
    assert.deepEqual(signals, []);

    for (const patch of [{workdir:'/other'}, {fix_id:'OTHER'}, {started_at:124}, {workdir:undefined}, {ok:undefined}]) {
      files['report.json'] = JSON.stringify({...final, ...patch});
      await tick();
      unavailable();
      assert.equal(nodes['worker-meta'].children, 'done');
      assert.equal(nodes.report, undefined);
    }
    files['report.json'] = '{';
    await tick();
    unavailable();
    files['report.json'] = JSON.stringify(final);
    files['worker.out'] = 'Verified result';
    await tick();
    assert.match(nodes['worker-row'].className, /\bsel\b/);
    assert.equal(nodes['worker-meta'].children, '3s');
    assert.equal(nodes.report.started_at, run.start);
    assert.deepEqual(nodes.detailChecklist, run.tasks);
    assert.equal(nodes['worker-tail'].children, 'Verified result');
    assert.equal(nodes['tb-btn'], undefined);
  });
}

test('a partial report cannot keep a terminal worker live between scans', async t => {
  const {files, click, tick, unavailable} = await workspace(t);
  await click('view');
  files.state = 'done';
  files['report.json'] = '{';
  files['worker.out'] = 'Unverified';
  await tick(1500);
  unavailable();
  await tick();
  unavailable();
});

test('a cached live row cannot keep Stop active once the monitor is waiting for a report', async t => {
  const {agentMonitor, run, nodes, click, unavailable, signals} = await workspace(t);
  await click('view');
  const stop = nodes['tb-btn'].onClick;
  act(() => agentMonitor.publishWorkers([], [{...run, status:'Awaiting report'}]));
  await act(async () => { await stop(); });
  assert.deepEqual(signals, []);
  unavailable();
});

test('a conflicting report between scans blocks both the linked tail and Stop', async t => {
  const {files, nodes, click, tick, unavailable, run, signals} = await workspace(t);
  const prior = {fix_id:run.id, workdir:run.root, started_at:122, ok:true};
  files['report.json'] = JSON.stringify(prior);
  await click('view');
  assert.equal(nodes['worker-tail'].children, 'Original');
  files['report.json'] = JSON.stringify({...prior, started_at:124});
  files['worker.out'] = 'Replacement';
  await tick(1500);
  unavailable();
  files['report.json'] = JSON.stringify(prior);
  files['worker.out'] = 'Original';
  await click('view');
  files['report.json'] = JSON.stringify({...prior, workdir:'/other'});
  await click('tb-btn');
  assert.deepEqual(signals, []);
  unavailable();
});

test('Stop rechecks the linked run at click time, not just the last scan', async t => {
  const {files, click, signals} = await workspace(t);
  await click('view');
  files.started = '124';
  await click('tb-btn');
  assert.deepEqual(signals, []);
  files.started = '123';
  await click('view');
  await click('tb-btn');
  assert.deepEqual(signals, [['kill', '-15', '7']]);
});

test('a bound card does not pass raw report tasks to review or follow the run to another project', async t => {
  const {files, click, nodes, agentMonitor, unavailable} = await workspace(t);
  files.state = 'done';
  files['report.json'] = JSON.stringify({fix_id:'BUILD', workdir:'/project', started_at:123, ok:true,
    todos:[{content:'Withheld', data:{_thinking:true}}]});
  await click('view');
  assert.equal(nodes.report.started_at, 123);
  assert.equal('todos' in nodes.report, false);
  act(() => agentMonitor.publishChat({root:'/other', session:'other', view:{items:[]}}));
  unavailable();
});

test('Stop verifies identity after a slow running-state read', async t => {
  const {files, fs, nodes, click, signals} = await workspace(t);
  await click('view');
  const read = fs.promises.readFile;
  let release;
  const state = new Promise(resolve => { release = resolve; });
  fs.promises.readFile = file => path.basename(file) === 'state' ? state : read(file);
  await act(async () => {
    const stopping = nodes['tb-btn'].onClick();
    files.started = '124';
    release('running');
    await stopping;
  });
  assert.deepEqual(signals, []);
});

test('a fresh selection cannot use cached rows or an older bridge scan that resolves last', async t => {
  const {files, host, click, tick, unavailable} = await workspace(t);
  await click('view');
  let releaseOld, releaseCurrent;
  const old = new Promise(resolve => { releaseOld = resolve; });
  const current = new Promise(resolve => { releaseCurrent = resolve; });
  try {
    host.process.kill = () => old;
    await tick();
    files['worker.pid'] = '8';
    host.process.kill = () => current;
    await click('view');
    unavailable();
    await act(async () => releaseCurrent());
    unavailable();
    await act(async () => releaseOld());
    unavailable();
  } finally { await act(async () => { releaseOld(); releaseCurrent(); }); }
});
