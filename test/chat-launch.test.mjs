import test from 'node:test';
import assert from 'node:assert/strict';
import { chatLaunch, runChat } from '../src/chat-launch.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { createDispatchTracker } from '../src/chat-launch.mjs';

const input = { projectRoot: '/a/site', session: 'site-main', prompt: 'history + question', model: 'gpt-6.3-astra', provider: 'openai-codex' };
const launch = overrides => chatLaunch({ ...input, ...overrides });
const title = args => args[args.indexOf('--continue') + 1];
test('resume never overrides frozen gateway policy', async () => {
  const { args, createArgs } = await launch();
  assert.deepEqual(args, ['--cli', 'chat', '--format', 'stream-json', '-Q', '-q', input.prompt, '--continue', title(createArgs)]);
  assert.deepEqual(createArgs.slice(-6), ['--in', input.projectRoot, '-m', input.model, '--provider', input.provider]);
  assert.ok(createArgs.includes('--create-if-missing'));
  assert.equal(createArgs[createArgs.indexOf('--format') + 1], 'stream-json');
  assert.ok(createArgs.includes(input.prompt));
});
test('route switches isolate sessions and switching back reuses the original', async () => {
  const key = title((await launch()).args);
  const material = JSON.stringify([input.projectRoot, input.session, input.provider, input.model]);
  assert.equal(key, 'devtonic-' + createHash('sha256').update(material).digest('hex').slice(0,24));
  for (const change of [{ model: 'other' }, { provider: 'other' }, { projectRoot: '/b/site' }, { session: 'second' }]) {
    assert.notEqual(title((await launch(change)).args), key);
  }
  assert.equal(title((await launch({ prompt: 'next' })).args), key);
});

async function harness() {
  const procs = [], messages = [], workers = [], steps = [];
  const start = args => {
    const proc = Object.assign(new EventEmitter(), { args, stdout: new PassThrough(), stderr: new PassThrough() });
    proc.event = event => proc.stdout.write(JSON.stringify(event) + '\n');
    procs.push(proc);
    return proc;
  };
  runChat(await launch(), { start, onWorker: w => workers.push(w), onStep: step => steps.push(step),
    onReply: text => messages.push(text), onOutput: () => {} });
  return { procs, proc: procs[0], messages, workers, steps };
}

test('a dispatch receipt reaches chat before the final reply, which does not wait for process close', async () => {
  const { proc, messages, workers, steps } = await harness();
  proc.stdout.write('Warning: startup\n{"type":"text","text":"not final"}\n');
  proc.event({ type: 'tool_use', tool_call_id: 'a', name: 'terminal', input: {command: '~/.hermes/scripts/dispatch-fix.sh JOB /app spec.md'} });
  const output = JSON.stringify({output:'DISPATCHED JOB pid=1234 state=/home/test/.hermes/fix-workers/JOB\nReport → Telegram',exit_code:0});
  const wire = Buffer.from(JSON.stringify({type:'tool_result', tool_call_id:'a', name:'terminal', output, duration_ms:40}) + '\n');
  for (const byte of wire) proc.stdout.write(Buffer.from([byte]));
  assert.deepEqual(workers, [{id:'JOB',pid:1234}]);
  assert.deepEqual(messages, []);
  assert.equal(steps.length, 1);
  assert.doesNotMatch(JSON.stringify(steps), /spec\.md|DISPATCHED/);
  proc.event({type:'result', text:'Ready – café', exit_code:0});
  assert.deepEqual(messages, ['Ready – café']);
  proc.emit('close', 0);
  assert.equal(messages.length, 1);
});

test('retries only a rejected initial resume, never accepted work or tool errors', async () => {
  const { procs, proc, messages } = await harness();
  proc.event({type:'result',session_id:'',text:'',exit_code:1,error:`No session found matching '${title(proc.args)}'. Use the list.`});
  proc.emit('close', 1);
  assert.deepEqual(procs[1].args, (await launch()).createArgs);
  procs[1].event({type:'result', text:'created'});
  assert.deepEqual(messages,['created']);
  const live = await harness();
  live.proc.event({type:'tool_result',name:'terminal',output:'No session found matching anything',is_error:true});
  live.proc.event({type:'result',exit_code:1,session_id:'accepted',text:'',error:`No session found matching '${title(proc.args)}'.`});
  live.proc.emit('close', 1);
  assert.equal(live.procs.length, 1);
  assert.equal(live.messages.length, 1);
});

test('failed, stopped, and empty turns never disappear or echo diagnostic output', async () => {
  for (const end of [p => p.emit('error',new Error('spawn')), p => p.emit('close',null,'SIGINT'),
    p => p.event({type:'result',exit_code:0,text:''}), p => p.emit('close',0)]) {
    const {proc, messages, workers} = await harness();
    proc.event({type:'tool_result',name:'read_file',output:'DISPATCHED UNRELATED pid=3 state=/unrelated'});
    proc.stderr.write('private diagnostic');
    end(proc);
    proc.emit('close', 1);
    assert.equal(messages.length, 1);
    assert.ok(messages[0]?.length);
    assert.doesNotMatch(messages[0], /private diagnostic|no output|exited null/i);
    assert.deepEqual(workers, []);
  }
});

