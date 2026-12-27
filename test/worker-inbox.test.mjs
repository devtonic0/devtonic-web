import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWorkerInbox } from '../src/worker-inbox.mjs';

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-test-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const dir = path.join(directory,'TEST');
  fs.mkdirSync(dir);
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), String(value));
  write('worker.pid', 123); write('started', 100); write('state', 'running');
  const report = (fields = {}) => write('report.json', JSON.stringify({fix_id:'TEST', workdir:'/one',
    started_at:100, rc:0, ok:true, summary:'Built the app.', git:[{repo:'not a chat message'}], ...fields}));
  const state = {chatActiveByProject:{'/one':'original'}}, delivered = [];
  const save = patch => Object.assign(state, structuredClone(patch));
  let time = 101000;
  const boot = (beginReview, onActivity, alive = () => false) => createWorkerInbox({beginReview, onActivity, directory, fsp: fs.promises, path, load:() => structuredClone(state), save,
    alive, now:() => time,
    deliver:(target, message, patch) => { delivered.push({target,message}); save(patch); }, notify:() => {} });
  return {boot, delivered, state, report, write, dir, advance: () => { time += 30000; }};
}
const origin = {root:'/one',session:'original'};
const receipt = {id:'TEST',pid:123};

test('launch and completion persist once in the initiating chat across project switches and restarts', async t => {
  const {boot, state, delivered, report} = setup(t);
  const inbox = boot();
  await inbox.poll();
  await inbox.started(origin, receipt);
  await inbox.started(origin, receipt);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].message.text,/TEST/);
  state.chatActiveByProject['/one'] = 'different';
  state.lastProject = '/two';
  report();
  await boot().poll(); await boot().poll();
  assert.deepEqual(delivered.map(d => d.target), [origin, origin]);
  assert.match(delivered[1].message.text,/Built the app/);
  assert.doesNotMatch(delivered[1].message.text,/not a chat message/);
  assert.equal(delivered[1].message.workerId,'TEST');
});

test('ignore historical reports on first install, retry partial writes, never assign a reused id to an old chat', async t => {
  const {boot, delivered, state, report, write} = setup(t);
  report({started_at:50});
  const inbox = boot(); await inbox.poll();
  assert.equal(delivered.length, 0);
  await inbox.started(origin, receipt);
  await inbox.poll();
  write('report.json', '{'); await inbox.poll();
  assert.equal(delivered.length, 1);
  state.chatActiveByProject['/one'] = 'new';
  report({started_at:200, ok:false, rc:1, summary:'Test failure.'});
  await inbox.poll(); await inbox.poll();
  const last = delivered.at(-1);
  assert.equal(last.target.session,'new');
  assert.match(last.message.text,/Test failure/);
  assert.equal(last.message.status,'failed');
});

test('a lost worker is not silently dropped, and a late valid report can still arrive', async t => {
  const {boot, delivered, report, advance} = setup(t);
  const inbox = boot(); await inbox.poll(); await inbox.started(origin, receipt);
  await inbox.poll(); advance(); await inbox.poll(); await inbox.poll();
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].message.text,/without a report/);
  report(); await inbox.poll();
  assert.equal(delivered.length, 3);
  assert.match(delivered[2].message.text,/Built the app/);
});

test('unrelated jobs, malformed receipts, and old transcripts do not leak into an active chat', async t => {
  const {boot, delivered, report} = setup(t);
  const inbox = boot(); await inbox.poll();
  await inbox.started(origin, {id:'../invalid',pid:123});
  await inbox.started(origin, {id:'TEST',pid:456});
  report({workdir:'/unrelated'}); await inbox.poll();
  assert.deepEqual(delivered, []);
});

test('rewriting a delivered report or replaying a receipt cannot repeat a result or create a missing-run warning', async t => {
  const {boot, delivered, report, dir, advance} = setup(t);
  const inbox = boot(); await inbox.poll(); await inbox.started(origin, receipt);
  report(); await inbox.poll();
  fs.utimesSync(path.join(dir, 'report.json'), 200, 200);
  const next = boot(); await next.poll(); await next.started(origin, receipt); await next.poll(); advance(); await next.poll();
  assert.deepEqual(delivered.map(d => d.message.status), ['started','finished']);
});

