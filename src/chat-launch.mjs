import { cliStop } from './cli-stop.mjs';
import { publicEvent } from './turn-activity.mjs';
export async function chatLaunch({ projectRoot, session, prompt, model, provider }) {
  // Hermes freezes the route and cwd at creation. Keep one gateway session
  // per route behind the same visible chat, even when auto-routing changes.
  const key = JSON.stringify([projectRoot, session, provider, model]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const title = 'devtonic-' + Array.from(new Uint8Array(digest, 0, 12), b => b.toString(16).padStart(2, '0')).join('');
  // The same per-turn event stream on resume and create. Only creation may
  // override the route and cwd. Plain -z hides dispatches until the turn ends.
  const args = ["--cli", "chat", "--format", "stream-json", "-Q", "-q", prompt, "--continue", title];
  const createArgs = [...args, "--create-if-missing"];
  if (projectRoot) createArgs.push("--in", projectRoot);
  if (model) createArgs.push("-m", model);
  if (provider) createArgs.push("--provider", provider);
  return { args, createArgs };
}

// The API may supply just a preview. Never guess the originating turn from a
// snippet, an unrelated terminal command or an assistant's description of it.
export function createDispatchTracker(onWorker) {
  const calls = new Set();
  return ({ event, data }) => {
    const id = data?.tool_call_id;
    if (!id || data.tool_name !== 'terminal') return;
    if (event === 'tool.started') {
      const command = data.input?.command ?? data.args?.command ?? data.arguments?.command ?? data.preview;
      if (typeof command === 'string' && /\bdispatch-fix\.sh\b/.test(command)) calls.add(id);
      return;
    }
    if (!['tool.completed', 'tool.failed'].includes(event) || !calls.delete(id) || event === 'tool.failed') return;
    let result = data.output ?? data.preview;
    if (typeof result === 'string') {
      try { result = JSON.parse(result); } catch { /* Plain terminal output. */ }
    }
    if (result?.exit_code || result?.error) return;
    const stdout = typeof result === 'string' ? result : result?.output;
    if (typeof stdout !== 'string') return;
    for (const match of stdout.matchAll(/(?:^|\n)DISPATCHED ([\w.-]+) pid=([1-9]\d*) state=.+/g)) {
      onWorker({ id: match[1], pid: Number(match[2]) });
    }
  };
}

// Read the CLI's JSONL protocol, never the shared agent.log. Tool arguments,
// output and partial deltas are not messages and must not enter chat history.
export function runChat({ args, createArgs }, { start, interrupt, onWorker, onStep, onReply, onEvent = () => {} }) {
  let current, control, stopped = false;
  function launch(argv) {
    let proc;
    try { proc = start(argv); }
    catch { onReply('Could not start Hermes. Check the installation and project folder.', 'error'); return; }
    current = proc;
    control = cliStop(proc, args, interrupt, finish);
    const track = createDispatchTracker(onWorker);
    let buffer = '', accepted = false;
    function finish(text, outcome = 'error') {
      if (current !== proc) return;
      control.dispose();
      current = null;
      onReply(text, outcome);
    }
    function line(raw) {
      if (current !== proc) return;
      let event;
      try { event = JSON.parse(raw); } catch { return; }
      if (!publicEvent(event)) return;
      onEvent(event);
      if (event?.type === 'result') {
        const error = typeof event.error === 'string' ? event.error : '';
        if (argv === args && !stopped && !accepted && !event.session_id && !event.text && event.exit_code === 1 &&
            error.startsWith(`No session found matching '${args.at(-1)}'.`)) {
          control.dispose();
          current = null;
          launch(createArgs);
          return;
        }
        const text = typeof event.text === 'string' ? event.text.trim() : '';
        if (control.detached) finish('Hermes detached. Check the running task before resuming.');
        else if (event.exit_code === 130 || (stopped && !control.gateway)) finish('Chat interrupted. Background work may still be running.', 'stopped');
        else if (text) finish(text, event.exit_code === 0 && !error ? 'success' : 'error');
        else if (event.exit_code === 3) finish('Hermes needs input before it can continue. Check the task before retrying.');
        else if (event.exit_code) finish(`Hermes could not finish this turn (exit ${event.exit_code}). Check Workers before retrying.`);
        else finish('Hermes ended the turn without a summary. Check Workers for any background tasks.');
        return;
      }
      if (event?.session_id || (event?.type && event.type !== 'system')) accepted = true;
      if (event?.type === 'tool_use' || event?.type === 'tool_result') {
        const failed = !!event.is_error;
        const phase = event.type === 'tool_use' ? 'started' : failed ? 'failed' : 'completed';
        track({ event: 'tool.' + phase, data: { ...event, tool_name: event.name } });
        if (event.type === 'tool_result') {
          const name = /^[\w.-]{1,64}$/.test(event.name) ? event.name : 'tool';
          onStep?.({ icon: failed ? '✕' : '✓', kind: failed ? 'error' : 'tool',
            text: `${name} · ${((event.duration_ms || 0) / 1000).toFixed(1)}s` });
        }
      }
    }
    // The WS shim receives already-decoded strings. A native stream needs
    // a decoder so a multi-byte character split across reads stays intact.
    proc.stdout.setEncoding?.('utf8');
    proc.stdout.on('data', chunk => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const raw of lines) line(raw);
    });
    proc.once('error', () => finish('Could not start Hermes. Check the installation and project folder.'));
    proc.once('close', (code, signal) => {
      if (buffer) line(buffer);
      // A lost WebSocket has neither a code nor a signal: don't start the
      // next turn on an unconfirmed stop.
      if (!control.gateway && (signal === 'SIGINT' || (stopped && (signal || code != null)))) {
        finish('Chat interrupted. Background work may still be running.', 'stopped');
      }
      else finish(`Hermes disconnected before sending a reply${signal ? ` (${signal})` : ''}. Check Workers before retrying.`);
    });
  }
  launch(args);
  return () => {
    if (!current || stopped) return;
    stopped = true;
    control.stop();
  };
}
