import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActivity } from '../src/turn-activity.mjs';

function fixture() {
  const changes = [], updates = [];
  const feed = createActivity('/project', entries => updates.push(entries), () => changes.push(true));
  return { ...feed, changes, latest: () => updates.at(-1) || [] };
}

test('CLI commentary is committed at the tool boundary, parallel edits settle by ID, not order', () => {
  const f = fixture();
  f.event({ type:'text', text:'Updating ' });
  f.event({ type:'text', text:'the picker.' });
  assert.deepEqual(f.latest(), []);
  for (const id of ['a','b']) f.event({ type:'tool_use', name:'patch', tool_call_id:id,
    input:{ path:`/project/src/${id}.js`, new_string:'NEVER-RAW' } });
  assert.equal(f.latest()[0].text, 'Updating the picker.');
  assert.ok(f.latest()[1].live);
  f.event({ type:'tool_result', name:'patch', tool_call_id:'b', output:JSON.stringify({success:false, error:'NEVER-RAW'}) });
  assert.equal(f.latest()[2].kind, 'error');
  assert.ok(f.latest()[1].live);
  f.event({ type:'tool_result', name:'patch', tool_call_id:'a', duration_ms:450,
    output:JSON.stringify({success:true, diff:'--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n',lint:'NEVER-RAW'}) });
  assert.match(f.latest()[1].preview, /-old\n\+new/);
  assert.match(f.latest()[1].text, /src\/a.js/);
  f.event({type:'text', text:'final answer'});
  const history = f.finish();
  assert.equal(history.length,3);
  assert.doesNotMatch(JSON.stringify(history),/NEVER-RAW|final answer|\+new|\/project/);
  assert.equal(f.changes.length,1);
});

test('API commentary and CLI paths are safe; never echo private events, secrets or shell output', () => {
  const f = fixture();
  f.event({event:'tool.progress',data:{tool_name:'_thinking',delta:'NEVER-RAW'}});
  f.event({type:'reasoning',text:'NEVER-RAW'});
  f.event({event:'assistant.commentary',private:true,data:{text:'NEVER-RAW'}});
  f.event({event:'assistant.commentary',channel:'analysis',data:{text:'NEVER-RAW'}});
  f.event({event:'assistant.commentary',data:{hidden:true,text:'NEVER-RAW'}});
  f.event({type:'text',text:'<think>NEVER-RAW</think>'});
  f.event({event:'assistant.commentary',data:{text:'Checking the API.\nAPI_KEY=NEVER-RAW'}});
  f.event({event:'tool.started',data:{tool_name:'terminal',args:{command:'npm test -- NEVER-RAW'}}});
  f.event({event:'tool.completed',data:{tool_name:'terminal',preview:'NEVER-RAW'}});
  f.event({type:'tool_use',name:'patch',input:{patch:'*** Begin Patch\n*** Update File: .env.local\n+NEVER-RAW\n*** End Patch'}});
  f.event({type:'tool_result',name:'patch',output:{diff:'--- a/.env.local\n+++ b/.env.local\n@@ -1 +1 @@\n+NEVER-RAW'}});
  f.event({type:'tool_use',name:'read_file',input:{path:'/outside/NEVER-RAW'}});
  const done = f.finish();
  assert.match(done[0].text, /Checking the API/);
  assert.match(done[1].text,/tests/i);
  assert.ok(done.every(step => !step.live));
  assert.doesNotMatch(JSON.stringify([f.latest(), done]), /NEVER-RAW|_thinking|\.env.local/);
});

test('edit paths from V4A headers only, no invented success for an interrupted step', () => {
  const f = fixture();
  f.event({event:'tool.started', data:{tool_name:'patch', args:{patch:'*** Begin Patch\n*** Update File: src/nav.ts\n+PRIVATE-BODY\n*** End Patch'}}});
  assert.match(f.latest()[0].text, /src\/nav.ts/);
  assert.equal(f.finish()[0].kind,'interrupted');
  assert.doesNotMatch(JSON.stringify(f.latest()), /PRIVATE-BODY/);
});