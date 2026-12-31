import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkerInbox } from '../src/worker-inbox.mjs';
import { createAgentMonitor } from '../src/agent-monitor.mjs';

const target = { root:'/project', session:'launch' };
const receipt = { id:'JOB', pid:47 };
const identity = { fix_id:'JOB', workdir:target.root, started_at:123 };
const todo = { id:'one', content:'Check the build', status:'in_progress' };
const taskFile = { ...identity, todos:[todo] };
const final = { ...identity, ok:true, summary:'Worker finished.' };

function fixture(t, fsp = fs.promises) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-checklist-'));
  t.after(() => fs.rmSync(directory, { recursive:true, force:true }));
  const dir = path.join(directory, receipt.id);
  fs.mkdirSync(dir);
  const write = (name, value) => fs.writeFileSync(path.join(dir,name),
    typeof value === 'string' ? value : JSON.stringify(value));
  write('worker.pid', receipt.pid);
  write('started', identity.started_at);
  write('state', 'running');
  const monitor = createAgentMonitor();
  const chat = (scope = target, plan = []) => monitor.publishChat({ ...scope,
    view:{ items:[], active:plan.length ? {id:'prompt',text:'Foreground'} : null },
    activity:{ ...scope, entries:[], plan } });
  chat();
  const messages = [], notifications = [], state = { workerReportsSeen:{}, chatActiveByProject:{'/project':'another'} };
  const save = value => Object.assign(state, structuredClone(value));
  let clock = 0;
  const boot = () => createWorkerInbox({ directory, path, fsp,
    load:() => structuredClone(state), save, now:() => clock, alive:() => true,
    beginReview:() => 'review', onActivity:monitor.publishWorkers,
    deliver:(to,message,patch) => { messages.push({to,message}); save(patch); },
    notify:(...args) => notifications.push(args) });
  return { dir, write, monitor, chat, boot, inbox:boot(), advance:() => { clock += 16000; },
    snapshot:monitor.getSnapshot, runs:() => monitor.getSnapshot().workerRuns ?? [],
    saved:() => JSON.stringify({ state, messages, notifications }), messages };
}

test('verified checklists follow the project, separate from Agents counts and the current chat plan', async t => {
  const { write, inbox, chat, snapshot, runs, monitor, saved } = fixture(t);
  const plan = [{text:'Only foreground', status:'pending'}];
  chat(target, plan);
  write('tasks.json', { ...identity, todos:[todo, {id:'two', content:'Test TOKEN=never-show', status:'pending'},
    {id:'three', content:'Skip preview', status:'cancelled'}, {id:'four',content:'x'.repeat(500),status:'completed'}] });
  await inbox.started(target, receipt);
  await inbox.poll();
  assert.equal(runs().length, 1, 'publish the verified worker separately');
  const [job] = runs();
  assert.equal(job.status, 'Running');
  assert.deepEqual(job.tasks.map(r => r.status), ['in_progress','pending','cancelled','completed']);
  assert.equal(job.tasks[0].text, todo.content);
  assert.match(job.tasks[1].text, /\[redacted\]/);
  assert.equal(job.tasks[3].text.length, 240);
  assert.deepEqual(snapshot().turn.plan, plan);
  assert.equal(snapshot().workers.length, 1);
  assert.doesNotMatch(JSON.stringify(snapshot().workers), /Check the build/);
  const selected = {id:'JOB',pid:'47',started:123};
  assert.deepEqual(monitor.workerDetail(selected).tasks, job.tasks);
  assert.equal(monitor.workerDetail({...selected,pid:'48'}), undefined);
  assert.equal(monitor.workerDetail({...selected,started:124}), undefined);
  assert.doesNotMatch(saved() + JSON.stringify(snapshot()), /never-show/);
  assert.doesNotMatch(saved(), /Check the build/);
  chat({ ...target, session:'another' });
  assert.deepEqual(runs()[0].tasks, job.tasks, 'the project owns the worker view, not the foreground chat');
  assert.equal(snapshot().turn, null);
  assert.equal(snapshot().workers.length, 1);
  chat({ ...target, root:'/elsewhere' });
  assert.deepEqual(runs(), []);
  assert.equal(monitor.workerDetail(selected), undefined);
  chat();
  assert.equal(snapshot().turn, null);
  assert.deepEqual(runs()[0].tasks, job.tasks);
  const before = snapshot();
  await inbox.poll();
  assert.equal(snapshot(), before, 'unchanged polls do not repaint');
  write('tasks.json', {...identity,todos:[{...todo,status:'completed'}]});
  await inbox.poll();
  assert.equal(runs()[0].tasks[0].status, 'completed');
  assert.equal(job.tasks[0].status, 'in_progress');
  monitor.publishChat(null);
  assert.deepEqual(runs(), []);
});

