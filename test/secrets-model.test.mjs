// secrets-model.js: env-file discovery, parsing and edits. Runs against real
// Node fs.promises and the browser shim's createFsPromises (fed by the same
// allow-list as server/index.mjs) so the Secrets panel only needs methods the
// bridge exposes.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFsPromises } from "../src/platform/fs-async.js";
import * as M from "../src/env-prompt.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devtonic-secrets-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const BRIDGE = {
  statSync: p => { const s = fs.statSync(p); return { size:s.size, mtimeMs:s.mtimeMs, isDir:s.isDirectory(), isFile:s.isFile() }; },
  renameSync: (a, b) => fs.renameSync(a, b),
  unlinkSync: p => fs.unlinkSync(p),
  readFileSync: (p, enc) => fs.readFileSync(p, enc),
  writeFileSync: (p, d, o) => fs.writeFileSync(p, d, o),
  mkdirSync: (p, o) => fs.mkdirSync(p, o),
  accessSync: (p, m) => fs.accessSync(p, m),
  chmodSync: (p, m) => fs.chmodSync(p, m),
  readdirSync: (p, o) => o?.withFileTypes
    ? fs.readdirSync(p, { withFileTypes: true }).map(d => ({ name: d.name, isDir: d.isDirectory(), isFile: d.isFile() }))
    : fs.readdirSync(p),
};
const calls = [];
const shim = createFsPromises(async (fn, args) => {
  calls.push(fn);
  if (!BRIDGE[fn]) return { ok: false, error: { message: `fs.${fn} not allowed`, code: "EPERM" } };
  try { return { ok: true, value: BRIDGE[fn](...args) }; }
  catch (e) { return { ok: false, error: { message: e.message, code: e.code } }; }
});
const backends = { node: fs.promises, shim };

const mkProject = name => {
  const root = fs.mkdtempSync(path.join(tmp, `${name}-`));
  const w = (rel, txt) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), txt); };
  w(".env", "A=1\n");
  w("api/.env.production", "B=2\n");
  w("web/deep/.envrc", "export C=3\n"); // shell scripts are not dotenv files
  w("web/deep/.env.local", "export C=3\n");
  w("node_modules/pkg/.env", "NO=1\n");
  w(".git/.env", "NO=1\n");
  w(".config/.env", "D=4\n");
  w("README.md", "x");
  return root;
};

test("isEnvFile / parse / mask", () => {
  for (const n of [".env", ".env.local", ".env.production"]) assert.ok(M.isEnvFile(n), n);
  for (const n of ["env.js", "x.env", ".environment", ".envrc", "env", ".env.example"]) assert.ok(!M.isEnvFile(n), n);
  assert.deepEqual(M.parse("# c\nexport A=1\nB = \"two\"\nbad line\n"),
    [{ key: "A", value: "1", line: 1 }, { key: "B", value: "two", line: 2 }]);
  assert.match(M.mask("abc"), /^•+$/);
  assert.equal(M.mask("abcdefghij"), M.mask("abc"));
});

test("upsertVar / removeVar preserve unrelated lines and quote safely", () => {
  const src = "# header\nexport A=1\nB=2";
  assert.equal(M.upsertVar(src, "A", "9"), "# header\nexport A=9\nB=2");
  assert.equal(M.upsertVar(src, "C", "x y"), "# header\nexport A=1\nB=2\nC=\"x y\"");
  assert.equal(M.upsertVar("", "K", 'a"$b'), 'K="a\\"\\$b"');
  assert.equal(M.removeVar(src, "A"), "# header\nB=2");
  assert.equal(M.removeVar(src, "Z"), src);
});

for (const [name, fsp] of Object.entries(backends)) {
  test(`[${name}] findEnvFiles skips ignored and dot dirs, bounded by depth/count`, async () => {
    const root = mkProject(`${name}-find`);
    const rel = (await M.findEnvFiles(fsp, path, root)).map(f => path.relative(root, f)).sort();
    assert.deepEqual(rel, [".config/.env", ".env", "api/.env.production", "web/deep/.env.local"]);
    assert.deepEqual((await M.findEnvFiles(fsp, path, root, 0)).map(f => path.basename(f)), [".env"]);
    assert.equal((await M.findEnvFiles(fsp, path, root, 6, 2)).length, 2);
    assert.deepEqual(await M.findEnvFiles(fsp, path, path.join(root, "missing")), []);
  });

  test(`[${name}] scans default and configured files, never treats an outside path as a target`, async () => {
    const root = mkProject(`${name}-detect`);
    const home = mkdirHome();
    const mission = { secrets: [{ name: "api", file: "api/.env.production" }, { name: "abs", file: path.join(home, ".env") }] };
    const secs = await M.scanEnvFiles(root, { mission, home, fsp });
    assert.ok(secs.some(s => s.label.includes("api") && s.exists));
    assert.ok(secs.some(s => s.file === path.join(root, ".env.local") && !s.exists));
    assert.ok(!secs.some(s => s.file === path.join(home, ".env")));
    assert.equal(secs.at(-1).file, path.join(home, ".hermes", ".env"));
  });

  test(`[${name}] snapshot / save / delete round-trip, create with 0600, reject changed targets`, async () => {
    const root = fs.mkdtempSync(path.join(tmp, `${name}-rw-`));
    const file = path.join(root, "nested", ".env");
    fs.mkdirSync(path.dirname(file));
    const opts = { root, home:mkdirHome(), fsp };
    const read = () => M.readEnvSnapshot(file, opts);
    const fresh = await read();
    assert.deepEqual(fresh.rows, []);
    await M.saveEnvVars({X:'1'},file,{...opts,expected:fresh});
    await assert.rejects(M.saveEnvVars({X:'2'},file,{...opts,expected:fresh}));
    await M.saveEnvVars({Y:'has space'},file,{...opts,expected:await read()});
    await M.saveEnvVars({X:'2'},file,{...opts,expected:await read()});
    assert.equal(fs.readFileSync(file, "utf8"), 'X=2\nY="has space"\n');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual((await read()).rows.map(v => [v.key, v.value]), [["X", "2"], ["Y", "has space"]]);
    await M.deleteEnvVar('X',file,{...opts,expected:await read(),line:0});
    assert.deepEqual((await read()).rows.map(v => v.key), ["Y"]);
    const snapshot = await read();
    const other = path.join(root,'.env');
    fs.renameSync(file,other); fs.symlinkSync(other,file);
    await assert.rejects(M.saveEnvVars({X:'3'},file,{...opts,expected:snapshot}));
    assert.equal(fs.readFileSync(other,'utf8'),'Y="has space"\n');
    fs.unlinkSync(file); fs.mkdirSync(file);
    await assert.rejects(read());
  });
}

function mkdirHome() { return fs.mkdtempSync(path.join(tmp, 'home-')); }

test("shim backend was exercised and never hit a non-allow-listed method", () => {
  assert.ok(calls.length > 10);
  assert.ok(calls.every(fn => fn in BRIDGE), [...new Set(calls)].join(","));
});
