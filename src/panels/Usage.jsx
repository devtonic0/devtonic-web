import React, { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { bus, loadSettings, saveSettings } from "../store.js";
import {
  USAGE_READER, buckets, costText, dailyAlert, equivalentText, parseUsageLog, summarizeUsage,
  MAX_MANUAL_RATE, threshold, usagePaths, usageWindow, validManualRate,
} from "./usage-data.mjs";
import { discoverRates } from "./usage-prices.mjs";
import "./usage.css";

const { execFile } = window.require("child_process");
const paths = usagePaths(window.require("os").homedir(), window.process.platform, window.process.env);
const executables = window.process.platform === "win32" ? [["py", "-3"], ["python"], ["python3"]] : [["python3"], ["python"]];
const count = n => n.toLocaleString();
const calls = stats => stats.callsKnown ? count(stats.calls) : stats.calls ? `${count(stats.calls)}+` : "—";

// Use the authenticated async bridge on web, not a new endpoint, a shell, or
// a direct DB download. Neither Python diagnostics nor launch args reach the UI.
async function query(args) {
  for (const [bin, ...prefix] of executables) {
    try {
      const json = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), 10000);
        execFile(bin, [...prefix, "-I", "-S", "-c", USAGE_READER, paths.db, ...args],
          { timeout: 8000, maxBuffer: 4e6, windowsHide: true }, (error, stdout) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve(stdout);
          });
      });
      return JSON.parse(json);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw Object.assign(new Error(), { code: "ENOENT" });
}

async function readUsage(now) {
  const range = usageWindow(30, now);
  let reason;
  try {
    const rows = await query([String(range.since), String(+now / 1000)]);
    if (!Array.isArray(rows)) throw new Error();
    return { rows, now, keys: range.keys, source: "Hermes state.db" };
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Python 3 with SQLite is required on the Hermes host. Check its PATH, then refresh.");
    reason = error.code === 2 ? "No state.db found." : error.code === 3 ? "Unrecognized state.db schema." : "Could not read state.db.";
  }
  // Never mix calls from agent.log with database totals. The same call may
  // appear in both, and only the database carries trustworthy cost metadata.
  try {
    const { text, clipped } = await query(["log"]);
    const { rows, skipped } = parseUsageLog(text, now);
    return { rows, now, keys: range.keys, source: "Recent agent.log", reason, clipped, skipped };
  } catch (error) {
    const tail = error.code === 2 ? "No agent.log found." : "Could not read recent agent.log entries.";
    throw new Error(`${reason} ${tail} Check the Hermes profile and host permissions, then refresh.`);
  }
}

function ModelUsage({ model, rates, found, onRate }) {
  const invalid = Object.values(rates ?? {}).some(value => !validManualRate(value));
  return (
    <article className="du-model">
      <div className="du-line"><strong>{model.model}</strong><b>{costText(model)}</b></div>
      <div className="du-note">{model.provider} · {calls(model)} calls · {count(model.tokens)} tokens</div>
      {model.included && <div className="du-note">Included usage · API equivalent {equivalentText(model)}</div>}
      <div className="du-breakdown">
        {Object.entries(buckets).map(([field, label]) => <span key={field}>{label} <b>{count(model[field])}</b></span>)}
      </div>
      {model.needsRates && invalid && <p className="du-message warn du-invalid-rate" role="status">
        Invalid manual prices ignored. Choose Find prices for listed rates or enter USD per million tokens, not counts.
      </p>}
      {model.needsRates && rates && <button className="du-reset" onClick={() => onRate(model.key, {})}>Reset manual rates</button>}
      {model.needsRates && <details>
        <summary>{rates ? "Edit manual prices" : found ? "View or override rates" : "Set rates manually"}</summary>
        <p className="du-note">Enter prices in USD per million tokens, not token counts. Blank uses the listed rate. Recorded amounts take precedence.</p>
        <form className="du-fields" key={JSON.stringify(rates)} autoComplete="off" onSubmit={event => {
          event.preventDefault();
          const values = {};
          for (const [field, value] of new FormData(event.currentTarget)) {
            if (value !== "") values[field] = Number(value);
          }
          onRate(model.key, values);
        }}>
          {Object.entries(buckets).map(([field, label]) => <label key={field}>{label} ($/1M)
            <input type="number" name={field} min="0" max={MAX_MANUAL_RATE} step="any" placeholder={found?.[field] ?? "—"}
              defaultValue={validManualRate(rates?.[field]) ? rates[field] : ""} />
            {found?.[field] != null && <span>Listed: ${found[field]}</span>}
          </label>)}
          <button>Apply rates</button>
        </form>
      </details>}
    </article>
  );
}