test('require a receipt, exact start in seconds and project, public complete snapshots, and the same owner', async t => {
  const { write, inbox, runs, dir } = fixture(t);
  write('tasks.json', taskFile);
  await inbox.started(target, {...receipt, pid:48});
  await inbox.poll();
  assert.deepEqual(runs(), []);
  fs.unlinkSync(path.join(dir,'started'));
  await inbox.started(target, receipt);
  await inbox.poll();
  assert.equal(runs().length, 1, 'show dispatch status without tasks');
  assert.equal(runs()[0].status, 'Starting');
  assert.deepEqual(runs()[0].tasks, []);
  write('started', 123);
  await inbox.poll();
  assert.equal(runs()[0].tasks[0].text, todo.content);
  const other = { ...todo, content:'Unverified' };
  for (const patch of [{ fix_id:'OTHER' }, { workdir:'/project/sub' }, { workdir:null }, { started_at:123000 },
    { started_at:'123' }, { private:true }, { data:{hidden:true} }, { channel:'analysis' },
    { todos:[other,other] }, { todos:Array.from({length:257},(_,i)=>({...other,id:String(i)})) },
    ...[{id:' '},{status:'done'},{content:' '},{content:42},{private:true},{hidden:true},{channel:'analysis'},
      {data:{private:true}},{content:'<think>Unverified</think>'},{content:'<|channel|>analysis Unverified'}]
      .map(change => ({ todos:[{...other,...change}] }))]) {
    write('tasks.json', { ...identity, todos:[other], ...patch });
    await inbox.poll();
    assert.equal(runs()[0].tasks[0].text, todo.content);
  }
  write('tasks.json','{"todos":');
  await inbox.poll();
  assert.equal(runs()[0].tasks[0].text, todo.content);
  write('tasks.json', {...identity,todos:[other], padding:'x'.repeat(150000)});
  await inbox.poll();
  assert.equal(runs()[0].tasks[0].text, todo.content);
  write('worker.pid', 48);
  write('tasks.json', {...identity,todos:[other]});
  await inbox.poll();
  assert.deepEqual(runs(), []);
  write('started', 999);
  await inbox.started(target, {...receipt,pid:48});
  await inbox.poll();
  assert.deepEqual(runs()[0].tasks, []);
});

test('privacy metadata on the snapshot or any row rejects the entire publication, including final rows', async t => {
  const { write, inbox, runs, saved, messages } = fixture(t);
  await inbox.started(target, receipt);
  write('tasks.json', { ...taskFile, data:{visibility:'public'}, todos:[{...todo, data:{public:true}}] });
  await inbox.poll();
  const prior = runs()[0].tasks;
  assert.equal(prior[0].text, todo.content);
  const other = { ...todo, id:'two', content:'Withheld checkpoint' };
  for (const data of [{visibility:'private'}, {public:false}, {_thinking:true}, {event:'tool.progress'},
    {data:{hidden:true}}, {data:{private:true}}, {data:{channel:'analysis'}}, {data:{visibility:'private'}}]) {
    for (const patch of [{ data, todos:[todo,other] }, { todos:[todo,{...other,data}] }]) {
      write('tasks.json', { ...identity, ...patch });
      await inbox.poll();
      assert.equal(runs()[0].tasks, prior, 'retain only the last public snapshot');
    }
  }
  write('report.json', { ...final, todos:[{...other,data:{public:false}}] });
  await inbox.poll();
  assert.equal(runs()[0].tasks, prior);
  assert.equal(messages.at(-1).message.status, 'finished');
  assert.doesNotMatch(saved() + JSON.stringify(runs()), /Withheld checkpoint/);
});

