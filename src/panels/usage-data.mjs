// Fixed argv-only reader: the Electron and browser bridges both expose execFile.
// The database stays on its host. Return only daily accounting aggregates, never
// transcripts, session IDs, base URLs or profile settings. Mirrors Hermes'
// persistence/sqlite/conversation/usage_analytics.py (session-start calendar day).
export const USAGE_READER = String.raw`
import json, math, os, re, sqlite3, sys
from pathlib import Path

# Resolve this on the host. The browser intentionally cannot see HERMES_HOME.
custom = os.environ.get('HERMES_HOME', '').strip()
suffix = os.environ.get('HERMES_DATA_DIR_SUFFIX', '')
if custom:
    root = Path(os.path.expandvars(custom)).expanduser()
elif sys.platform == 'win32':
    root = Path(os.environ.get('LOCALAPPDATA') or Path.home() / 'AppData' / 'Local') / ('hermes' + suffix)
else:
    root = Path(sys.argv[1]).parent if not suffix else Path.home() / ('.hermes' + suffix)
if sys.argv[2] == 'log':
    # Narrow fallback: only return counters, never diagnostics or session/request IDs.
    path = root / 'logs' / 'agent.log'
    if not path.is_file():
        sys.exit(2)
    with path.open('rb') as f:
        start = max(0, f.seek(0, 2) - 2_000_000)
        f.seek(start)
        lines = f.read(2_000_000).decode('utf-8', 'replace').splitlines()
    pattern = re.compile(r'^(\d{4}-\d\d-\d\d[ T]\S+ INFO)(?: \[[^\]]*\])? ((?:agent\.)?(?:conversation_loop|turn_usage): API call #\d+: model=\S+ provider=\S+ in=\S+ out=\S+)')
    kept = []
    for line in lines:
        match = pattern.match(line)
        if match:
            cache = re.findall(r'\b(?:cache=\d+/\d+|write=\d+)\b', line[match.end():])
            kept.append(' '.join([*match.groups(), *cache]))
    print(json.dumps(dict(text='\n'.join(kept), clipped=bool(start))))
    sys.exit(0)

path = root / 'state.db'
if not path.is_file():
    sys.exit(2)
db = sqlite3.connect(path.absolute().as_uri() + '?mode=ro', uri=True, timeout=2)
db.execute('PRAGMA query_only=ON')
db.execute('PRAGMA trusted_schema=OFF')
db.execute('BEGIN')
session = {r[1] for r in db.execute('PRAGMA table_info(sessions)')}
route = {r[1] for r in db.execute('PRAGMA table_info(session_model_usage)')}
if not {'id', 'started_at', 'input_tokens', 'output_tokens'} <= session:
    sys.exit(3)

# Use the original model/provider for each charge, including auxiliary calls.
# A pre-migration session without main route rows still owns its main counters.
columns = ('model', 'billing_provider', 'input_tokens', 'output_tokens', 'cache_read_tokens',
           'cache_write_tokens', 'api_call_count', 'estimated_cost_usd', 'actual_cost_usd', 'cost_status')
def projection(alias, available):
    return ','.join(alias + '.' + c if c in available else 'NULL' for c in columns)
start = "SELECT date(s.started_at,'unixepoch','localtime'),"
period = ' WHERE s.started_at BETWEEN ?1 AND ?2'
query = start + projection('s', session) + ',0 FROM sessions s' + period
if {'session_id', 'input_tokens', 'output_tokens'} <= route:
    has_task = 'task' in route
    main = " AND coalesce(u.task,'')=''" if has_task else ''
    aux = ",coalesce(u.task,'')<>''" if has_task else ',0'
    query += ' AND NOT EXISTS (SELECT 1 FROM session_model_usage u WHERE u.session_id=s.id' + main + ')'
    query += ' UNION ALL ' + start + projection('u', route) + aux
    query += ' FROM sessions s JOIN session_model_usage u ON u.session_id=s.id' + period

# A zero default in the route table does not mean a free request.
groups = {}
for day, model, provider, inp, out, read, write, calls, estimate, actual, status, aux in db.execute(query, tuple(map(float, sys.argv[2:4]))):
    if not day or not any((inp, out, read, write, calls, actual, estimate)):
        continue
    kind, amount = 'unknown', 0
    if actual is not None and (actual > 0 or status == 'actual'):
        kind, amount = 'actual', actual
    elif status == 'included':
        kind = 'included'
        if estimate is not None and 0 < estimate < math.inf:
            amount = estimate
    elif estimate is not None and (estimate > 0 or status == 'estimated'):
        kind, amount = 'estimated', estimate
    if not math.isfinite(amount) or amount < 0:
        kind, amount = 'unknown', 0
    # Keep tokens needing a rate separate from recorded equivalents on the same day.
    key = day, model, provider, kind, aux, calls is None, amount > 0
    if key not in groups:
        groups[key] = dict(day=day, model=model, provider=provider, kind=kind, amount=0,
                           aux=bool(aux), calls=None if calls is None else 0, input=0, output=0, read=0, write=0)
    row = groups[key]
    row['amount'] += amount
    for name, value in (('calls', calls), ('input', inp), ('output', out), ('read', read), ('write', write)):
        if value is not None and value > 0:
            row[name] += int(value)
db.close()
print(json.dumps(list(groups.values()), allow_nan=False))
`;

