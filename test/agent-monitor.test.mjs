import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentMonitor } from '../src/agent-monitor.mjs';
import { createPromptQueue } from '../src/prompt-queue.mjs';

const scope = {root:'/project', session:'main'};

test('a late subscriber sees the current prompt and ordered queue, never drafts or patch previews', () => {
  const monitor = createAgentMonitor();
  const q = createPromptQueue();
  q.add('main', 'Update the form');
  const run = q.take('main');
  q.add('main', 'Run tests'); q.add('main', 'API_KEY=NEVER-RAW');
  const activity = { ...scope, entries:[
    {kind:'tool', text:'Edit form', preview:'NEVER-RAW'},
    {kind:'tool', text:'Run tests', live:true},
  ], plan:[{text:'Check validation', status:'in_progress'}] };
  const refresh = (extra = {}) => monitor.publishChat({ ...scope, activity, view:q.view('main'), draft:'NEVER-RAW', ...extra });
  refresh();
  const current = monitor.getSnapshot();
  assert.equal(current, monitor.getSnapshot());
  assert.equal(current.turn.text, 'Update the form');
  assert.equal(current.turn.status, 'Working');
  assert.equal(current.turn.actions.at(-1).text, 'Run tests');
  assert.equal(current.turn.plan.length, 1);
  assert.deepEqual(current.items.map(i => i.text), ['Run tests','API_KEY=[redacted]']);
  assert.doesNotMatch(JSON.stringify(current), /NEVER-RAW/);
  let changes = 0;
  const off = monitor.subscribe(() => changes++);
  refresh({ waiting:'Needs approval', activity:{ ...activity, session:'other' } });
  assert.equal(monitor.getSnapshot().turn.status, 'Needs approval');
  assert.deepEqual(monitor.getSnapshot().turn.actions, []);
  assert.deepEqual(monitor.getSnapshot().turn.plan, []);
  off();
  q.stop(); refresh();
  assert.equal(monitor.getSnapshot().turn.status, 'Stopping');
  q.finish(run, 'stopped'); refresh();
  assert.equal(monitor.getSnapshot().turn, null);
  assert.equal(monitor.getSnapshot().paused, true);
  assert.equal(changes, 1);
});

test('worker snapshots follow the selected project, not a particular chat or the last open tab', () => {
  const monitor = createAgentMonitor();
  const view = createPromptQueue().view('main');
  monitor.publishWorkers([{root:'/project', id:'BUILD', status:'Running', log:'NEVER-RAW'}]);
  assert.deepEqual(monitor.getSnapshot().workers, []);
  monitor.publishChat({...scope, view});
  assert.equal(monitor.getSnapshot().workers[0].id, 'BUILD');
  assert.doesNotMatch(JSON.stringify(monitor.getSnapshot()), /NEVER-RAW/);
  monitor.publishChat({...scope, root:'/other', view});
  assert.deepEqual(monitor.getSnapshot().workers, []);
  monitor.publishChat({...scope, session:'another', view});
  assert.equal(monitor.getSnapshot().workers.length, 1);
  monitor.publishWorkers([]);
  assert.deepEqual(monitor.getSnapshot().workers, []);
});
