import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelAdmission } from '../server/chat-interrupt.cjs';

const protocol = 'hermes-gateway-v1';
const grant = { url:'ws://127.0.0.1:12345/api/ws', protocol, protocols:[protocol,'hermes-gateway-ticket.fixture'] };
const target = { sessionId:'session42', title:'devtonic-0123456789abcdef01234567', prompt:'history\nhello' };
const row = { status:'started', text:target.prompt, admission_id:'own' };
function fixture(resume) {
  const sent = [];
  class Socket {
    protocol = protocol;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(raw) {
      const { method, params, id } = JSON.parse(raw);
      sent.push([method,params]);
      const result = method === 'session.resume' ? resume : { admission_id:params.admission_id, status:'started' };
      queueMicrotask(() => {
        this.onmessage({ data:'{"method":"event"}' });
        this.onmessage({ data:JSON.stringify({ id, result }) });
      });
    }
    close() {}
  }
  return { sent, Socket };
}

test('only the original pending admission can be interrupted, not a newer turn in the same session', async () => {
  for (const status of ['started','queued']) {
    const { Socket, sent } = fixture({ stored_session_id:target.sessionId, pending:[
      { ...row, text:'different', admission_id:'other' }, { ...row, status },
    ] });
    assert.equal(await cancelAdmission(grant, target, Socket), true);
    assert.deepEqual(sent, [ ['session.resume',{title:target.title,omit_messages:true}],
      ['prompt.cancel',{session_id:target.sessionId, admission_id:'own'}] ]);
  }
});

test('refuse ambiguous or unrelated work, automation, untrusted origins and unexpected routes', async () => {
  for (const override of [{ stored_session_id:'other' }, {pending:[row,row]}, {pending:[{...row,steering:true}]},
    {pending:[{...row,automation:true}]}, {pending:[{...row,status:'unknown'}]}, {pending:[{...row,text:'hello'}]}]) {
    const { Socket, sent } = fixture({ stored_session_id:target.sessionId, pending:[row], ...override });
    assert.equal(await cancelAdmission(grant, target, Socket), false);
    assert.deepEqual(sent.map(([method]) => method), ['session.resume']);
  }
  const { Socket, sent } = fixture({});
  for (const url of ['ws://example.org/api/ws','ws://127.0.0.1/other','ws://localhost@outside.test/api/ws']) {
    assert.equal(await cancelAdmission({ ...grant, url }, target, Socket), false);
  }
  assert.equal(await cancelAdmission(grant, { ...target, title:'unrelated' }, Socket), false);
  assert.deepEqual(sent, []);
});
