import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { ArrowUpRight, Bot, CalendarClock, Check, ChevronRight, CircleAlert, CircleDashed,
  Clock3, ListChecks, LoaderCircle, MessageSquare, Pause } from 'lucide-react';
import { agentMonitor } from '../agent-monitor.mjs';
import { bus } from '../store.js';
import { openWorker } from './Workers.jsx';
import WorkerChecklist from './WorkerChecklist.jsx';
import './agents.css';

const useAgents = () => useSyncExternalStore(agentMonitor.subscribe, agentMonitor.getSnapshot);
const openChat = () => bus.emit('open-tab', { id:'chat' });

export function AgentIndicator() {
  const { turn, workers, items, paused, waiting } = useAgents();
  if (!turn && !workers.length && !items.length && !waiting) return null;
  const attention = waiting || (paused && items.length > 0);
  return <span className={`agent-indicator${attention ? ' attention' : ''}`} aria-hidden
    title={waiting || (attention ? 'Queue paused' : 'Agent activity')} />;
}

function Elapsed({ start }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const secs = Math.max(0, Math.floor((now - start) / 1000));
  const pad = n => String(n).padStart(2, '0');
  return <span className="agent-elapsed" title="Elapsed time">
    {secs >= 3600 && `${Math.floor(secs / 3600)}:`}{pad(Math.floor(secs / 60) % 60)}:{pad(secs % 60)}
  </span>;
}

function Status({ value }) {
  const active = ['Working', 'Replying', 'Running'].includes(value);
  const attention = value.startsWith('Needs');
  return <span className={`agent-status${attention ? ' attention' : active ? ' active' : ''}`} role="status">
    {active ? <span className="agent-bars" aria-hidden><i /><i /><i /></span>
      : attention ? <Pause size={12} aria-hidden /> : <Clock3 size={12} aria-hidden />}
    {value}
  </span>;
}

function Steps({ rows, showStatus }) {
  return <ol className="agent-steps">{rows.map(({ status, text }, i) => {
    const Icon = { completed:Check, in_progress:LoaderCircle, error:CircleAlert, note:MessageSquare }[status] || CircleDashed;
    return <li key={i} className={status}>
      <Icon size={15} aria-label={status.replace('_', ' ')} />
      <span className="agent-excerpt" title={text}>{text}</span>
      {showStatus && <span className="task-state">{status === 'in_progress' ? 'In progress' : status === 'completed' ? 'Completed' : 'Pending'}</span>}
    </li>;
  })}</ol>;
}

function Turn({ turn, tasksOnly = false }) {
  const { plan, actions, steps, status } = turn;
  const working = status === 'Working' || status === 'Replying';
  const done = plan.filter(step => step.status === 'completed').length;
  const recent = actions.map(({ text, live, kind }) => ({ text,
    status:live ? 'in_progress' : kind === 'commentary' ? 'note' : kind === 'error' ? 'error' : 'completed' }));
  const current = recent.filter(row => row.status === 'in_progress');
  return <article className={`agent-turn${working ? ' working' : ''}`}>
    <div className="agent-line">
      <span className="agent-name"><Bot size={17} aria-hidden />Hermes</span>
      <Status value={status} />
      <Elapsed start={turn.startedAt} />
    </div>
    <h3 className="agent-excerpt" title={turn.text}>{turn.text}</h3>
    {plan.length ? <>
      <div className="agent-metainfo">
        {tasksOnly ? 'Current prompt' : <button className="agent-open-tasks" onClick={() => bus.emit('open-tab', { id:'plan' })}>
          View tasks <ArrowUpRight size={13} aria-hidden />
        </button>}
        <span aria-live="polite">{done} of {plan.length} complete</span>
      </div>
      <div className="agent-track" role="progressbar" aria-label="Plan steps completed"
        aria-valuenow={done} aria-valuemin={0} aria-valuemax={plan.length}>
        <div style={{ width:`${100 * done / plan.length}%` }} />
      </div>
      <Steps rows={plan} showStatus={tasksOnly} />
      {!tasksOnly && current.length > 0 && <div className="agent-current"><Steps rows={current} /></div>}
    </> : <>
      {working && <div className="agent-track scanning" aria-hidden><div /></div>}
      {recent.length > 0 && <>
        <div className="agent-metainfo">Recent activity <span>{steps > 0 && `${steps} action${steps === 1 ? '' : 's'}`}</span></div>
        <Steps rows={recent} />
      </>}
    </>}
  </article>;
}

