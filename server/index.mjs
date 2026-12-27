#!/usr/bin/env node
// devtonic-web bridge server.
// Serves the built UI and exposes a token-guarded local bridge so the browser
// UI can reach the filesystem and spawn processes (git, hermes, rg, ...).
// Binds to 127.0.0.1 only. Never expose this port to a network.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { interruptChat } from './chat-interrupt.cjs';
import { resolveHermes } from "./hermes.mjs";
import { checkFrame } from "./frame-check.mjs";
import { handleAgentRoute } from "./agent-api.mjs";

import { createReviews } from './git-review.cjs';

const review = createReviews();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, "..", "dist");
const PORT = Number(process.env.DEVTONIC_PORT || 4777);
const HOST = "127.0.0.1";
const TOKEN = process.env.DEVTONIC_TOKEN || crypto.randomBytes(24).toString("hex");

// The launch token authenticates this bridge. It is not part of the shell
// environment we pass to tools (including the gateway restart command).
delete process.env.DEVTONIC_TOKEN;
function childEnv({ env, envDefaults } = {}) {
  const merged = { ...envDefaults, ...process.env, ...env };
  for (const name of ['DEVTONIC_TOKEN', 'DEVTONIC_AGENT_KEY', 'API_SERVER_KEY']) delete merged[name];
  return merged;
}

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png",
  ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".ico": "image/x-icon" };

// ---- fs RPC ---------------------------------------------------------------
const statOut = s => ({ dev: s.dev, ino: s.ino, nlink: s.nlink, ctimeMs: s.ctimeMs, size: s.size, mtimeMs: s.mtimeMs, mtime: s.mtime.toISOString(),
  isDir: s.isDirectory(), isFile: s.isFile(), mode: s.mode });
const FS = {
  readFileSync: (p, enc) => fs.readFileSync(p, enc || "utf8"),
  writeFileSync: (p, data, opts) => fs.writeFileSync(p, data, opts),
  existsSync: p => fs.existsSync(p),
  mkdirSync: (p, o) => fs.mkdirSync(p, o),
  statSync: p => statOut(fs.statSync(p)),
  readdirSync: (p, o) => o?.withFileTypes
    ? fs.readdirSync(p, { withFileTypes: true }).map(d => ({ name: d.name, isDir: d.isDirectory(), isFile: d.isFile() }))
    : fs.readdirSync(p),
  copyFileSync: (a, b) => fs.copyFileSync(a, b),
  chmodSync: (p, m) => fs.chmodSync(p, m),
  accessSync: (p, m) => fs.accessSync(p, m),
  unlinkSync: p => fs.unlinkSync(p),
  renameSync: (a, b) => fs.renameSync(a, b),
  readTail: (p, n) => { const s = fs.statSync(p); const start = Math.max(0, s.size - n);
    const fd = fs.openSync(p, "r"); const b = Buffer.alloc(s.size - start); fs.readSync(fd, b, 0, b.length, start); fs.closeSync(fd); return b.toString("utf8"); },
  kill: (pid, sig) => process.kill(pid, sig),
};

function envInfo() {
  // Only expose values the browser needs for local paths and process filters.
  // The Secrets UI can flag inherited names without learning their values.
  const env = { HOME: os.homedir() };
  for (const name of ['PATH', 'USER', 'LOGNAME', 'HERMES_HOME', 'HERMES_DATA_DIR_SUFFIX', 'LOCALAPPDATA']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const inheritedNames = Object.keys(process.env).filter(name =>
    /^[A-Z][A-Z0-9_]{0,95}$/.test(name) && !/^(?:DEVTONIC_|HERMES_|API_SERVER_)/.test(name));
  return { homedir: os.homedir(), hostname: os.hostname(), platform: process.platform,
    tmpdir: os.tmpdir(), env, inheritedNames, cwd: process.cwd(), sep: path.sep, hermes: resolveHermes() };
}

function readBody(req) {
  req.setEncoding("utf8");
  return new Promise((res, rej) => { let b = ""; req.on("data", c => (b += c)); req.on("end", () => res(b)); req.on("error", rej); });
}

async function readJsonObject(req, res) {
  try {
    const body = JSON.parse(await readBody(req));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch { /* Malformed JSON or an interrupted upload. */ }
  if (!res.destroyed) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid JSON object" }));
  }
  return null;
}

// Vite preserves Host when proxying /api. Reject DNS rebinding, foreign
// origins (including sandboxed `null`) and cross-origin WS upgrades.
function localRequest(req) {
  const { host, origin } = req.headers;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host) &&
    (origin === undefined || origin === `http://${host}` || origin === `https://${host}`);
}
function authed(req) {
  const h = req.headers["x-devtonic-token"];
  const u = new URL(req.url, "http://x");
  return h === TOKEN || u.searchParams.get("token") === TOKEN;
}

