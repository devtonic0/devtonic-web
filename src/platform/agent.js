// Browser client for the bridge's /api/agent/* proxy (server/agent-api.mjs).
// The agent's API key stays on the bridge; the browser only sends the
// devtonic token.
import { createSSEParser } from "./agent-stream.js";

const token = () => localStorage.getItem("devtonic-token") || "";
const headers = json => ({ "x-devtonic-token": token(), ...(json ? { "content-type": "application/json" } : {}) });

let cached = null, cachedAt = 0;
/** GET /api/agent/status, cached for `maxAgeMs`. Never throws. */
export async function agentStatus({ maxAgeMs = 15000, force = false } = {}) {
  if (!force && cached && Date.now() - cachedAt < maxAgeMs) return cached;
  try {
    const r = await fetch("/api/agent/status", { headers: headers() });
    cached = r.ok ? await r.json() : { available: false, reason: "unreachable", detail: `bridge returned ${r.status}` };
  } catch (e) {
    cached = { available: false, reason: "unreachable", detail: e.message };
  }
  cachedAt = Date.now();
  return cached;
}

/**
 * Run one chat turn. Resolves when the stream ends; calls onEvent for every
 * SSE event. Rejects with err.code = "agent_unreachable" | "agent_error" |
 * "bad_request" for a rejected request. Only safeToFallback=true
 * proves the bridge did not submit the prompt to the upstream agent. Aborting `signal` stops the run.
 */
export async function streamAgentChat({ session, message, instructions, model, provider, signal, onEvent }) {
  const r = await fetch("/api/agent/chat", { method: "POST", headers: headers(true), signal,
    body: JSON.stringify({ session, message, instructions, model, provider }) });
  if (!r.ok || !r.body) {
    const j = await r.json().catch(() => ({}));
    throw Object.assign(new Error(j.error || `agent chat returned ${r.status}`), { code: j.code || "agent_error", status: r.status, safeToFallback: j.safeToFallback === true });
  }
  const parser = createSSEParser(onEvent);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.feed(dec.decode(value, { stream: true }));
    }
  } catch (e) {
    if (e.name !== "AbortError") throw e;
  }
  parser.end();
}

async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: headers(true), body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || j?.error || `HTTP ${r.status}`);
  return j;
}

export const respondApproval = (runId, choice, requestId) =>
  post(`/api/agent/runs/${encodeURIComponent(runId)}/approval`, { choice, ...(requestId ? { request_id: requestId } : {}) });

/**
 * Generate API_SERVER_KEY into the agent's .env (bridge side; the key never
 * comes back to the browser). Resolves {ok, file, restart} or {ok:false, code, error}.
 */
export async function enableAgentApi() {
  try {
    const r = await fetch("/api/agent/enable", { method: "POST", headers: headers(true), body: "{}" });
    const j = await r.json().catch(() => ({}));
    cached = null;
    return r.ok ? j : { ok: false, code: j.code || "error", error: j.error || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, code: "error", error: e.message };
  }
}

/**
 * Ask the bridge to restart the agent gateway through its CLI. Resolves
 * {ok, output} or {ok:false, code, error}. Never throws.
 */
export async function restartAgentGateway() {
  try {
    const r = await fetch("/api/agent/restart", { method: "POST", headers: headers(true), body: "{}" });
    const j = await r.json().catch(() => ({}));
    cached = null;
    return r.ok ? j : { ok: false, code: j.code || "error", error: j.error || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, code: "error", error: e.message };
  }
}

/**
 * Pin the agent session's model (POST /api/sessions/{id}/model through the
 * bridge). Resolves {ok, runtime} or {ok:false, code, error}. Never throws.
 */
export async function pinSessionModel(session, { model, provider } = {}, signal) {
  try {
    const r = await fetch(`/api/agent/sessions/${encodeURIComponent(session)}/model`, {
      method: "POST", headers: headers(true), signal, body: JSON.stringify({ model, ...(provider ? { provider } : {}) }) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, runtime: j.runtime || null } : { ok: false, code: j.code || "error", error: j.error || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, code: "error", error: e.message };
  }
}

async function getJson(path) {
  try {
    const r = await fetch(path, { headers: headers() });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, ...j } : { ok: false, code: j.code || "error", error: j.error || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, code: "error", error: e.message };
  }
}

/**
 * The agent's sessions, most recently active first. Resolves
 * {ok, sessions, hasMore} or {ok:false, code, error}. Never throws.
 */
export const listAgentSessions = ({ limit = 50, offset = 0 } = {}) =>
  getJson(`/api/agent/sessions?limit=${limit}&offset=${offset}`);

/**
 * One page of an agent session's conversational messages, oldest first,
 * paging back from the newest (`offset` = the previous page's `nextOffset`).
 * Resolves {ok, messages: [{role, text, timestamp}], nextOffset, hasMore} or
 * {ok:false, code, error}.
 */
export const agentSessionMessages = (session, { limit = 200, offset = 0 } = {}) =>
  getJson(`/api/agent/sessions/${encodeURIComponent(session)}/messages?limit=${limit}&offset=${offset}`);

async function sendJson(method, path, body) {
  try {
    const r = await fetch(path, { method, headers: headers(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, ...j } : { ok: false, code: j.code || "error", error: j.error || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, code: "error", error: e.message };
  }
}
const sessionPath = id => `/api/agent/sessions/${encodeURIComponent(id)}`;

/** Rename / pin / archive. `patch` = {title?, pinned?, archived?}. Resolves {ok, session}. Never throws. */
export const updateAgentSession = (session, patch) => sendJson("PATCH", sessionPath(session), patch);
/** Delete the agent session. Resolves {ok, id, deleted}. Never throws. */
export const deleteAgentSession = session => sendJson("DELETE", sessionPath(session));
/** Fork the agent session into a new one. Resolves {ok, session, parent}. Never throws. */
export const forkAgentSession = (session, { id, title } = {}) =>
  sendJson("POST", `${sessionPath(session)}/fork`, { ...(id ? { id } : {}), ...(title ? { title } : {}) });

export const interruptChat = target => post('/api/chat-interrupt', target);
export const stopRun = runId => post(`/api/agent/runs/${encodeURIComponent(runId)}/stop`, {});