test('a dispatcher can return a verified pid just before the detached runner writes its start time', async t => {
  const {boot, delivered, state, report, write} = setup(t);
  const inbox = boot(); await inbox.poll();
  write('started',''); await inbox.started(origin, receipt);
  assert.equal(delivered[0]?.message.status, 'started');
  state.chatActiveByProject['/one'] = 'different';
  write('started',100); report(); await boot().poll();
  assert.deepEqual(delivered.map(d => d.target), [origin,origin]);
});

test('a failed worker without stdout never copies stderr diagnostics into chat', async t => {
  const {boot, delivered, report} = setup(t);
  const inbox = boot(); await inbox.poll(); await inbox.started(origin,receipt);
  report({ok:false,rc:2,summary:'(no stdout; rc=2)\nprivate diagnostic'}); await inbox.poll();
  assert.equal(delivered[1].message.status, 'failed');
  assert.doesNotMatch(delivered[1].message.text, /private diagnostic/);
});

test('a delayed timestamp must not deliver a stale report to the newly active session', async t => {
  const {boot, delivered, report, state, write} = setup(t);
  const inbox = boot(); await inbox.poll();
  write('started',''); await inbox.started(origin,receipt);
  state.chatActiveByProject['/one'] = 'different';
  report(); await inbox.poll();
  assert.equal(delivered.length,1);
  write('started',100);
  await Promise.all([inbox.poll(),inbox.poll()]);
  assert.deepEqual(delivered.map(d => d.target), [origin,origin]);
});

test('malformed and mismatched reports remain retryable even when the timestamp is unchanged', async t => {
  const {boot, delivered, report, dir, write} = setup(t);
  const inbox = boot(); await inbox.poll(); await inbox.started(origin,receipt);
  for (const invalid of ['{',JSON.stringify({fix_id:'OTHER', ok:true, started_at:100})]) {
    write('report.json', invalid); fs.utimesSync(path.join(dir,'report.json'), 222,222); await inbox.poll();
  }
  report(); fs.utimesSync(path.join(dir,'report.json'),222,222); await inbox.poll();
  assert.deepEqual(delivered.map(d => d.message.status),['started','finished']);
});

test('verified run owns one diff ID even across a restart, never loaned to a reused worker name', async t => {
  const {boot, report, delivered, state, dir} = setup(t);
  const begun = [];
  const inbox = boot(root => { begun.push(root); return 'review-A'; });
  await inbox.poll();
  await inbox.started(origin, { ...receipt, pid:234 });
  await inbox.started(origin, receipt);
  await inbox.started(origin, receipt);
  assert.deepEqual(begun,[origin.root]);
  assert.equal(state.pendingWorkers.TEST.reviewId, 'review-A');
  report({ok:false, summary:'Stopped.\nAPI_KEY=DO-NOT-SHOW'});
  await boot().poll();
  assert.equal(delivered.at(-1).message.id,'review-A');
  assert.equal(delivered.at(-1).message.workerStartedAt,100);
  assert.doesNotMatch(delivered.at(-1).message.text,/DO-NOT-SHOW/);
  report({started_at:200});
  fs.utimesSync(path.join(dir,'report.json'), 222,222);
  await boot().poll();
  assert.notEqual(delivered.at(-1).message.id,'review-A');
});

test('Agents follow the verified dispatch through restart, a missing report and completion', async t => {
  const { boot, write, report, advance } = setup(t);
  let rows;
  const open = () => boot(undefined, active => { rows = active; }, () => true);
  const inbox = open();
  await inbox.started(origin, receipt);
  assert.equal(rows[0].id, 'TEST');
  const restored = open();
  await restored.poll();
  assert.deepEqual(rows, [{ id:'TEST', root:'/one', startedAt:100000, status:'Running' }]);
  write('state', 'done rc=0');
  await restored.poll();
  assert.equal(rows[0].status, 'Awaiting report');
  advance();
  await restored.poll();
  assert.deepEqual(rows, []);
  report();
  await restored.poll();
  assert.deepEqual(rows, []);
});

test('Agents never link a reused worker ID to the previous chat', async t => {
  const { boot, write } = setup(t);
  let rows;
  const inbox = boot(undefined, active => { rows = active; }, () => true);
  await inbox.started(origin, receipt);
  write('started', 110); write('worker.pid', 456);
  await inbox.poll();
  assert.deepEqual(rows, []);
});