for (const recovery of ['restart', 'temporary identity loss']) {
  test(`a warned receipt recovers its checklist after ${recovery} without reviving a live agent`, async t => {
    const { write, inbox, boot, advance, snapshot, runs, messages } = fixture(t);
    await inbox.started(target, receipt);
    write('state', 'done rc=0');
    await inbox.poll();
    advance();
    await inbox.poll();
    assert.equal(runs()[0].status, 'Report overdue');
    if (recovery === 'temporary identity loss') {
      write('started', 124);
      await inbox.poll();
      assert.deepEqual(runs(), []);
      write('started', 123);
    }
    const restored = recovery === 'restart' ? boot() : inbox;
    write('tasks.json', taskFile);
    write('state', 'running');
    await restored.poll();
    assert.equal(runs()[0]?.status, 'Report overdue');
    assert.equal(runs()[0].tasks[0].text, todo.content);
    assert.deepEqual(snapshot().workers, []);
    write('worker.pid', 48);
    await restored.poll();
    assert.deepEqual(runs(), []);
    write('report.json', final);
    await restored.poll();
    await restored.poll();
    assert.deepEqual(snapshot().workers, []);
    assert.deepEqual(runs(), []);
    assert.deepEqual(messages.map(r => r.message.status), ['started','missing','finished']);
    assert.deepEqual(messages.at(-1).to, target);
  });
}

test('a late matching final snapshot replaces live rows without changing delivery, review or Agents counts', async t => {
  const { write, inbox, boot, advance, snapshot, runs, messages, saved } = fixture(t);
  await inbox.started(target, receipt);
  write('tasks.json', taskFile);
  const restored = boot();
  await restored.poll();
  assert.equal(runs().length, 1, 're-verify a pending receipt after restart');
  assert.equal(runs()[0].tasks[0].text, todo.content);
  write('state', 'done rc=1');
  write('report.json','{');
  await restored.poll();
  assert.equal(runs()[0].status, 'Awaiting report');
  advance();
  await restored.poll();
  assert.deepEqual(snapshot().workers, []);
  assert.equal(runs()[0].status, 'Report overdue');
  write('report.json', { ...final, ok:false, todos:[{...todo,content:'Final checkpoint',status:'cancelled'}] });
  await restored.poll();
  await restored.poll();
  assert.deepEqual(snapshot().workers, []);
  assert.equal(runs()[0].status, 'Failed');
  assert.deepEqual(runs()[0].tasks, [{text:'Final checkpoint',status:'cancelled'}]);
  assert.deepEqual(messages.map(r => r.message.status), ['started','missing','failed']);
  assert.deepEqual(messages.at(-1).to, target);
  assert.equal(messages.at(-1).message.id, 'review');
  assert.doesNotMatch(saved(), /Final checkpoint|Check the build/);
  await boot().poll();
  assert.deepEqual(runs(), [], 'completed checklists are window-local');
});

test('retain the last snapshot without inventing completed steps or reviving it for a reused id', async t => {
  const { write, inbox, runs, snapshot, dir } = fixture(t);
  await inbox.started(target, receipt);
  write('worker.out', JSON.stringify(taskFile));
  await inbox.poll();
  assert.equal(runs().length, 1, 'show run status for existing runners');
  assert.equal(runs()[0].status, 'Running');
  assert.deepEqual(runs()[0].tasks, []);
  write('tasks.json', taskFile);
  await inbox.poll();
  fs.unlinkSync(path.join(dir,'tasks.json'));
  write('report.json', final);
  await inbox.poll();
  assert.equal(runs()[0].status, 'Finished');
  assert.equal(runs()[0].tasks[0].status, 'in_progress');
  assert.equal(snapshot().workers.length, 0);
  write('started', 124);
  write('worker.pid', 49);
  await inbox.started(target, {...receipt,pid:49});
  assert.equal(runs().length, 1);
  assert.deepEqual(runs()[0].tasks, []);
  write('report.json', {...final,started_at:124,summary:JSON.stringify(taskFile)});
  await inbox.poll();
  assert.equal(runs()[0].status, 'Finished');
  assert.deepEqual(runs()[0].tasks, []);
});

