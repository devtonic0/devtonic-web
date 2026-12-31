import React from 'react';
import { ArrowUpRight, Bot, Check, CircleDashed, CircleMinus, LoaderCircle } from 'lucide-react';
import { redactSecretText } from '../secret-requests.mjs';

const states = {
  completed:[Check, 'Completed'], pending:[CircleDashed, 'Pending'],
  in_progress:[LoaderCircle, 'In progress'], cancelled:[CircleMinus, 'Cancelled'],
};

// The runner's outcome and the worker's last published tasks are independent.
export default function WorkerChecklist({ run, onOpen }) {
  const { id, root, pid, start, status, tasks } = run;
  const done = tasks.filter(task => task.status === 'completed').length;
  const live = status === 'Running';
  return <article className="agent-card worker-checklist" data-worker-checklist={tasks.length ? '' : undefined}>
    <div className="worker-checklist-head">
      <strong><Bot size={15} aria-hidden />{redactSecretText(id).slice(0, 128)}</strong>
      {onOpen && start > 0 && <button onClick={() => onOpen(id, {root, pid, start})}>
        View worker <ArrowUpRight size={13} aria-hidden />
      </button>}
    </div>
    <div className="worker-run-status">Run status: <b>{status}</b></div>
    {tasks.length ? <>
      <div className="worker-task-summary">
        <span>{live ? 'Worker checklist' : 'Last reported checklist'}</span>
        <span>{done} of {tasks.length} complete</span>
      </div>
      <ol className={`agent-steps${live ? ' worker-live' : ''}`}>
        {tasks.map(({ text, status }, i) => {
          const [Icon, label] = states[status];
          return <li key={i} className={status}>
            <Icon size={15} aria-hidden /><span>{text}</span><span className="task-state">{label}</span>
          </li>;
        })}
      </ol>
    </> : <p>No checklist reported.</p>}
  </article>;
}