export function usagePaths(home, platform, env) {
  const win = platform === "win32";
  const suffix = env.HERMES_DATA_DIR_SUFFIX || "";
  const base = win ? `${env.LOCALAPPDATA || `${home}/AppData/Local`}/hermes` : `${home}/.hermes`;
  const custom = env.HERMES_HOME?.trim().replace(/^~(?=[\\/]|$)/, () => home);
  const root = (custom || base + suffix).replace(/\\/g, "/").replace(/\/+$/, "");
  return { db: `${root}/state.db`, log: `${root}/logs/agent.log` };
}

const two = value => String(value).padStart(2, "0");
const dayKey = date => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;

export function usageWindow(days, now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  const keys = [dayKey(date)];
  while (keys.length < days) {
    date.setDate(date.getDate() - 1);
    keys.push(dayKey(date));
  }
  return { keys, since: date.getTime() / 1000 };
}

// agent/turn_usage.py still logs through agent.conversation_loop. The log's
// `in` is the ENTIRE prompt; DB input_tokens excludes cache reads and writes.
const callLine = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)\s+INFO(?:\s+\[[^\]]*\])?\s+(?:agent\.)?(?:conversation_loop|turn_usage): API call #\d+: model=(\S+) provider=(\S+) in=(\S+) out=(\S+)(.*)$/;
const validCount = n => Number.isSafeInteger(n) && n >= 0;
export function parseUsageLog(text, now) {
  const rows = [];
  let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(callLine);
    if (!match) continue;
    const [, date, time, model, provider, rawIn, rawOut, suffix] = match;
    const stamp = new Date(`${date}T${time.replace(",", ".")}`);
    if (!Number.isFinite(+stamp) || stamp > now || dayKey(new Date(`${date}T12:00:00`)) !== date) continue;
    const read = Number(suffix.match(/\bcache=(\d+)\//)?.[1] || 0);
    const write = Number(suffix.match(/\bwrite=(\d+)\b/)?.[1] || 0);
    const input = Number(rawIn) - read - write;
    const output = Number(rawOut);
    if (![Number(rawIn), input, output, read, write].every(validCount)) { skipped++; continue; }
    rows.push({ day: dayKey(stamp), model, provider, input, output, read, write, calls: 1, kind: "unknown" });
  }
  return { rows, skipped };
}

export const billingRoute = provider => provider?.trim().toLowerCase();
export const rateKey = ({ provider, model }) => JSON.stringify([provider, model]);
export const buckets = { input: "Fresh input", output: "Output", read: "Cache read", write: "Cache write" };
const validMoney = value => Number.isFinite(value) && value >= 0;

// Guard manual USD/1M entries (including older settings), not recorded USD,
// published prices or budgets. $10,000 per million is one cent per token.
export const MAX_MANUAL_RATE = 10_000;
export const validManualRate = value => validMoney(value) && value <= MAX_MANUAL_RATE;

function estimateCost(row, manual, listed) {
  let amount = 0;
  for (const field of Object.keys(buckets)) {
    if (!row[field]) continue;
    const rate = validManualRate(manual?.[field]) ? manual[field] : listed?.[field];
    if (!validMoney(rate)) return null;
    amount += row[field] * rate / 1e6;
  }
  return validMoney(amount) && row.input + row.output + row.read + row.write > 0 ? amount : null;
}

function empty() {
  return { input: 0, output: 0, read: 0, write: 0, tokens: 0, calls: 0, callsKnown: true, auxCalls: 0,
    amount: 0, unknown: 0, paid: false, included: false, estimated: false, needsRates: false,
    equivalent: null, missingEquivalent: false };
}

export function summarizeUsage(rows, keys, rates = {}, catalog = {}) {
  const days = keys.map(day => ({ day, ...empty() }));
  const byDay = new Map(days.map(day => [day.day, day]));
  const models = new Map();
  const total = empty();
  for (const row of rows) {
    const day = byDay.get(row.day);
    if (!day) continue;
    const model = row.model || "Unknown model";
    const provider = row.provider || "Unknown provider";
    const key = rateKey({ provider, model });
    if (!models.has(key)) models.set(key, { key, model, provider, ...empty() });
    const actual = row.kind === "actual" && validMoney(row.amount);
    // Legacy Codex rows can lack a status. Only actual charges count as spend.
    const included = !actual && (row.kind === "included" || billingRoute(provider) === "openai-codex");
    // A zero subscription estimate is a default, not a recorded API equivalent.
    const estimate = row.kind === "estimated" || row.kind === "included";
    const recorded = actual || (estimate && validMoney(row.amount) && (!included || row.amount > 0));
    const amount = recorded ? row.amount : estimateCost(row, rates?.[key], catalog?.[key]);
    for (const stats of [day, total, models.get(key)]) {
      for (const field of Object.keys(buckets)) stats[field] += row[field];
      stats.tokens += row.input + row.output + row.read + row.write;
      if (validCount(row.calls)) {
        stats.calls += row.calls;
        if (row.aux) stats.auxCalls += row.calls;
      } else stats.callsKnown = false;
      stats.needsRates ||= !recorded;
      if (included) {
        stats.included = true;
        if (amount === null) stats.missingEquivalent = true;
        else stats.equivalent = (stats.equivalent ?? 0) + amount;
      } else if (amount === null) stats.unknown++;
      else {
        stats.paid = true;
        stats.amount += amount;
        stats.estimated ||= !recorded || row.kind === "estimated";
      }
    }
  }
  return { total, today: days[0], days, models: [...models.values()].sort((a, b) => b.tokens - a.tokens) };
}

function usd(n) {
  return n > 0 && n < 0.0001 ? "<$0.0001" : `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
}

export function costText(stats) {
  if (!stats.paid) return stats.included && !stats.unknown ? "Included" : "—";
  return `${stats.estimated ? "≈" : ""}${usd(stats.amount)}${stats.unknown ? " partial" : ""}`;
}

export function equivalentText(stats) {
  if (stats.equivalent == null) return "—";
  return `≈${usd(stats.equivalent)}${stats.missingEquivalent ? " partial" : ""}`;
}

export function threshold(value) {
  const n = Number(value);
  return validMoney(n) ? n : 0;
}

export function dailyAlert(today, warn, limit) {
  if (limit > 0 && today.amount >= limit) return "limit";
  if (warn > 0 && today.amount >= warn) return "warn";
  return "";
}
