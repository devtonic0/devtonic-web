// A legacy CLI owns its process. Gateway versions print a session ID on
// stderr and continue working if the viewer is killed. Keep it attached
// until its own result arrives, even after the cancel RPC returns.
export function cliStop(proc, args, interrupt, fail) {
  let sessionId, stopping = false, sent = false, ended = false;
  let partial = '', detached = false, deadline, startup;
  const uncertain = 'Could not confirm the stop. The task may still be running. Check this chat before resuming.';
  function unconfirmed() {
    if (ended) return;
    fail(uncertain);
    try { proc.kill('SIGINT'); } catch { /* The viewer may already be gone. */ }
  }
  async function cancel() {
    if (sent || ended) return;
    sent = true;
    try {
      if (!sessionId) { proc.kill('SIGINT'); return; }
      if (!await interrupt?.({ sessionId, title:args.at(-1), prompt:args[args.indexOf('-q')+1] })) unconfirmed();
    } catch { unconfirmed(); }
  }
  proc.stderr?.setEncoding?.('utf8');
  proc.stderr?.on('data', chunk => {
    if (ended) return;
    const lines = (partial + chunk).split('\n');
    partial = lines.pop().slice(-512);
    for (const line of lines) {
      if (line.startsWith('Detached; accepted work continues')) detached = true;
      const match = /^Session: ([\w.:-]{1,192})\r?$/.exec(line);
      if (match && !sessionId) {
        sessionId = match[1];
        if (stopping) cancel();
      }
    }
  });
  return {
    stop() {
      if (ended || stopping) return;
      stopping = true;
      deadline = setTimeout(unconfirmed, 15000);
      // Allow an in-flight Session line to arrive before signaling a local CLI.
      if (interrupt && !sessionId) startup = setTimeout(cancel, 350);
      else cancel();
    },
    get gateway() { return !!sessionId || detached; },
    get detached() { return detached; },
    dispose() {
      ended = true;
      clearTimeout(startup);
      clearTimeout(deadline);
    },
  };
}
