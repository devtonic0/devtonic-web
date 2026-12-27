import React, { useEffect, useReducer, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { agentMonitor } from '../agent-monitor.mjs';
import { createPromptQueue } from '../prompt-queue.mjs';
import { redactSecretText } from '../secret-requests.mjs';
import './prompt-queue.css';

export function usePromptQueue({ scope, root, session, activity, waiting, replying,
  input, setInput, composer, append, blocked, busy, launch, cancel }) {
  const [revision, redraw] = useReducer(n => n + 1, 0);
  const [queue] = useState(() => createPromptQueue(redraw));
  const previous = useRef(scope);
  const { items, paused, stopping } = queue.view(scope);

  React.useLayoutEffect(() => {
    agentMonitor.publishChat({ root, session, view:queue.view(scope), activity, waiting, replying });
  }, [root, session, queue, scope, revision, activity, waiting, replying]);
  React.useLayoutEffect(() => () => agentMonitor.publishChat(null), []);

  // Drain after render, not inside a transport callback: the new turn needs
  // the previous reply in its history. take() claims the slot synchronously.
  useEffect(() => {
    if (previous.current !== scope) {
      queue.pause(previous.current);
      previous.current = scope;
    }
    if (busy || blocked) return;
    const task = queue.take(scope);
    if (task) launch(task.text, outcome => queue.finish(task, outcome));
  });

  function submit(priority = false) {
    const text = input.trim();
    if (!text || blocked) return;
    const safe = redactSecretText(text);
    if (safe !== text && safe.includes('[redacted]')) {
      setInput(safe);
      append({ who:'system', text:'Message not sent. Add credentials through Secrets instead of chat.' });
      return;
    }
    const action = queue.add(scope, text, busy && priority);
    if (!action) return;
    setInput('');
    composer.current?.focus();
    if (action === 'interrupt') cancel();
  }
  function keyDown(e) {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (!e.repeat) submit(e.ctrlKey || e.metaKey);
  }
  const stop = () => { if (queue.stop()) cancel(); };
  return { items, paused, stopping, busy, blocked, submit, keyDown, stop,
    canSubmit:!blocked && !!input.trim(), remove:id => queue.remove(scope,id),
    resume:() => queue.resume(scope) };
}

export function PromptQueue({ prompts }) {
  const { items, paused, stopping, busy, blocked, submit, canSubmit, remove, resume } = prompts;
  if (!items.length && !busy) return null;
  return <div className="prompt-queue">
    {items.length > 0 && <>
      <div className="queue-heading">
        <span role="status">{items.length} queued{paused && ' · Paused'}</span>
        {paused && !busy && <button className="queue-resume" disabled={blocked} onClick={resume}>Resume queue</button>}
      </div>
      <ol aria-label="Queued prompts">
        {items.map(({ id, text }, i) => <li className="queue-row" key={id}>
          <span>{i + 1}.</span><span title={text}>{text}</span>
          <button title="Remove from queue" aria-label={`Remove queued prompt ${i+1}`} onClick={() => remove(id)}><X size={14} /></button>
        </li>)}
      </ol>
    </>}
    {busy && <div className="queue-actions">
      {stopping && <span role="status">Stopping…</span>}
      {!stopping && <button className="queue-interrupt" disabled={!canSubmit} onClick={() => submit(true)}
        title="Stop this turn and run your prompt next (Ctrl or ⌘ + Enter)">Interrupt &amp; send</button>}
      <button className="queue-add" disabled={!canSubmit} onClick={() => submit()}
        title="Send after the current turn (Enter)">Queue</button>
    </div>}
  </div>;
}
