import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  USAGE_READER, usagePaths, usageWindow, parseUsageLog, summarizeUsage,
  costText, rateKey, threshold, dailyAlert,
} from "../src/panels/usage-data.mjs";

process.env.TZ = "America/Denver";
const now = new Date("2025-03-10T05:50:00Z"); // 23:50 local, after the spring DST change
const keys = ["2025-03-09", "2025-03-08", "2025-03-07"];
const base = { day: keys[0], provider: "p", model: "m", calls: 1, input: 30, output: 10, read: 50, write: 20, kind: "unknown" };

test("profile overrides take precedence over platform-specific Hermes data roots", () => {
  assert.equal(usagePaths("/home/me", "darwin", {}).db, "/home/me/.hermes/state.db");
  assert.equal(usagePaths("/home/me", "linux", { HERMES_HOME: "~/alt profile" }).log, "/home/me/alt profile/logs/agent.log");
  assert.equal(usagePaths("C:\\Users\\Me", "win32", { LOCALAPPDATA: "D:\\Local", HERMES_DATA_DIR_SUFFIX: "-dev" }).db, "D:/Local/hermes-dev/state.db");
  assert.equal(usagePaths("C:/Users/Me", "win32", { HERMES_HOME: "D:\\Profiles\\Two" }).log, "D:/Profiles/Two/logs/agent.log");
});

test("local calendar windows span DST and roll over on local rather than UTC midnight", () => {
  const range = usageWindow(3, now);
  assert.deepEqual(range.keys, keys);
  assert.equal(range.since, Date.parse("2025-03-07T07:00:00Z") / 1000);
  assert.deepEqual(usageWindow(2, new Date("2025-11-03T06:59:00Z")).keys, ["2025-11-02", "2025-11-01"]);
  assert.deepEqual(usageWindow(2, new Date("2025-01-01T07:01:00Z")).keys, ["2025-01-01", "2024-12-31"]);
});

test("Hermes log fallback handles real cache/write suffixes, missing counters and local timestamps", () => {
  const line = "INFO [session] agent.conversation_loop: API call #3: model=org/model provider=nous in=120 out=7 total=127 latency=0.2s";
  const data = [
    `2025-03-09 19:32:08,549 ${line} cache=85/120 (71%) write=20 id=response upstream=Test Co`,
    `2025-03-10T04:30:00.123Z ${line}`,
    `2025-03-09 19:33:01,000 ${line.replace("in=120 out=7", "in=? out=?")} usage=unavailable`,
    `2025-02-30 19:32:08,549 ${line}`,
    `2025-03-09 19:32:08,549 ${line.replace("agent.conversation_loop", "other.logger")}`,
    `2025-03-09 19:32:08,549 ${line.replace("in=120", "in=-5")}`,
    `2025-03-09 19:32:08,549 ${line} cache=999/120`,
    `2025-03-09 23:59:08,549 ${line}`,
    "unrelated content",
  ].join("\n");
  const { rows, skipped } = parseUsageLog(data, now);
  assert.equal(skipped, 3);
  const report = summarizeUsage(rows, keys);
  assert.equal(report.today.calls, 2);
  assert.equal(report.total.tokens, 254); // log 'in' already includes both cache buckets
  assert.equal(report.total.input, 135);
  assert.equal(report.total.read, 85);
  assert.equal(report.total.write, 20);
  assert.equal(report.models[0].model, "org/model");
  assert.equal(report.models[0].provider, "nous");
  assert.equal(costText(report.today), "—");
});

test("reports pad missing days, group the same model by provider and never invent prices", () => {
  const report = summarizeUsage([
    base, { ...base, day: keys[2], provider: "second", kind: "included", amount: 0 },
    { ...base, day: "2025-02-01", amount: 10, kind: "actual" },
  ], keys, { default: { input: 3, output: 15 } });
  assert.deepEqual(report.days.map(d => d.tokens), [110, 0, 110]);
  assert.equal(report.models.length, 2);
  assert.equal(costText(report.days[2]), "Included");
  assert.equal(costText(report.today), "—");
  assert.equal(report.total.unknown, 1);
  assert.equal(report.total.amount, 0);
  assert.equal(dailyAlert(report.today, 1, 2), "");
  assert.equal(summarizeUsage([], keys).models.length, 0);
});