test('malformed and unrelated tool events do not hide the next reply or announce a launch', async () => {
  const {proc, messages, workers} = await harness();
  proc.event({type:'tool_use', name:'terminal', input:{command:'dispatch-fix.sh'}});
  proc.event({type:'tool_result', name:'terminal', output:'DISPATCHED WRONG pid=7 state=/other'});
  proc.event({type:'tool_use', name:'terminal', tool_call_id:'b',input:{command:'dispatch-fix.sh'}});
  proc.event({type:'tool_result', name:'terminal', tool_call_id:'b',output:{}});
  proc.event({type:'result', text:'Still here.', exit_code:0});
  assert.deepEqual(messages,['Still here.']);
  assert.deepEqual(workers,[]);
});

test('SSE receipts require a matching dispatcher tool ID, terminal and successful output', () => {
  const got = [];
  const track = createDispatchTracker(r => got.push(r));
  const start = { tool_name: 'terminal', tool_call_id: 'task', preview: 'dispatch-fix.sh JOB . spec' };
  const end = { tool_name: 'terminal', tool_call_id: 'task', output: JSON.stringify({output:'DISPATCHED JOB pid=1024 state=/dir',exit_code:0}) };
  track({event:'tool.started', data:start});
  track({event:'tool.completed', data:{...end,tool_call_id:'unrelated'}});
  assert.deepEqual(got,[]);
  track({event:'tool.completed', data:end});
  track({event:'tool.completed', data:end});
  track({event:'tool.started', data:start});
  track({event:'tool.failed', data:end});
  assert.deepEqual(got,[{id:'JOB',pid:1024}]);
});

test('a missing-title error with output or prior accepted work must not resubmit', async () => {
  for (const text of ['','already answered']) {
    const {proc, procs, messages} = await harness();
    if (!text) proc.event({type:'text',text:'accepted'});
    proc.event({type:'result',text,exit_code:1,error:`No session found matching '${title(proc.args)}'.`});
    assert.equal(procs.length,1);
    assert.equal(messages.length,1);
  }
});

test('an initialized session ID blocks a second create even if the terminal result omits it', async () => {
  const {proc, procs} = await harness();
  proc.event({type:'system', subtype:'init', session_id:'active'});
  proc.event({type:'result',exit_code:1,error:`No session found matching '${title(proc.args)}'.`});
  assert.equal(procs.length,1);
});

test('queue receives one explicit terminal outcome, never a guess from reply text', async () => {
  for (const [mode, expected] of [['done','success'], ['failed','error'], ['interrupt','stopped'], ['dropped','error']]) {
    const proc = Object.assign(new EventEmitter(), { stdout:new PassThrough(), stderr:new PassThrough() });
    const results = [], signals = [];
    proc.kill = signal => signals.push(signal);
    const stop = runChat(await launch(), { start: () => proc, onReply: (text, outcome) => results.push(outcome) });
    if (mode === 'interrupt' || mode === 'dropped') {
      stop(); stop();
      assert.deepEqual(signals, ['SIGINT']);
      assert.deepEqual(results, []);
      proc.emit('close', null, mode === 'interrupt' ? 'SIGINT' : undefined);
    } else {
      proc.stdout.write(JSON.stringify({ type:'result', text:'same words', exit_code:mode === 'done' ? 0 : 1 }) + '\n');
    }
    proc.emit('close', 0);
    assert.deepEqual(results, [expected], mode);
  }
});

test('gateway stop uses the exact resumed turn; an acknowledgement is not completion', async () => {
  const route = await launch();
  const proc = Object.assign(new EventEmitter(), { stdout:new PassThrough(), stderr:new PassThrough() });
  const calls = [], signals = [], outcomes = [];
  proc.kill = signal => signals.push(signal);
  const stop = runChat(route, { start: () => proc, onReply: (_, status) => outcomes.push(status),
    interrupt: async target => { calls.push(target); return true; } });
  proc.stdout.write('{"type":"system","subtype":"init","session_id":""}\n');
  proc.stderr.write('warning\nSess');
  stop(); stop();
  proc.stderr.write('ion: session42\r\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ sessionId:'session42', title:title(route.args), prompt:input.prompt }]);
  assert.deepEqual(signals, []);
  assert.deepEqual(outcomes, []);
  proc.stdout.write('{"type":"result","exit_code":130}\n');
  proc.emit('close', 130);
  assert.deepEqual(outcomes, ['stopped']);
});

test('ambiguous gateway cancellation or a lost viewer pauses the queue and never leaks diagnostics', async () => {
  for (const mode of ['refused','detached','lost','error']) {
    const proc = Object.assign(new EventEmitter(), { stdout:new PassThrough(), stderr:new PassThrough(), kill() {} });
    const outcomes = [];
    const stop = runChat(await launch(), { start: () => proc, onReply: (text, status) => {
      assert.doesNotMatch(text, /private-detail/);
      outcomes.push(status);
    }, interrupt: async () => { if (mode === 'error') throw Error('private-detail'); return mode !== 'refused'; } });
    proc.stderr.write('Session: session42\n');
    stop();
    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'detached') {
      proc.stderr.write('Detached; accepted work continues at the gateway.\n');
      proc.stdout.write('{"type":"result","exit_code":130}\n');
    }
    proc.emit('close', 130);
    assert.deepEqual(outcomes, ['error'], mode);
  }
});
