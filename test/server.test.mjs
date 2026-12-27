import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 4799, TOKEN = "testtoken";
const base = `http://127.0.0.1:${PORT}`;

async function boot() {
  const p = spawn(process.execPath, ["server/index.mjs"], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, USER: "qa", QA_EXAMPLE_KEY: "fake-inherited", DEVTONIC_PORT: PORT, DEVTONIC_TOKEN: TOKEN, API_SERVER_KEY: "fixture-key", DEVTONIC_AGENT_KEY: "fixture-gateway", HERMES_HOME: process.cwd() + "/test/helpers/fake-profile" } });
  await new Promise((res, rej) => { p.stdout.on("data", d => String(d).includes("running") && res()); p.on("error", rej); setTimeout(() => rej(new Error("boot timeout")), 5000).unref(); });
  return p;
}

test("bridge: auth, fs, exec, ws spawn", async () => {
  const srv = await boot();
  try {
    assert.equal((await fetch(`${base}/api/env`)).status, 401);
    const h = { "x-devtonic-token": TOKEN, "content-type": "application/json" };
    const env = await (await fetch(`${base}/api/env`, { headers: h })).json();
    assert.ok(env.homedir);
    assert.equal(env.env.HERMES_HOME, process.cwd() + '/test/helpers/fake-profile');
    const {value} = await (await fetch(`${base}/api/fs`, {method:'POST', headers:h,
      body:JSON.stringify({fn:'statSync',args:['package.json']})})).json();
    for (const key of ['nlink','dev','ino','ctimeMs']) assert.equal(typeof value[key], 'number');
    assert.equal(env.env.USER, 'qa');
    assert.ok(env.inheritedNames.includes('QA_EXAMPLE_KEY'));
    assert.doesNotMatch(JSON.stringify(env), /fake-inherited|fixture-gateway|fixture-key|testtoken/);
    assert.equal(env.env.DEVTONIC_TOKEN, undefined);
    assert.equal(env.env.DEVTONIC_AGENT_KEY, undefined);
    assert.equal(env.env.API_SERVER_KEY, undefined);
    assert.equal((await fetch(`${base}/api/env`, {headers: {...h, origin:'https://outside.invalid'}})).status,403);
    assert.equal((await fetch(base)).headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await fetch(`${base}/api/env`, { headers: { ...h, origin: 'null' } })).status, 403);
    await assert.rejects(new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/proc?token=${TOKEN}`, { origin:'https://outside.invalid' });
      ws.once('open', () => { ws.close(); resolve(); });
      ws.once('error', reject);
    }));
    const child = await (await fetch(`${base}/api/exec`, { method:'POST',headers:h, body:JSON.stringify({file:'node',args:['-e','console.log(Boolean(process.env.DEVTONIC_TOKEN))']}) })).json();
    assert.equal(child.stdout.trim(),'false');
    assert.ok(env.hermes && typeof env.hermes.path === "string" && typeof env.hermes.found === "boolean");
    assert.ok(["env", "path", "fallback", "missing"].includes(env.hermes.source));
    const ex = await (await fetch(`${base}/api/fs`, { method: "POST", headers: h, body: JSON.stringify({ fn: "existsSync", args: ["package.json"] }) })).json();
    assert.deepEqual(ex, { ok: true, value: true });
    const bad = await (await fetch(`${base}/api/fs`, { method: "POST", headers: h, body: JSON.stringify({ fn: "rmSync", args: ["/"] }) })).json();
    assert.equal(bad.ok, false);
    const r = await (await fetch(`${base}/api/exec`, { method: "POST", headers: h, body: JSON.stringify({ file: "node", args: ["-e", "console.log(42)"] }) })).json();
    assert.equal(r.stdout.trim(), "42");
    const out = await new Promise((res, rej) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/proc?token=${TOKEN}`);
      let buf = "";
      ws.on("open", () => ws.send(JSON.stringify({ t: "spawn", id: 1, file: "cat", args: [] })) || ws.send(JSON.stringify({ t: "stdin", id: 1, data: "hi" })) || ws.send(JSON.stringify({ t: "end", id: 1 })));
      ws.on("message", m => { m = JSON.parse(m); if (m.t === "out") buf += m.data; if (m.t === "close") { ws.close(); res(buf); } });
      ws.on("error", rej);
    });
    assert.equal(out, "hi");
  } finally { srv.kill(); }
});

test("bridge: malformed RPC bodies are rejected after auth without stopping the server", async () => {
  const srv = await boot();
  try {
    const headers = { "x-devtonic-token": TOKEN, "content-type": "application/json" };
    const post = (route, body, h = headers) => fetch(`${base}/api/${route}`, { method: "POST", headers: h, body });
    const malformed = 'private-payload';
    assert.equal((await post("chat-interrupt", malformed, {})).status, 401);
    assert.equal((await post("chat-interrupt", malformed, { ...headers, origin: "https://outside.invalid" })).status, 403);
    for (const route of ["chat-interrupt", "git-review", "fs", "exec"]) {
      for (const body of [malformed, "null", "[]", "false"]) {
        const response = await post(route, body);
        assert.equal(response.status, 400, route);
        assert.doesNotMatch(await response.text(), /private-payload/);
      }
    }
    assert.equal((await fetch(`${base}/api/env`, { headers })).status, 200);
  } finally { srv.kill(); }
});