test("explicit manual estimates require a valid rate per used bucket; recorded amounts win", () => {
  const key = rateKey(base);
  const rates = { [key]: { input: 1, output: 3, read: 0.1, write: 2 } };
  const usage = summarizeUsage([base, { ...base, amount: 2, kind: "actual" }], keys, rates);
  assert.equal(usage.today.amount, 2.000105);
  assert.equal(usage.today.estimated, true);
  assert.equal(usage.today.unknown, 0);
  for (const read of ["", null, -2, Infinity]) {
    const bad = { [key]: { ...rates[key], read } };
    assert.equal(costText(summarizeUsage([base], keys, bad).total), "—");
  }
  assert.match(costText(summarizeUsage([{ ...base, kind: "estimated", amount: 0.000001 }], keys).total), /<\$0\.0001/);
});

test("partial costs are identified and budgets are finite, non-negative and optional", () => {
  const today = summarizeUsage([base, { ...base, amount: 3, kind: "actual" }], keys).today;
  assert.match(costText(today), /partial/i);
  assert.equal(dailyAlert(today, 3, 5), "warn");
  assert.equal(dailyAlert(today, 3, 3), "limit");
  assert.equal(dailyAlert(today, 0, 0), "");
  assert.equal(threshold("0.45"), 0.45);
  for (const v of ["", null, -1, Infinity, "not-a-number"]) assert.equal(threshold(v), 0);
});

const python = ["python3", "python"].find(bin => spawnSync(bin, ["-I", "-S", "-c", "import sqlite3"]).status === 0);
function fixture(t, statements) {
  const home = mkdtempSync(join(tmpdir(), "usage #"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const db = join(home, "state.db");
  function run(script, ...args) {
    return spawnSync(python, ["-I", "-S", "-c", script, db, ...args], {
      encoding: "utf8", env: { ...process.env, HOME: home, HERMES_HOME: home }, cwd: home,
    });
  }
  if (statements) {
    const seed = run("import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.commit()", statements);
    assert.equal(seed.status, 0, seed.stderr);
  }
  return { db, read: () => run(USAGE_READER, String(usageWindow(3, now).since), String(+now / 1000)) };
}
const needsPython = { skip: !python && "Python 3 with sqlite3 unavailable" };
const ts = Math.floor(+now / 1000) - 60;

test("state.db keeps included estimates separate from charges and unpriced tokens on the same day", needsPython, t => {
  const { read } = fixture(t, `
    CREATE TABLE sessions(id TEXT, started_at REAL, model TEXT, billing_provider TEXT, input_tokens INTEGER,
      output_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT);
    INSERT INTO sessions VALUES
      ('plan',${ts},'demo','openai-codex',1000000,0,12,0,'included'),
      ('default',${ts},'demo','openai-codex',1000000,0,0,0,'included'),
      ('charged',${ts},'demo','openai-codex',1000000,0,12,3,'included'),
      ('legacy',${ts},'other',' OpenAI-Codex ',1000000,0,0,0,NULL);
  `);
  const result = read();
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout);
  const plan = rows.find(r => r.amount === 12);
  assert.equal(plan.kind, 'included');
  const { today } = summarizeUsage([plan], keys);
  assert.equal(costText(today), 'Included');
  assert.equal(today.amount, 0);
  assert.equal(today.equivalent, 12);
  assert.equal(dailyAlert(today, 1, 10), '');
  const rates = Object.fromEntries(rows.map(r => [rateKey(r), { input: 2 }]));
  const report = summarizeUsage(rows, keys, {}, rates);
  assert.equal(costText(report.today), '$3.00');
  assert.equal(report.today.equivalent, 16);
  assert.equal(dailyAlert(report.today, 3, 10), 'warn');
});

test("read-only Hermes query splits switched models, adds auxiliary usage once and keeps legacy sessions", needsPython, t => {
  const { db, read } = fixture(t, `
    CREATE TABLE sessions(id TEXT, started_at REAL, model TEXT, billing_provider TEXT, input_tokens INTEGER,
      output_tokens INTEGER, api_call_count INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT, title TEXT);
    CREATE TABLE session_model_usage(session_id TEXT, model TEXT, billing_provider TEXT, task TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      reasoning_tokens INTEGER, api_call_count INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT);
    INSERT INTO sessions VALUES('skip-me',${ts},'last','p',120,24,3,2,NULL,'estimated','private title'),
      ('legacy',${ts},'old','q',1,3,1,1.25,NULL,'estimated','private title'),
      ('future',${ts + 3600},'later','q',10,8,1,4,NULL,'estimated','private title'),
      ('empty',${ts},'idle','q',0,0,0,0,NULL,NULL,'private title');
    INSERT INTO session_model_usage VALUES ('skip-me','first','p','',100,20,50,15,10,2,2,1.5,'actual'),
      ('skip-me','last','p','',20,4,60,0,0,1,0,0,'included'),
      ('skip-me','helper','p','vision',10,1,5,0,0,1,0,0,'unknown');
  `);
  const before = readFileSync(db);
  const result = read();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(db), before);
  assert.doesNotMatch(result.stdout, /skip-me|private title|future|idle/);
  const report = summarizeUsage(JSON.parse(result.stdout), keys);
  assert.equal(report.models.length, 4);
  assert.equal(report.today.calls, 5);
  assert.equal(report.today.tokens, 289);
  assert.equal(report.today.amount, 2.75);
  assert.equal(report.today.unknown, 1);
  assert.equal(report.today.auxCalls, 1);
  assert.equal(costText(report.models.find(m => m.model === "last")), "Included");
});