// Project worker runs are siblings of the current prompt, never its steps.
export function CurrentTasks() {
  const { turn, workerRuns } = useAgents();
  return <div className="panel-body agents-panel">
    <header><h2>Current tasks</h2>
      <button onClick={() => bus.emit('open-tab', { id:'tasks' })}><Bot size={14} aria-hidden /> Agents</button>
    </header>
    <div className="agent-scroll">
      {turn?.plan.length ? <div className="prompt-tasks agent-card">
        <Turn key={turn.id} turn={turn} tasksOnly />
        <footer><button onClick={openChat}>Open chat <ArrowUpRight size={14} aria-hidden /></button></footer>
      </div> : <div className="prompt-tasks agent-empty">
        <ListChecks size={26} aria-hidden />
        <h3>{turn ? 'No checklist yet' : workerRuns.length ? 'No active tasks in this chat' : 'No active tasks'}</h3>
        <p>{turn ? 'Steps appear here when the agent shares a plan for this prompt.' : 'Multi-step prompts appear here while the agent works.'}</p>
        <button onClick={openChat}>Open chat <ArrowUpRight size={14} aria-hidden /></button>
      </div>}
      {workerRuns.length > 0 && <section className="worker-task-section" aria-label="Background workers">
        <h3>Background workers</h3>
        {workerRuns.map(run => <WorkerChecklist key={`${run.id}:${run.pid}:${run.start}`} run={run} onOpen={openWorker} />)}
      </section>}
    </div>
  </div>;
}

function Queue({ items, paused }) {
  return <section className="agent-queue">
    <div className="agent-line"><h3>Up next <span>{items.length}</span></h3>
      {paused ? <span className="agent-status attention"><Pause size={12} aria-hidden />Paused</span>
        : <span className="agent-status"><span className="agent-dots" aria-hidden><i /><i /><i /></span>Pending</span>}
    </div>
    <ol>{items.map((item, i) => <li key={item.id}>
      <span aria-hidden>{i + 1}</span><span className="agent-excerpt" title={item.text}>{item.text}</span>
    </li>)}</ol>
  </section>;
}

export default function Agents() {
  const { turn, items, paused, workers, waiting } = useAgents();
  const showChat = !!(turn || items.length || waiting);
  return <div className="panel-body agents-panel">
    <header><h2>Live activity</h2>
      <button className="agent-schedules" onClick={() => bus.emit('open-tab', { id:'schedules' })}>
        <CalendarClock size={14} aria-hidden />Schedules
      </button>
    </header>
    <div className="agent-scroll">
      {!showChat && !workers.length && <div className="agent-empty">
        <Bot size={26} aria-hidden />
        <h3>No agents running</h3>
        <p>Send a prompt in Hermes to see its progress here.</p>
        <button className="agent-chat" onClick={openChat}>Open chat <ArrowUpRight size={14} aria-hidden /></button>
      </div>}
      {showChat && <div className="agent-card">
        {turn && <Turn key={turn.id} turn={turn} />}
        {!turn && waiting && <div className="agent-line"><Bot size={16} aria-hidden />Hermes <Status value={waiting} /></div>}
        {items.length > 0 && <Queue items={items} paused={paused} />}
        <footer><button className="agent-chat" onClick={openChat}>
          {waiting ? 'Review in chat' : paused && !turn ? 'Manage queue in chat' : 'Open chat'} <ArrowUpRight size={14} aria-hidden />
        </button></footer>
      </div>}
      {workers.length > 0 && <section className="agent-workers">
        <h3>Background workers <span>{workers.length}</span></h3>
        {workers.map(({ id, startedAt, status }) => (
          <button key={`${id}:${startedAt}`} className="agent-worker" onClick={() => openWorker(id)}>
            <Bot size={17} aria-hidden /><span className="agent-worker-details"><strong>{id}</strong><Status value={status} /></span>
            {startedAt && <Elapsed start={startedAt} />}<ChevronRight size={15} aria-hidden />
          </button>
        ))}
      </section>}
    </div>
  </div>;
}
