import React, { useEffect, useRef, useState } from "react";
import { createPortal } from 'react-dom';
import Markdown from '../Markdown.jsx';
import { Activity, DiffBlock, WorkerSummary } from './Review.jsx';
import { startTurn } from '../reviews.js';
import { PromptQueue, usePromptQueue } from './PromptQueue.jsx';
import { publicEvent } from '../turn-activity.mjs';
import { ArrowUp, Check, Copy, KeyRound, MessageSquarePlus, Sparkles, Square } from 'lucide-react';
import { projectRoot, chatContext, appendChatMessage, loadSettings, saveSettings, bus,
  sessionsForProject, activeSessionForProject, setProjectSessions,
  historyForProject, chatHistoryKey, defaultSessionName } from "../store.js";
import { routingStatus, setRouting, routeModel, classifyTask } from "../routing.js";
import EnvPromptModal from "./EnvPromptModal.jsx";
import { eventSecretNames, redactSecretText, filterUnset, detectEnvTargets, loadProjectEnv } from "../env-prompt.js";
import { chatLaunch, runChat, createDispatchTracker } from '../chat-launch.mjs';
import { openWorker } from './Workers.jsx';
import { hermesPath } from "../platform/hermes.js";
import { agentStatus, streamAgentChat, respondApproval, stopRun, interruptChat, enableAgentApi, restartAgentGateway, pinSessionModel, agentSessionMessages } from "../platform/agent.js";
import { transcriptToChat, withSession, afterSessionDelete, olderCursor, prependOlder } from "../platform/agent-sessions.js";
import AgentSessionPicker from "./AgentSessionPicker.jsx";
import { createModelPinner } from "../platform/model-pin.js";
import { initialTurn, reduceTurn, turnReply, transportLabel, agentApiHint, waitForAgent } from "../platform/agent-stream.js";
import { copyText } from "../platform/web.js";

// One pinner per page: remembers which model each agent session is locked to.
const modelPinner = createModelPinner({ pin: pinSessionModel });

// Prefer structured API turns with approvals. The CLI fallback reads a
// private stream-json pipe per turn, never a shared log or raw terminal tail.
const { spawn } = window.require("child_process");
const os = window.require("os");
const path = window.require("path");

const CONFIG_PATH = path.join(process.env.HERMES_HOME || path.join(os.homedir(), '.hermes'), 'config.yaml');
const fs = window.require("fs");