test('only a verified live run can ignore a strictly older report for its own ID and project', async t => {
  const { inbox, write, monitor, runs } = fixture(t);
  const prior = { ...final, started_at:122, todos:[todo] };
  write('report.json', prior);
  await inbox.started(target, receipt);
  await inbox.poll();
  const [run] = runs();
  assert.equal(run.status, 'Running');
  assert.deepEqual(run.tasks, []);
  const row = { id:run.id, pid:String(run.pid), started:run.start, alive:true, report:prior };
  assert.equal(monitor.workerDetail(row, run), run);
  for (const patch of [{fix_id:'OTHER'}, {workdir:'/other'}, {workdir:undefined},
    {started_at:124}, {started_at:'122'}, {started_at:122.5}, {started_at:0}]) {
    assert.equal(monitor.workerDetail({...row, report:{...prior, ...patch}}, run), undefined);
  }
  for (const patch of [{alive:false}, {pid:'48'}, {started:124}]) {
    assert.equal(monitor.workerDetail({...row, ...patch}, run), undefined);
  }
  monitor.publishWorkers([], [{...run, status:'Finished'}]);
  assert.equal(monitor.workerDetail(row, run), undefined);
});

test('only an exact, verified final report may supply tasks even when it arrives before the first poll', async t => {
  const { write, inbox, runs } = fixture(t);
  await inbox.started(target, receipt);
  write('report.json', {...final, ...taskFile});
  await inbox.poll();
  assert.equal(runs().length, 1, 'retain a verified final report');
  assert.equal(runs()[0].tasks[0].text, todo.content);
  write('report.json', {...final,started_at:125,todos:[{...todo,content:'Untracked'}]});
  await inbox.poll();
  assert.doesNotMatch(JSON.stringify(runs()), /Untracked/);
});

test('a foreign report must not consume the receipt or leak its summary, review or tasks', async t => {
  const { write, inbox, messages, runs, saved } = fixture(t);
  await inbox.started(target, receipt);
  write('report.json', {...final, workdir:'/elsewhere', summary:'Unrelated summary', todos:[todo]});
  await inbox.poll();
  assert.deepEqual(messages.map(r => r.message.status), ['started']);
  assert.doesNotMatch(saved() + JSON.stringify(runs()), /Unrelated summary|Check the build/);
  write('report.json', {...final, todos:[{...todo,hidden:true}]});
  await inbox.poll();
  assert.equal(messages.at(-1).message.id, 'review');
  assert.equal(runs()[0].status, 'Finished');
  assert.deepEqual(runs()[0].tasks, []);
});

test('do not follow a linked task file or revive a prior start during delayed id reuse', async t => {
  const { dir, write, inbox, runs } = fixture(t);
  await inbox.started(target, receipt);
  write('outside.json', taskFile);
  fs.linkSync(path.join(dir,'outside.json'), path.join(dir,'tasks.json'));
  await inbox.poll();
  assert.deepEqual(runs()[0].tasks, []);
  fs.unlinkSync(path.join(dir,'outside.json'));
  await inbox.poll();
  assert.equal(runs()[0].tasks[0].text, todo.content);
  write('report.json', final);
  await inbox.poll();
  fs.unlinkSync(path.join(dir,'started'));
  write('worker.pid', 48);
  await inbox.started(target, {...receipt,pid:48});
  write('started', 123);
  await inbox.poll();
  assert.doesNotMatch(JSON.stringify(runs()), /Check the build/);
});

test('a legacy outcome can close a verified run, but missing workdir never authenticates new task text', async t => {
  const { inbox, write, runs } = fixture(t);
  await inbox.started(target, receipt);
  write('report.json', {...final, workdir:undefined, todos:[todo]});
  await inbox.poll();
  assert.equal(runs()[0]?.status, 'Finished');
  assert.deepEqual(runs()[0].tasks, []);
});

test('a directory reused during an async bridge read immediately retires the earlier live snapshot', async t => {
  let replace = false;
  const { inbox, write, runs } = fixture(t, { ...fs.promises, async readTail(file, limit) {
    const data = await fs.promises.readFile(file, 'utf8');
    if (replace) write('worker.pid', 48);
    return data.slice(-limit);
  } });
  await inbox.started(target, receipt);
  write('tasks.json', taskFile);
  await inbox.poll();
  assert.equal(runs()[0].tasks[0].text, todo.content);
  replace = true;
  await inbox.poll();
  assert.deepEqual(runs(), []);
});
