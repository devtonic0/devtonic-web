// SIGINT only detaches a finite Hermes CLI viewer. Target its admission on
// the already-running local gateway. The attach ticket never leaves this host.
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { homedir } = require('node:os');

function valid(target) {
  return typeof target?.sessionId === 'string' && /^[\w.:-]{1,192}$/.test(target.sessionId) &&
    typeof target.title === 'string' && /^devtonic-[a-f0-9]{24}$/.test(target.title) &&
    typeof target.prompt === 'string' && !!target.prompt;
}

async function interruptChat(cli, target, { env = process.env, Socket = globalThis.WebSocket } = {}) {
  if (!valid(target) || !cli || !Socket) return false;
  try {
    const { stdout } = await promisify(execFile)(cli, ['gateway','attach','--json'], {
      cwd:homedir(), env, windowsHide:true, timeout:4500, maxBuffer:65536,
    });
    return await cancelAdmission(JSON.parse(stdout), target, Socket);
  } catch { return false; } // Never send subprocess diagnostics or grants to the UI.
}

async function cancelAdmission(grant, target, Socket) {
  if (!valid(target) || !URL.canParse(grant?.url)) return false;
  const url = new URL(grant.url);
  const { protocol, protocols } = grant;
  if (!['ws:', 'wss:'].includes(url.protocol) || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/api/ws' || url.search || url.hash ||
      protocol !== 'hermes-gateway-v1' || !Array.isArray(protocols) || protocols.length !== 2 ||
      protocols[0] !== protocol || !protocols[1]?.startsWith('hermes-gateway-ticket.')) return false;

  return new Promise(resolve => {
    const ws = new Socket(url.href, protocols);
    let id = 0, admission, done = false, retry;
    const deadline = setTimeout(() => finish(false), 4500);
    function finish(ok) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      resolve(ok);
      ws.close();
    }
    function call(method, params) {
      if (done) return;
      try { ws.send(JSON.stringify({ jsonrpc:'2.0', id:++id, method, params })); }
      catch { finish(false); }
    }
    const resume = () => call('session.resume', { title:target.title, omit_messages:true });
    ws.onopen = () => ws.protocol === protocol ? resume() : finish(false);
    ws.onclose = ws.onerror = () => finish(false);
    ws.onmessage = event => {
      if (done) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return finish(false); }
      if (frame?.id !== id || frame.method) return;
      const result = frame.result;
      if (frame.error || !result) return finish(false);
      // The original stream, not this acknowledgement, confirms completion.
      if (admission) return finish(result.admission_id === admission);
      if (result.stored_session_id !== target.sessionId || !Array.isArray(result.pending)) return finish(false);
      // The CLI prints the session ID immediately before submitting the prompt.
      if (!result.pending.length && id < 3) { retry = setTimeout(resume, 150); return; }
      const matches = result.pending.filter(row => row?.text === target.prompt &&
        !row.automation && !row.steering && ['started','queued'].includes(row.status));
      if (matches.length !== 1 || !matches[0].admission_id) return finish(false);
      admission = matches[0].admission_id;
      call('prompt.cancel', { session_id:target.sessionId, admission_id:admission });
    };
  });
}

module.exports = { interruptChat, cancelAdmission };