test("pre-model-table state databases retain token counts without fabricated costs or API counts", needsPython, t => {
  const { read } = fixture(t, `CREATE TABLE sessions(id TEXT, started_at REAL, model TEXT, input_tokens INTEGER, output_tokens INTEGER);
    INSERT INTO sessions VALUES('one',${ts},'model',7,4);`);
  const result = read();
  assert.equal(result.status, 0, result.stderr);
  const { today } = summarizeUsage(JSON.parse(result.stdout), keys);
  assert.equal(today.tokens, 11);
  assert.equal(today.callsKnown, false);
  assert.equal(costText(today), "—");
});

test("missing database is never created and schema failure differs from a valid empty result", needsPython, t => {
  const missing = fixture(t);
  assert.equal(missing.read().status, 2);
  assert.equal(existsSync(missing.db), false);
  assert.notEqual(fixture(t, "CREATE TABLE other(id TEXT);").read().status, 0);
  const empty = fixture(t, "CREATE TABLE sessions(id TEXT, started_at REAL, model TEXT, input_tokens INTEGER, output_tokens INTEGER);").read();
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), []);
});

test("bridge reader honors the host profile even when /api/env omits HERMES_HOME", needsPython, t => {
  const { db } = fixture(t, `CREATE TABLE sessions(id TEXT, started_at REAL, model TEXT, input_tokens INTEGER, output_tokens INTEGER);
    INSERT INTO sessions VALUES('a',${ts},'profile',100,10);`);
  const host = dirname(db);
  const options = { cwd: host, env: { ...process.env, HOME: host, HERMES_HOME: host }, encoding: "utf8" };
  const read = spawnSync(python, ["-I", "-S", "-c", USAGE_READER, join(host, "wrong.db"), "0", String(+now / 1000)], options);
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout)[0].model, "profile");
  mkdirSync(join(host, "logs"));
  writeFileSync(join(host, "logs", "agent.log"), [
    "private unrelated diagnostic",
    "2025-03-09 20:00:01,041 INFO [private] agent.conversation_loop: API call #1: model=m provider=p in=60 out=10 total=70 latency=1.1s cache=8/60 (13%) write=2 id=private upstream=foo",
  ].join("\n"));
  const log = spawnSync(python, ["-I", "-S", "-c", USAGE_READER, join(host, "wrong.db"), "log"], options);
  assert.equal(log.status, 0, log.stderr);
  assert.doesNotMatch(log.stdout, /private|unrelated|upstream|id=|wrong\.db/);
  const { rows } = parseUsageLog(JSON.parse(log.stdout).text, now);
  assert.deepEqual(rows.map(r => [r.input, r.read, r.write, r.output]), [[50, 8, 2, 10]]);
});