export default function Usage() {
  const panel = useRef(null);
  const [settings, setSettings] = useState(() => {
    const s = loadSettings();
    // Legacy prices contained speculative defaults, even after an unrelated edit.
    return { usageWarn: threshold(s.usageWarn ?? 10), usageLimit: threshold(s.usageLimit ?? 25),
      usageRates: s.usageRates ?? {}, usageCatalog: s.usageCatalog };
  });
  const [period, setPeriod] = useState(7);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [finding, setFinding] = useState(false);
  const [lookupError, setLookupError] = useState("");
  const lookup = useRef(0);

  // rc-dock can reuse a closed tab's React tree on immediate reopen. Invalidate
  // the request on close, not on a pane move or a switch to another tab.
  useEffect(() => bus.on('tab-closed', id => {
    if (id !== 'usage') return;
    lookup.current++;
    setFinding(false);
  }), []);

  useEffect(() => {
    let live = true, pending = false;
    async function load() {
      if (pending || !live) return;
      pending = true;
      setBusy(true);
      try {
        const next = await readUsage(new Date());
        if (live) { setData(next); setError(""); }
      } catch (e) {
        if (live) { setData(null); setError(e.message); }
      } finally {
        pending = false;
        if (live) setBusy(false);
      }
    }
    load();
    const timer = setInterval(() => {
      if (!document.hidden && panel.current?.getClientRects().length) load();
    }, 60000);
    return () => { live = false; clearInterval(timer); };
  }, [refresh]);

  function save(patch) {
    try {
      saveSettings(patch);
      setSettings(prev => ({ ...prev, ...patch }));
      setSaveError("");
    } catch { setSaveError("Could not save usage preferences. Check write access."); }
  }
  function setRate(key, values) {
    const next = { ...settings.usageRates };
    if (Object.keys(values).length) next[key] = values;
    else delete next[key];
    save({ usageRates: next });
  }

  async function findPrices() {
    const version = ++lookup.current;
    const current = () => panel.current && version === lookup.current;
    setFinding(true);
    setLookupError("");
    try {
      // Match all 30 days once, so switching the visible range is local.
      const rates = await discoverRates(data.rows);
      if (!current()) return;
      if (!Object.keys(rates).length) {
        setLookupError("No matching list prices. Previous rates kept. Set missing rates by model below.");
      } else {
        save({ usageCatalog: { rates, updated: Date.now() } });
      }
    } catch {
      if (current()) setLookupError("Could not load prices from models.dev. Previous rates kept. Retry or set rates manually.");
    } finally { if (current()) setFinding(false); }
  }

  const catalog = settings.usageCatalog;
  const report = useMemo(() => data && summarizeUsage(data.rows, data.keys.slice(0, period), settings.usageRates, catalog?.rates),
    [data, period, settings.usageRates, catalog]);
  const { usageWarn, usageLimit } = settings;
  const alert = report && dailyAlert(report.today, usageWarn, usageLimit);
  const peak = report ? Math.max(1, ...report.days.map(d => d.tokens)) : 1;
  const total = report?.total;

  return (
    <div ref={panel} className="panel-body dt-usage">
      <div className="du-scroll">
        <div className="du-line">
          <h2>Hermes usage</h2>
          <div className="du-actions">
            <button className="du-find" disabled={finding || !data?.rows.length} onClick={findPrices}
              title="Download the public models.dev catalog and recalculate locally. No usage data is sent.">
              {finding ? "Finding prices…" : "Find prices"}
            </button>
            <select aria-label="Usage period" value={period} onChange={e => setPeriod(Number(e.target.value))}>
              {[1, 7, 14, 30].map(n => <option key={n} value={n}>{n === 1 ? "Today" : `Last ${n} days`}</option>)}
            </select>
            <button title="Refresh usage" aria-label="Refresh usage" disabled={busy} onClick={() => setRefresh(v => v + 1)}><RefreshCw size={14} /></button>
          </div>
        </div>
        <div className="du-note" role="status">{busy ? "Reading usage…" : data && `${data.source} · Updated ${data.now.toLocaleTimeString()}`}</div>
        {error && <p className="du-message" role="alert">{error}</p>}
        {saveError && <p className="du-message" role="alert">{saveError}</p>}
        {lookupError && <p className="du-message" role="alert">{lookupError}</p>}
        {report && <>
          {data.reason ? <p className="du-message">{data.reason} Showing only logged calls{data.clipped ? " from the last 2 MB" : ""}, by local call date. Totals may be incomplete.{data.skipped > 0 && ` ${data.skipped} entries lacked valid counts.`}</p>
            : <div className="du-note">All projects · Local session start date · Includes auxiliary calls</div>}
          {alert && <p className={`du-message ${alert}`} role="alert">Daily {alert === "limit" ? "limit" : "warning"} reached · {costText(report.today)} today. Alerts don’t stop calls.</p>}
          {!report.models.length ? <p className="du-message">No recorded usage {period === 1 ? "today" : `in the last ${period} days`}. {period < 30 ? "Try a longer period or refresh after a call." : "Refresh after a Hermes call."}</p> : <>
            <div className="du-metrics">
              <div><span>Total tokens</span><b>{count(total.tokens)}</b></div>
              <div><span>API calls</span><b>{calls(total)}</b></div>
              <div><span>Cost · USD</span><b>{costText(total)}</b></div>
              {total.included && <div className="du-equivalent"><span>Included · API equivalent</span><b>{equivalentText(total)}</b></div>}
            </div>
            {total.needsRates && <div className="du-note" role="status">
              {catalog?.updated ? `models.dev · ${new Date(catalog.updated).toLocaleString()} · Base token prices, not historical or tiered rates.`
                : "Find prices downloads the public models.dev catalog. Matching and calculations stay on this device."}
              {total.included && " Subscription equivalents are for comparison only and excluded from costs and alerts."}
            </div>}
            <div className="du-breakdown">
              {Object.entries(buckets).map(([field, label]) => <span key={field}>{label} <b>{count(total[field])}</b></span>)}
            </div>
            {(total.unknown > 0 || total.missingEquivalent) && <p className="du-note">Some rates are missing. Find prices or set rates by model below. Unknown amounts are excluded, not counted as free.</p>}
            {total.estimated && <p className="du-note">≈ includes estimates, not a provider invoice.</p>}
            {!total.callsKnown && <p className="du-note">Call counts are unavailable for some older sessions.</p>}
            {period > 1 && <>
              <h3>Daily tokens</h3>
              <div className="du-days">{report.days.map((d, index) => (
                <div className="du-day" key={d.day} title={`${d.day} · ${calls(d)} calls · ${count(d.tokens)} tokens`}>
                  <span>{index ? d.day.slice(5) : "Today"}</span>
                  <div aria-hidden="true"><i style={{ width: `${100 * d.tokens / peak}%` }} /></div>
                  <b>{count(d.tokens)}</b><span>{costText(d)}</span>
                </div>
              ))}</div>
            </>}
            <h3>By model · {period === 1 ? "today" : `${period} days`}</h3>
            {report.models.map(model => <ModelUsage key={model.key} model={model} rates={settings.usageRates[model.key]} found={catalog?.rates?.[model.key]} onRate={setRate} />)}
          </>}
          <details className="du-budget">
            <summary>Daily alerts · {costText(report.today)} today</summary>
            <p className="du-note">Visual alerts only, based on known USD amounts. Enter 0 to disable a threshold.</p>
            <form className="du-fields" onSubmit={event => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              save({ usageWarn: threshold(form.get("warn")), usageLimit: threshold(form.get("limit")) });
            }}>
              <label>Warn at $<input type="number" name="warn" min="0" step="any" required defaultValue={usageWarn} /></label>
              <label>Limit at $<input type="number" name="limit" min="0" step="any" required defaultValue={usageLimit} /></label>
              <button>Save alerts</button>
            </form>
          </details>
        </>}
      </div>
    </div>
  );
}