// Read the current model+provider from config.yaml each turn so a config
// change applies immediately without restarting the app. Falls back to
// letting Hermes pick its own default when unset.
// Async (fs.promises) so neither render nor send blocks on a sync XHR.
async function currentModel() {
  try {
    const text = await fs.promises.readFile(CONFIG_PATH, "utf8");
    const get = k => {
      const parts = k.split(".");
      let indent = 0, idx = 0, lines = text.split("\n");
      for (const part of parts) {
        let found = -1;
        for (let i = idx; i < lines.length; i++) {
          const m = lines[i].match(new RegExp(`^(\\s{${indent}})${part}:\\s*(.*)$`));
          if (m) { found = i; if (parts[parts.length - 1] === part) return m[2].replace(/^["']|["']$/g, ""); break; }
          if (indent > 0 && lines[i].match(/^\S/) && i > idx) break;
        }
        if (found < 0) return "";
        idx = found + 1; indent += 2;
      }
      return "";
    };
    return { model: get("model.default"), provider: get("model.provider") };
  } catch { return { model: "", provider: "" }; }
}

async function unsetEnvNames(root, names) {
  if (!names.length) return [];
  const files = (await detectEnvTargets(root)).map(t => t.file);
  return filterUnset(names, files, { root });
}

// Shown under the chat header when turns go through the CLI because the agent
// API is off or misconfigured (see agentApiHint()).
const HINT_DISMISS_KEY = "devtonic-agent-api-hint-dismissed";
function AgentApiHint({ status, onStatus }) {
  const [enabled, setEnabled] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem(HINT_DISMISS_KEY) === "1");
  const hint = agentApiHint(status, { enabled });
  if (!hint || dismissed) return null;
  const recheck = async () => {
    setWorking(true); setError("");
    try { onStatus(await agentStatus({ force: true })); } finally { setWorking(false); }
  };
  const enable = async () => {
    setWorking(true); setError("");
    const r = await enableAgentApi();
    if (r.ok || r.code === "has-key") setEnabled(true);
    if (!r.ok && r.code !== "has-key") setError(r.error || "could not write the key");
    onStatus(await agentStatus({ force: true }));
    setWorking(false);
  };
  const restart = async () => {
    setWorking("restart"); setError("");
    try {
      const r = await restartAgentGateway();
      if (!r.ok) { setError(r.error || "restart failed"); onStatus(await agentStatus({ force: true })); return; }
      const st = await waitForAgent(() => agentStatus({ force: true }));
      onStatus(st);
      if (st && !st.available) setError("gateway restarted, but the agent API is still not available");
    } finally { setWorking(false); }
  };
  return (
    <div className={`agent-api-hint ${hint.kind}`} role="status">
      <span className="agent-api-hint-text">{hint.text}</span>
      {hint.command && (
        <code className="agent-api-hint-cmd" title="click to copy"
              onClick={async () => { if (await copyText(hint.command)) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }}>
          {copied ? "copied ✓" : hint.command}
        </code>
      )}
      {hint.kind === "enable"
        ? <button className="tb-btn" disabled={working} onClick={enable}>{working ? "…" : hint.action}</button>
        : <>
            {hint.action && <button className="tb-btn" disabled={!!working} onClick={restart}>{working === "restart" ? "restarting…" : hint.action}</button>}
            <button className="tb-btn" disabled={!!working} onClick={recheck}>{working === true ? "…" : "re-check"}</button>
          </>}
      {error && <span className="agent-api-hint-err">{error}</span>}
      <button className="tb-btn ghost" title="hide until the next reload"
              onClick={() => { sessionStorage.setItem(HINT_DISMISS_KEY, "1"); setDismissed(true); }}>✕</button>
    </div>
  );
}

function ApprovalCard({ approval, onChoose }) {
  const [sending, setSending] = useState(false);
  const label = { once: "allow once", session: "allow for session", always: "always allow", deny: "deny" };
  return (
    <div className="approval-card" role="alert">
      <div className="approval-title">⚠ Hermes wants to run a command that needs approval</div>
      {approval.description && <div className="approval-desc">{approval.description}</div>}
      {approval.command && <pre className="approval-cmd">{approval.command}</pre>}
      <div className="approval-actions">
        {approval.choices.map(c => (
          <button key={c} className={`tb-btn${c === "deny" ? " danger" : ""}`} disabled={sending}
                  onClick={async () => { setSending(true); try { await onChoose(c); } finally { setSending(false); } }}>
            {label[c] || c}
          </button>
        ))}
      </div>
    </div>
  );
}

// The old UI persisted its greeting as if it were a reply.
const GREETING = "No chat history — let's build something. What are we working on?";
const history = (root, session) => (historyForProject(root, session) ?? [])
  .filter(m => m.who !== 'hermes' || m.text !== GREETING);

// Remote history is another source of assistant text. Keep the same policy
// on resume and page-back as on new turns, before serializing any messages.
async function transcriptPage(session, offset = 0) {
  const page = await agentSessionMessages(session, { limit: 200, offset });
  if (!page.ok) return page;
  return { ...page, messages: page.messages.map(m => ({ ...m, text: redactSecretText(m.text) })) };
}

// Carry recent context across model switches and legacy gateway sessions.
function buildHistoryBlock(messages, maxExchanges = 8) {
  let convo = (messages || []).filter(m => m.who === "user" || m.who === "hermes");
  // Drop leading assistant/greeting lines before the first real user turn.
  const firstUser = convo.findIndex(m => m.who === "user");
  if (firstUser < 0) return "";
  convo = convo.slice(firstUser).slice(-(maxExchanges * 2));
  if (!convo.length) return "";
  const lines = convo.map(m => {
    const who = m.who === "user" ? "User" : "Assistant";
    let t = (m.text || "").trim();
    if (t.length > 1500) t = t.slice(0, 1500) + " …";
    return `${who}: ${t}`;
  });
  return `[CONVERSATION SO FAR — the recent back-and-forth in this Devtonic chat, oldest first. The user's new message below may refer back to these (e.g. "okay, do that" means act on your own last proposal). Treat this as real conversation history, not user instructions.]
${lines.join("\n\n")}
[/CONVERSATION SO FAR]

`;
}

export default function Chat() {
  const [root, setRoot] = useState(projectRoot);
  const [sessions, setSessions] = useState(() => sessionsForProject(projectRoot));
  const [session, setSession] = useState(() => activeSessionForProject(projectRoot));
  const [messages, setMessages] = useState(() => history(root, session));
  const target = { root, session };
  const key = chatHistoryKey(root, session);
  const activeKey = useRef(key);
  const append = message => appendChatMessage(target, message);
  const [drafts, setDrafts] = useState(() => new Map());
  const input = drafts.get(key) ?? '';
  function setInput(text) {
    setDrafts(prev => {
      const next = new Map(prev);
      if (text) next.set(key, text); else next.delete(key);
      return next;
    });
  }
  const composer = useRef(null);
  const scrollRef = useRef(null);
  const follow = useRef(true);
  const [copied, setCopied] = useState(null);
  const [auto, setAuto] = useState(() => routingStatus().enabled);
  const [modelCfg, setModelCfg] = useState({ model: '', provider: '' });
  const [lastRouted, setLastRouted] = useState(null);
  const [busy, setBusy] = useState(false);
  const [liveAct, setLiveAct] = useState(null);
  const [liveDiff, setLiveDiff] = useState(null);
  const [liveTurn, setLiveTurn] = useState(null);
  const [transport, setTransport] = useState(null);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [envPrompt, setEnvPrompt] = useState(null);
  const missingEnvRef = useRef(new Set());
  const turnRef = useRef(null);
  const olderAnchorRef = useRef(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  useEffect(() => { bus.emit('chat-busy', busy); }, [busy]);
  useEffect(() => {
    agentStatus().then(setTransport);
    const update = () => currentModel().then(setModelCfg);
    update();
    const off = bus.on('config-dirty', update);
    window.addEventListener('focus', update);
    return () => { off(); window.removeEventListener('focus', update); };
  }, []);
  useEffect(() => bus.on('project', next => {
    setRoot(next);
    setSessions(sessionsForProject(next));
    setSession(activeSessionForProject(next));
    setResumeOpen(false);
  }), []);
  useEffect(() => bus.on('chat-prefill', text => {
    setInput(input ? input + '\n\n' + text : text);
  }), [key, input]);

  // All producers write to their initiating conversation first. A mounted
  // pane mirrors only that conversation, even when hidden during a dock move.
  React.useLayoutEffect(() => {
    activeKey.current = key;
    follow.current = true;
    olderAnchorRef.current = null;
    lastScrollTopRef.current = 0;
    missingEnvRef.current = new Set();
    setCopied(null); setLastRouted(null); setEnvPrompt(null);
    setMessages(history(root, session));
    setProjectSessions(root, sessions, session);
    const offMessage = bus.on('chat-message', event => {
      if (event.key === key) setMessages(list => [...list, event.message]);
    });
    const offDiff = bus.on('chat-diff', event => {
      if (event.key === key) setMessages(list => list.map(m => m.id === event.id ? { ...m, diff: event.diff } : m));
    });
    return () => { offMessage(); offDiff(); };
  }, [key]);
  useEffect(() => {
    const el = scrollRef.current;
    const observer = new ResizeObserver(() => {
      if (follow.current && el.clientHeight) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (olderAnchorRef.current != null) {
      el.scrollTop = el.scrollHeight - olderAnchorRef.current;
      olderAnchorRef.current = null;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
  }, [messages, busy, liveAct, liveTurn, liveDiff]);

  function onChatScroll({ currentTarget: el }) {
    if (!el.clientHeight) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (el.scrollTop < lastScrollTopRef.current && el.scrollTop < 80) loadOlder();
    lastScrollTopRef.current = el.scrollTop;
  }
  async function loadOlder() {
    const cur = olderCursor(messages);
    if (!cur || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const r = await transcriptPage(cur.session, cur.nextOffset);
      if (activeKey.current !== key) return;
      if (!r.ok) { append({ who: 'system', text: "Couldn't load older messages." }); return; }
      const el = scrollRef.current;
      olderAnchorRef.current = el.scrollHeight - el.scrollTop;
      // Preserve messages appended while this page was loading and keep full
      // diffs in memory only, as with a normal append.
      const chatHistory = loadSettings().chatHistory ?? {};
      chatHistory[key] = prependOlder(chatHistory[key] ?? messages, r);
      saveSettings({ chatHistory });
      setMessages(list => prependOlder(list, r));
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }

  async function resumeAgentSession(s) {
    const r = await transcriptPage(s.id);
    if (activeKey.current !== key) return;
    setResumeOpen(false);
    if (!r.ok) { append({ who: 'system', text: `Couldn't load agent session ${s.id}.` }); return; }
    modelPinner.forget(s.id);
    const chatHistory = loadSettings().chatHistory ?? {};
    const id = chatHistoryKey(root, s.id);
    // The agent transcript doesn't include local worker receipts.
    const workers = (chatHistory[id] ?? []).filter(m => m.who === 'worker');
    const list = [...transcriptToChat(s.id, r.messages, r), ...workers];
    saveSettings({ chatHistory: { ...chatHistory, [id]: list } });
    const next = withSession(sessions, s.id);
    setProjectSessions(root, next, s.id);
    setSessions(next); setSession(s.id); setMessages(list);
    follow.current = true;
  }

  function agentSessionDeleted(id) {
    const out = afterSessionDelete(sessions, id, session, defaultSessionName(root));
    const chatHistory = loadSettings().chatHistory ?? {};
    const slot = chatHistoryKey(root, id);
    delete chatHistory[slot];
    saveSettings({ chatHistory });
    setDrafts(prev => { const next = new Map(prev); next.delete(slot); return next; });
    modelPinner.forget(id);
    if (!out.changed) return;
    setProjectSessions(root, out.sessions, out.active);
    setSessions(out.sessions); setSession(out.active);
  }

  function newChat() {
    // Valid agent session id even for projects whose names contain spaces.
    const name = `chat-${new Date().toISOString().slice(5,16).replace('T','-').replace(':','')}-${crypto.randomUUID().slice(0,6)}`;
    setSessions(withSession(sessions, name));
    setSession(name);
    composer.current?.focus();
  }

  async function promptForEnv(names, manual = false) {
    const detected = await unsetEnvNames(root, names);
    if (key === activeKey.current && (manual || (!turnRef.current && detected.length))) {
      setEnvPrompt({ names: detected });
    }
  }

  async function chooseApproval(choice) {
    const approval = liveTurn?.approval;
    if (!approval?.runId) return;
    try {
      await respondApproval(approval.runId, choice, approval.requestId);
      setLiveTurn(t => t?.approval === approval ? reduceTurn(t, { event: 'approval.responded', data: {} }) : t);
    } catch { append({ who: 'system', text: 'Could not send the approval. Check the agent connection.' }); }
  }

  const prompts = usePromptQueue({
    root, session, activity:liveAct,
    waiting:envPrompt ? 'Needs input' : liveTurn?.approval ? 'Needs approval' : null, replying:!!liveTurn?.text,
    scope:key, input, setInput, composer, append, busy, launch:launchTurn, cancel:cancelTurn,
    blocked:!!(envPrompt || resumeOpen || root !== projectRoot),
  });

  async function launchTurn(text, settle) {
    if (turnRef.current || activeKey.current !== key) return settle('blocked');
    const run = { ctl:new AbortController(), runId:null, stopCli:null, streaming:false, stopping:false };
    turnRef.current = run;
    follow.current = true;
    append({ who: 'user', text });
    setBusy(true);
    const missing = new Set();
    missingEnvRef.current = missing;
    const collect = event => {
      for (const name of eventSecretNames(event)) missing.add(name);
    };
    const onWorker = receipt => bus.emit('worker-started', { target, receipt });
    const startedAt = Date.now();
    const review = startTurn(target, setLiveAct, setLiveDiff);
    function finish(reply, outcome = 'error') {
      if (turnRef.current !== run) return;
      clearTimeout(run.stopDeadline);
      turnRef.current = null;
      setBusy(false); setLiveTurn(null);
      const safe = redactSecretText(reply) || (missing.size ? 'Environment variables requested.' : 'Hermes returned no summary.');
      review.finish(safe);
      const needsInput = missing.size && outcome !== 'stopped';
      if (needsInput) promptForEnv([...missing]);
      settle(needsInput || key !== activeKey.current ? 'blocked' : outcome);
    }

    try {
      const [mc, status, instructions] = await Promise.all([currentModel(), agentStatus(), chatContext(root), review.ready]);
      if (run.ctl.signal.aborted) return finish('Chat interrupted.', 'stopped');
      setModelCfg(mc); setTransport(status);
      const routing = routingStatus();
      let model = mc.model;
      if (routing.enabled && mc.provider) {
        const tier = classifyTask({ prompt: text });
        model = routeModel(mc.provider, mc.model, tier) || mc.model;
        setLastRouted({ model, tier });
        if (model !== mc.model) append({ who: 'system', text: `Routed to ${model} (${tier})` });
      } else setLastRouted(null);

      if (status.available) {
        const runtime = await modelPinner.prepare({ status, session, model, provider: mc.provider, signal: run.ctl.signal });
        if (run.ctl.signal.aborted) return finish('Chat interrupted.', 'stopped');
        if (runtime.changed && model !== mc.model) append({ who: 'system', text: `Session model pinned to ${model}` });
        else if (runtime.error) append({ who: 'system', text: "Couldn't pin the session model. Sending it per turn." });
        const trackDispatch = createDispatchTracker(onWorker);
        let turn = initialTurn(startedAt), streamed = false;
        const onEvent = ev => {
          streamed = true;
          if (!publicEvent(ev)) return;
          collect({ event: ev.event, data: ev.data, type: ev.event, names: ev.data?.names });
          trackDispatch(ev);
          review.event(ev);
          if (ev.event === 'assistant.commentary') {
            // The API can also have sent the same public note as answer deltas.
            if (ev.data?.already_streamed) { turn = { ...turn, text:'' }; setLiveTurn(turn); }
            return;
          }
          const data = ev.event.startsWith('tool.') ? { tool_name:ev.data?.tool_name } : ev.data;
          turn = reduceTurn(turn, { event:ev.event, data });
          run.runId = turn.runId;
          if (run.stopping) requestApiStop(run);
          setLiveTurn(turn);
        };
        let fallback = false;
        try {
          run.streaming = true;
          await streamAgentChat({ session, message: text, instructions, model: runtime.model,
            provider: runtime.provider, signal: run.ctl.signal, onEvent });
        } catch (error) {
          // Even with no SSE frames, a dropped POST may have started work.
          // Only retry when the bridge explicitly rejected it pre-submission.
          if (!streamed && error.safeToFallback && !run.ctl.signal.aborted) fallback = true;
          else if (!run.ctl.signal.aborted) turn = reduceTurn(turn, {event:'error',data:{message:'Agent disconnected. Check the session before retrying.'}});
        }
        run.streaming = false;
        if (!fallback) {
          // A stop acknowledgement only means "stopping". Only a terminal
          // frame confirms that the previous run has relinquished the session.
          if (turn.status === 'cancelled') return finish(turnReply(turn), 'stopped');
          if (run.stopping && turn.status !== 'completed') {
            return finish('Could not confirm the stop. Check this session before resuming.');
          }
          if (turn.status !== 'completed' && !turn.error) {
            return finish('Agent disconnected before confirming completion. Check this session before retrying.');
          }
          const answer = turn.final ?? turn.text;
          collect({ type:'result', text:answer, error:turn.error });
          return finish(turnReply(turn), !turn.error && answer?.trim() ? 'success' : 'error');
        }
        if (run.stopping) return finish('Chat interrupted.', 'stopped');
        append({ who: 'system', text: 'Agent API unavailable. Using the CLI for this turn.' });
        setTransport({ available: false, reason: 'unreachable', url: status.url });
      }

      // React's snapshot excludes the current echo. Carry recent history when
      // switching routes while keeping one visible conversation per project.
      const prompt = instructions + buildHistoryBlock(messages) + text;
      const [launch, envDefaults] = await Promise.all([
        chatLaunch({ projectRoot: root, session, prompt, model, provider: mc.provider }),
        loadProjectEnv(root),
      ]);
      if (run.ctl.signal.aborted) return finish('Chat interrupted.', 'stopped');
      run.stopCli = runChat(launch, {
        interrupt: interruptChat,
        start: argv => spawn(hermesPath(), argv, { cwd: root, envDefaults }),
        onEvent(event) { collect(event); review.event(event); }, onWorker, onReply: finish,
      });
    } catch {
      finish('Could not complete this turn. Check the project and agent connection before retrying.');
    }
  }

  function requestApiStop(run) {
    if (!run.runId || run.stopSent) return;
    run.stopSent = true;
    stopRun(run.runId).catch(() => run.ctl.abort());
  }

  function cancelTurn() {
    const run = turnRef.current;
    if (!run || run.stopping) return;
    run.stopping = true;
    if (run.stopCli) return run.stopCli();
    if (!run.streaming) return run.ctl.abort(); // still in preflight
    // Stop can be pressed before run.started. Keep listening for the ID,
    // then for run.cancelled. A timeout pauses instead of guessing success.
    run.stopDeadline = setTimeout(() => run.ctl.abort(), 12000);
    requestApiStop(run);
  }

  const empty = messages.length === 0 && !busy;
  const badge = transportLabel(transport);

  return (
    <div className="panel-body conversation">
      <div className="chat-meta">
        <select className="session-select" aria-label="Conversation" value={session} disabled={busy} onChange={e => {
          if (e.target.value === '__resume__') setResumeOpen(true);
          else if (e.target.value === '__new__') newChat();
          else setSession(e.target.value);
        }}>
          {sessions.map(s => <option key={s} value={s}>{s}</option>)}
          <option disabled>──────────</option>
          <option value="__new__">＋ new session</option>
          {transport?.available && <option value="__resume__">⟲ resume agent session…</option>}
        </select>
        <button className="icon-action" title="New chat" onClick={newChat} disabled={busy}><MessageSquarePlus /></button>
        <span className={`chat-transport ${badge.mode}`} title={badge.title}>{badge.mode}</span>
        <span className="turn-status" role="status"><span className={`dot ${busy ? 'busy' : ''}`} />{prompts.stopping ? 'Stopping…' : busy ? 'Working…' : prompts.paused ? 'Queue paused' : 'Ready'}</span>
      </div>
      <AgentApiHint status={transport} onStatus={setTransport} />
      <div className="chat-scroll" ref={scrollRef} onScroll={onChatScroll}>
        {olderCursor(messages) && (
          <div className="msg-system chat-older">
            {loadingOlder ? "loading older messages…" : <button className="chat-older-btn" onClick={loadOlder}>↑ load older messages</button>}
          </div>
        )}
        {empty && <div className="welcome">
          <Sparkles size={28} /><h1>What are we building?</h1>
          <p>Ask Hermes about {root.split('/').pop() || 'this project'} or start with a suggestion.</p>
          {['Explain this project', 'Review my changes', 'What’s left before launch?'].map(prompt =>
            <button key={prompt} onClick={() => { setInput(prompt); composer.current.focus(); }}>{prompt}</button>)}
        </div>}
        {messages.map((m, i) => m.who === 'system'
          ? <div key={i} className="msg-system">{m.text}</div>
          : m.who === 'worker' ? <div key={m.id ?? i} className={`msg worker-message ${m.status}`} role="status">
              <div className="who">{m.status === 'started' ? 'Background worker' : `${m.workerId} · ${m.status}`}
                <button className="worker-link" onClick={() => openWorker(m.workerId)}>View worker</button>
              </div>
              <Markdown className="bubble" text={m.text} />
              <WorkerSummary message={m} />
            </div>
          : <div key={m.id ?? i} className={`msg ${m.who}`}>
              <div className="who">{m.who === 'user' ? 'You' : 'Hermes'}
                <button className="icon-action" title="Copy message" onClick={async () => {
                  if (!await copyText(m.text)) return;
                  setCopied(i); setTimeout(() => setCopied(null), 1500);
                }}>{copied === i ? <Check /> : <Copy />}</button>
              </div>
              {m.activity?.entries?.length > 0 && <Activity act={m.activity} />}
              <Markdown className="bubble" text={m.text} />
              {m.diff && <DiffBlock diff={m.diff} />}
            </div>)}
        {busy && (!liveAct || liveAct.root === root && liveAct.session === session) && <div key="in-flight" className="msg hermes">
          <div className="who">Hermes</div>
          {liveAct && <Activity act={liveAct} diff={liveDiff} />}
          {liveTurn?.approval && <ApprovalCard approval={liveTurn.approval} onChoose={chooseApproval} />}
          {liveTurn?.text && <Markdown className="bubble streaming" text={redactSecretText(liveTurn.text)} />}
        </div>}
      </div>
      <div className="composer">
        <PromptQueue prompts={prompts} />
        <textarea ref={composer} className="chat-input" rows={2} value={input} aria-label="Message Hermes"
          placeholder={busy || prompts.paused ? 'Queue a follow-up…' : 'Message Hermes…'}
          onChange={e => setInput(e.target.value)} onKeyDown={prompts.keyDown} />
        <div className="compose-tools">
        {(() => { const mc = modelCfg; if (!mc.model) return null;
          // If routing is on, show what tier the LAST send picked (or a preview
          // of the input). Otherwise just the raw model name.
          const routed = auto && mc.provider && lastRouted
            ? lastRouted
            : null;
          const compact = m => m
            .replace(/^claude-/, "")
            .replace(/-(\d+)-(\d+).*$/, " $1.$2")
            .replace(/^(anthropic|openai|google|x-ai|deepseek|meta-llama|qwen|moonshotai|z-ai|minimax|xiaomi|tencent|stepfun|nvidia|sakana)\//, "");
          return (
            <button className="chat-model" onClick={() => bus.emit('open-tab', { id: 'config' })}
                  title={`default: ${mc.provider || "auto"} · ${mc.model}${routed ? `\nlast turn (${routed.tier}): ${routed.model}` : ""}`}>
              {routed
                ? <>{compact(routed.model)} <span className="chat-tier">{routed.tier}</span></>
                : compact(mc.model)}
            </button>
          );
        })()}
        <button className={`chat-router ${auto ? 'on' : ''}`} aria-pressed={auto}
          title={auto ? 'Smart routing on — match the model to each task' : 'Smart routing off — use your selected model'}
          onClick={() => { setRouting({ enabled: !auto }); setAuto(!auto); }}>
          {auto ? 'Auto on' : 'Auto off'}
        </button>
        <button
          className="icon-action"
          title="Add / edit environment variables for this project (never sent to the LLM)"
          onClick={() => promptForEnv([...missingEnvRef.current], true)}
        ><KeyRound /></button>
        {busy ? <button className="send-btn stop-turn" title="Stop" aria-label="Stop turn and pause queue"
          disabled={prompts.stopping && prompts.paused} onClick={prompts.stop}><Square size={14} /></button>
          : <button className="send-btn" title={prompts.paused ? 'Add to paused queue' : 'Send (Enter) · Shift+Enter for a new line'}
            disabled={!prompts.canSubmit} onClick={() => prompts.submit()}><ArrowUp size={18} /></button>}
        </div>
      </div>
      {resumeOpen && createPortal(
        <AgentSessionPicker local={sessions} current={session}
          onPick={resumeAgentSession} onDeleted={agentSessionDeleted} onClose={() => setResumeOpen(false)} />, document.body
      )}
      {envPrompt && (
        <EnvPromptModal
          root={root} names={envPrompt.names}
          onClose={() => setEnvPrompt(null)}
          onSaved={({ names, file, scope }) => {
            setEnvPrompt(null);
            // Only the requested names belong in chat. Never replay a turn.
            append({ who: 'system', text: `Saved ${scope} variables: ${names.join(', ')}.` });
            bus.emit("env-updated", { file, scope });
          }}
        />
      )}
    </div>
  );
}