const server = http.createServer(async (req, res) => {
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("x-content-type-options", "nosniff");
  if (!localRequest(req)) { res.writeHead(403); return res.end(); }
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    res.setHeader("cache-control", "no-store");
    if (!authed(req)) { res.writeHead(401); return res.end("bad token"); }
    if (url.pathname === "/api/env") {
      res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(envInfo()));
    }
    if (url.pathname === "/api/fs" && req.method === "POST") {
      const body = await readJsonObject(req, res);
      if (!body) return;
      const { fn, args } = body;
      try {
        if (!Object.hasOwn(FS, fn)) throw Object.assign(new Error(`unsupported fs.${fn}`), { code: "ENOSYS" });
        const value = FS[fn](...(args || []));
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, value: value === undefined ? null : value }));
      } catch (e) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: { message: e.message, code: e.code } }));
      }
    }
    if (url.pathname === '/api/chat-interrupt' && req.method === 'POST') {
      const target = await readJsonObject(req, res);
      if (!target) return;
      const cli = resolveHermes();
      const accepted = cli.found && await interruptChat(cli.path, target, { env:childEnv(), Socket:WebSocket });
      res.writeHead(200, { 'content-type':'application/json' });
      return res.end(JSON.stringify(accepted));
    }
    if (url.pathname === '/api/git-review' && req.method === 'POST') {
      const payload = await readJsonObject(req, res);
      if (!payload) return;
      const result = await review(payload).catch(() => null);
      res.writeHead(200, { 'content-type':'application/json' });
      return res.end(JSON.stringify(result));
    }
    if (url.pathname === "/api/exec" && req.method === "POST") {
      const body = await readJsonObject(req, res);
      if (!body) return;
      const { file, args, opts } = body;
      execFile(file, args || [], { maxBuffer: 16e6, ...(opts || {}), env: childEnv(opts) },
        (err, stdout, stderr) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: err ? { message: err.message, code: err.code } : null, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
        });
      return;
    }
    if (url.pathname === "/api/frame-check") {
      // The embedder is wherever the UI is served from (this server).
      const embedder = `http://${req.headers.host || `${HOST}:${PORT}`}`;
      const result = await checkFrame(url.searchParams.get("url") || "", embedder);
      res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(result));
    }
    if (await handleAgentRoute(req, res, url.pathname, { readBody, getHermes: resolveHermes })) return;
    res.writeHead(404); return res.end();
  }
  // static
  let p = path.join(DIST, decodeURIComponent(url.pathname));
  if (p !== DIST && !p.startsWith(DIST + path.sep)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) p = path.join(DIST, "index.html");
  if (!fs.existsSync(p)) { res.writeHead(500); return res.end("dist/ missing — run `npm run build` first"); }
  res.writeHead(200, { "content-type": MIME[path.extname(p)] || "application/octet-stream" });
  fs.createReadStream(p).pipe(res);
});

// ---- process streaming over WebSocket --------------------------------------
// Client -> {t:"spawn", id, file, args, opts} | {t:"stdin", id, data} | {t:"end", id} | {t:"kill", id, sig}
// Server -> {t:"out"|"err", id, data} | {t:"close", id, code} | {t:"error", id, message}
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, sock, head) => {
  if (!localRequest(req) || new URL(req.url, 'http://x').pathname !== '/api/proc') return sock.destroy();
  // Browser sockets cannot set x-devtonic-token. Offer a fixed protocol
  // first so ws never echoes the second, private value or logs it in a URL.
  const [protocol, auth] = (req.headers['sec-websocket-protocol'] || '').split(/,\s*/);
  const credential = `auth.${Buffer.from(TOKEN).toString('base64url')}`;
  if (!(protocol === 'devtonic' && auth === credential) && !authed(req)) return sock.destroy();
  wss.handleUpgrade(req, sock, head, ws => wss.emit("connection", ws));
});
wss.on("connection", ws => {
  const procs = new Map();
  const send = m => ws.readyState === 1 && ws.send(JSON.stringify(m));
  ws.on("message", raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return ws.close(1003); }
    if (!m || typeof m.t !== "string") return ws.close(1003);
    if (m.t === "spawn") {
      let p;
      try {
        const o = m.opts || {};
        p = spawn(m.file, m.args || [], { cwd: o.cwd, shell: o.shell, detached: o.detached,
          env: childEnv(o) });
      } catch (e) { return send({ t: "error", id: m.id, message: e.message }); }
      procs.set(m.id, p);
      p.stdout?.setEncoding("utf8").on("data", data => send({ t: "out", id: m.id, data }));
      p.stderr?.setEncoding("utf8").on("data", data => send({ t: "err", id: m.id, data }));
      p.on("error", e => send({ t: "error", id: m.id, message: e.message }));
      p.on("close", (code, signal) => { procs.delete(m.id); send({ t: "close", id: m.id, code, signal }); });
      send({ t: "pid", id: m.id, pid: p.pid });
    } else if (m.t === "stdin") procs.get(m.id)?.stdin.write(m.data);
    else if (m.t === "end") procs.get(m.id)?.stdin.end();
    else if (m.t === "kill") { try { procs.get(m.id)?.kill(m.sig || "SIGTERM"); } catch {} }
  });
  ws.on("close", () => { for (const p of procs.values()) { try { p.kill(); } catch {} } });
});

server.on("error", e => {
  console.error(e.code === "EADDRINUSE"
    ? `devtonic-web: port ${PORT} is already in use; pick another with --port <n> or DEVTONIC_PORT`
    : `devtonic-web: ${e.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const u = `http://${HOST}:${PORT}/?token=${encodeURIComponent(TOKEN)}`;
  console.log(`devtonic-web running → ${u}`);
  if (!fs.existsSync(path.join(DIST, "index.html")))
    console.warn("warning: dist/ is missing; run `npm run build` (the published npm package ships it prebuilt)");
  const h = resolveHermes();
  console.log(h.found ? `hermes: ${h.path} (${h.source})` : h.source === "env"
    ? `hermes: DEVTONIC_HERMES=${h.path} is not an executable file`
    : "hermes: not found on PATH; set DEVTONIC_HERMES or install it from the Setup screen");
  if (process.argv.includes("--open")) {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    spawn(cmd, [u], { detached: true, stdio: "ignore", shell: process.platform === "win32" }).unref();
  }
});
