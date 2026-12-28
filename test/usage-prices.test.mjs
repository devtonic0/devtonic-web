import { test } from "node:test";
import assert from "node:assert/strict";
import { rateKey, summarizeUsage, costText, dailyAlert } from "../src/panels/usage-data.mjs";
import { discoverRates, matchRates } from "../src/panels/usage-prices.mjs";

const keys = ["2026-04-02", "2026-04-01"];
const row = { day: keys[0], provider: "openai", model: "gpt-demo", calls: 1,
  input: 1e6, output: 1e6, read: 1e6, write: 1e6, kind: "unknown" };
const codex = { ...row, provider: "openai-codex", model: "gpt-demo-900k", kind: "included" };
const cost = { input: 2, output: 10, cache_read: 0.5, cache_write: 3 };
const catalog = { openai: { models: { "gpt-demo": { cost } } },
  openrouter: { models: { "openai/gpt-demo": { cost: { input: 7, output: 20 } } } } };

test("look up exact routes and known aliases without crossing providers or guessing missing prices", () => {
  const direct = { ...row, provider: "openai-api", model: "openai/gpt-demo" };
  const routed = { ...direct, provider: "openrouter" };
  const local = { ...direct, provider: "local" };
  const unknown = { ...row, provider: "custom" };
  const suffix = { ...row, model: "gpt-demo-pro" };
  const rates = matchRates([row, direct, routed, local, unknown, suffix, codex], catalog);
  assert.deepEqual(rates[rateKey(row)], { input: 2, output: 10, read: .5, write: 3 });
  assert.deepEqual(rates[rateKey(direct)], rates[rateKey(row)]);
  assert.deepEqual(rates[rateKey(codex)], rates[rateKey(row)]);
  assert.deepEqual(rates[rateKey(routed)], { input: 7, output: 20 });
  for (const entry of [local, unknown, suffix]) assert.equal(rates[rateKey(entry)], undefined);
});

test("use manual fields before catalog rates; recorded totals and explicit zero stay authoritative", () => {
  const rates = matchRates([row], catalog);
  const manual = { [rateKey(row)]: { input: 0, write: 1 } };
  const actual = { ...row, kind: "actual", amount: 2 };
  const estimated = { ...row, kind: "estimated", amount: 0, day: keys[1] };
  const report = summarizeUsage([row, actual, estimated], keys, manual, rates);
  assert.equal(report.total.amount, 13.5);
  assert.equal(report.today.amount, 13.5);
  assert.equal(report.days[1].amount, 0);
  assert.equal(report.models[0].amount, 13.5);
  assert.equal(report.total.unknown, 0);
  assert.equal(dailyAlert(report.today, 3, 13), "limit");
  assert.equal(summarizeUsage([row], keys, {}, rates).total.amount, 15.5);
  assert.deepEqual(rates[rateKey(row)], { input: 2, output: 10, read: .5, write: 3 });
});

test("counts saved as unit prices cannot inflate a plan equivalent or trigger alerts", () => {
  const usage = { ...codex, input: 2e6, output: 1e6, read: 100e6, write: 0 };
  const key = rateKey(usage);
  const manual = { [key]: { input: 2e6, output: 1e6, read: 100e6 } };
  const rates = matchRates([usage], catalog);
  assert.equal(summarizeUsage([usage], keys, manual).total.equivalent, null);
  const report = summarizeUsage([usage], keys, manual, rates);
  for (const stats of [report.total, report.today, report.models[0]]) {
    assert.equal(stats.equivalent, 64);
    assert.equal(stats.missingEquivalent, false);
    assert.equal(costText(stats), "Included");
    assert.equal(dailyAlert(stats, 1, 2), "");
  }
  assert.equal(manual[key].read, 100e6); // Calculating must not edit settings.
});

test("only invalid overrides fall back; the price limit is not a cap on charges or budgets", () => {
  const key = rateKey(row);
  const manual = { [key]: { input: 0, output: 10000, read: 10001, write: 1 } };
  const recorded = { ...row, kind: "actual", amount: 25000 };
  const { total } = summarizeUsage([row, recorded], keys, manual, matchRates([row], catalog));
  assert.equal(total.amount, 35001.5);
  assert.equal(dailyAlert(total, 35000, 40000), "warn");
  const missing = summarizeUsage([row, recorded], keys, manual).total;
  assert.equal(missing.amount, 25000);
  assert.equal(missing.unknown, 1);
});

test("subscription equivalents are separate from charges and alerts, including legacy Codex rows", () => {
  const rates = matchRates([codex], catalog);
  const legacy = { ...codex, kind: "unknown", day: keys[1] };
  const report = summarizeUsage([codex, legacy], keys, {}, rates);
  assert.equal(costText(report.total), "Included");
  assert.equal(report.total.amount, 0);
  assert.equal(report.total.equivalent, 31);
  assert.equal(report.models[0].equivalent, 31);
  assert.equal(report.today.equivalent, 15.5);
  assert.equal(dailyAlert(report.today, 1, 3), "");
  assert.equal(summarizeUsage([{ ...codex, kind: "actual", amount: 4 }], keys, {}, rates).total.amount, 4);
});

test("billing recognizes the same normalized Codex route as lookup, without hiding actual charges", () => {
  const route = { ...codex, provider: " OpenAI-Codex " };
  const rates = matchRates([route], catalog);
  for (const [kind, amount, equivalent] of [["unknown", 0, 15.5], ["estimated", 0, 15.5], ["estimated", 12, 12]]) {
    const { today } = summarizeUsage([{ ...route, kind, amount }], keys, {}, rates);
    assert.equal(costText(today), "Included");
    assert.equal(today.equivalent, equivalent);
    assert.equal(dailyAlert(today, 1, 10), "");
  }
  const { today } = summarizeUsage([{ ...route, kind: "actual", amount: 4 }], keys, {}, rates);
  assert.equal(today.amount, 4);
  assert.equal(today.equivalent, null);
  assert.equal(dailyAlert(today, 1, 3), "limit");
});

test("missing and invalid buckets remain unpriced, not free, even in mixed totals", () => {
  for (const cache_read of [null, "", false, -1, Infinity, undefined, "0.1"]) {
    const rates = matchRates([row], { openai: { models: { "gpt-demo": { cost: { ...cost, cache_read } } } } });
    const report = summarizeUsage([row, { ...row, kind: "actual", amount: 1 }], keys, {}, rates);
    assert.equal(report.total.unknown, 1);
    assert.equal(costText(report.total), "$1.00 partial");
  }
  assert.deepEqual(matchRates([row], {}), {});
});

test("price discovery fetches a fixed public catalog, never usage or credentials; failures do not yield zeroes", async () => {
  const requests = [];
  const fetchCatalog = async (url, opts) => {
    requests.push([url, opts]);
    return Response.json(catalog);
  };
  const rates = await discoverRates([row, codex], fetchCatalog);
  assert.equal(rates[rateKey(codex)].read, .5);
  assert.equal(requests.length, 1);
  const [[url, opts]] = requests;
  assert.equal(url, "https://models.dev/api.json");
  assert.equal(opts.credentials, "omit");
  assert.equal(opts.referrerPolicy, "no-referrer");
  assert.equal(opts.redirect, "error");
  assert.ok(opts.signal);
  assert.doesNotMatch(JSON.stringify(requests), /gpt-demo|codex|Authorization/i);
  await assert.rejects(discoverRates([row], async () => new Response("unavailable", { status: 503 })));
  await assert.rejects(discoverRates([row], async () => Response.json({ error: "not a catalog" })));
});
