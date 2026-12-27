// Chat receives names, never raw diagnostics, tool inputs, paths or supplied values.
const CONTROL = /^(?:PATH|HOME|USER|SHELL|PWD|OLDPWD|TERM|LANG|HOSTNAME|EDITOR|TMPDIR|DISPLAY|XAUTHORITY|LOGNAME|SHLVL|IFS|MAIL|BASH_ENV|ENV|NODE_ENV|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|ELECTRON_.+|LD_.+|DYLD_.+|PYTHON.*|HERMES_.+|DEVTONIC_.+|SSH_.+|GIT_.+|XDG_.+|DBUS_.+|LC_.+|DESKTOP_SESSION|GDM_LANG|MODULE_NOT_FOUND)$/;
export const allowedProjectVar = name => !CONTROL.test(name.toUpperCase());
const credential = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|URL|URI|DSN|CREDENTIALS|CLIENT_ID|ACCESS_ID|USERNAME|PRIVATE_KEY|PASSPHRASE)$/;
const valid = n => typeof n === 'string' && /^[A-Z][A-Z0-9_]{2,95}$/.test(n) && allowedProjectVar(n);
const naturalName = n => valid(n) && (n.includes('_') || /^(?:TOKEN|PASSWORD|SECRET|APIKEY|PASSPHRASE)$/.test(n));
const unique = list => [...new Set(list.filter(valid))].slice(0, 16);
const request = /^(?:devtonic_secret_request|request_secrets?|secret_request|missing_(?:env(?:_vars)?|secrets?))$/i;
const marker = /^(?:DEVTONIC_SECRET_REQUEST|\[\[?\s*(?:DEVTONIC_SECRETS?|DEVTONIC_SECRET_REQUEST|REQUEST_ENV|MISSING_ENV))\s*:\s*(.*?)\s*\]{0,2}$/;
const envWords = /\b(?:env(?:ironment)?(?:[ _-]*(?:var(?:iable)?s?))?|secrets?)\b/i;
const before = /(?:\b(?:missing|needs?|requires?|please (?:set|provide|add|configure|enter)|(?:can|could) you (?:set|provide|add|configure)|(?:need|have) (?:you )?to (?:set|provide|add|configure)|KeyError|(?:env(?:ironment)?(?: var(?:iable)?s?)?) not found)\s*(?:the |a |your )?(?:required )?(?:env(?:ironment)?(?:[ _-]*(?:var(?:iable)?s?))?|secrets?|api keys?)?\s*:?\s*|^set\s+)$/i;
const after = /^\s*(?::\s*)?(?:(?:env(?:ironment)? var(?:iable)?|variable)\s+)?(?:(?:is|was)\s+)?(?:not (?:set|configured|defined|found|provided|available)|missing|required|undefined|empty|unset|unbound variable|must be (?:provided|configured|set))\b/i;
const ignore = /\b(?:example|for instance|if|unless|optional|not missing|no missing|not required|no need|(?:not|dont|doesnt|didnt|won’t) need|no longer|resolved|already set|fixed|sample|documentation)\b/i;

function structured(obj) {
  if (!request.test(obj?.type ?? obj?.event)) return null;
  const data = obj.data ?? obj;
  const names = data.names ?? data.keys ?? data.missing_env ?? data.name;
  return unique(Array.isArray(names) ? names : [names]);
}
function json(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('{')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function detectMissingEnvVars(text, { explicitOnly = false } = {}) {
  if (typeof text !== 'string') return [];
  const out = [];
  let fenced = false, list = false, example = false;
  for (let line of text.slice(-64000).split(/\r?\n/)) {
    line = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (/^(?:```|~~~)/.test(line)) { fenced = !fenced; list = false; continue; }
    if (fenced) continue;
    const skip = example;
    example = /\b(?:example|syntax|sample):$/i.test(line);
    if (skip) continue;
    const explicit = marker.exec(line);
    if (explicit) { out.push(...explicit[1].split(',').map(n => n.trim())); continue; }
    if (line.startsWith('{')) { out.push(...(structured(json(line)) || [])); continue; }
    if (explicitOnly) continue;
    line = line.replace(/[*`'"$]/g, '');
    const bullet = list && /^[-+]\s/.test(line);
    list = bullet || /\bmissing (?:required )?(?:env(?:ironment)? (?:variables|vars)|secrets):\s*$/i.test(line);
    if (ignore.test(line) || line.startsWith('>')) continue;
    let last = -1;
    for (const match of line.matchAll(/\b[A-Z][A-Z0-9_]{2,95}\b/g)) {
      const name = match[0];
      if (!naturalName(name)) continue;
      const left = line.slice(Math.max(0, match.index - 100), match.index);
      const right = line.slice(match.index + name.length, match.index + name.length + 80);
      if (/^\s*=/.test(right) || /[-/\w]$/.test(left) || /^[-/]/.test(right)) continue;
      const continuation = last >= 0 && /^(?:\s*,\s*(?:and\s+)?|\s+(?:and|or)\s+)$/i.test(line.slice(last,match.index));
      if (!(bullet || continuation || credential.test(name) || envWords.test(left + ' ' + right))) continue;
      if (bullet || continuation || after.test(right) || before.test(left) ||
          (/\bset\s+$/i.test(left) && envWords.test(right)) ||
          (/\bno\s+$/i.test(left) && /^\s+(?:configured|set|found)\b/i.test(right))) {
        out.push(name);
        last = match.index + name.length;
      }
    }
  }
  return unique(out);
}

// Do not scan successful file reads, code examples, argv, or arbitrary JSON.
export function eventSecretNames(event) {
  const direct = structured(event);
  if (direct) return direct;
  const fields = [];
  const add = value => fields.push(typeof value === 'string' ? value : value?.message);
  const type = event?.type ?? event?.event;
  if (type === 'result') { add(event.text); add(event.error); }
  if (type === 'assistant.final' || type === 'assistant.completed') add(event.data?.content);
  if (type === 'run.failed') add(event.data?.error);
  if (type === 'error') { add(event.message); add(event.error); add(event.data?.message); }
  if (type === 'tool_result' || type === 'tool.completed' || type === 'tool.failed') {
    const raw = event.output ?? event.data?.output ?? event.data?.preview;
    const result = typeof raw === 'string' ? json(raw) : raw;
    const failed = type === 'tool.failed' || event.is_error || event.error || event.data?.error || result?.error || result?.ok === false || result?.success === false ||
      (Number.isInteger(result?.exit_code) && result.exit_code !== 0);
    if (failed) {
      const explicit = structured(result);
      if (explicit) return explicit;
      add(event.error); add(event.data?.error); add(result?.error); add(result?.stderr); add(result?.message);
      add(result ? result.output : raw);
    }
  }
  return unique(fields.flatMap(text => detectMissingEnvVars(text)));
}

// Last guard before rendering/persisting an assistant reply. Even a malformed
// protocol line can contain an accidental value; do not echo it back.
export function redactSecretText(text) {
  return String(text ?? '').split(/\r?\n/).filter(line =>
    !marker.test(line.trim()) && !structured(json(line)))
    .join('\n')
    .replace(/(\b(?:[\w]+_)?PRIVATE_KEY\b["'`*]*[ \t]*[:=][ \t]*)(["'])(?:\\.|(?!\2)[^\\])*?(?:\2|$)/gi, '$1[redacted]')
    .replace(/(\b(?:[\w]+_)?(?:API[_ -]?KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|PRIVATE_KEY|DATABASE_URL|ACCESS_KEY|AUTHORIZATION)|\b[\w]+_KEY)\b["'`*]*[ \t]*[:=][ \t]*\S.*$/gim, '$1=[redacted]')
    .replace(/(\b[\w+.-]+:\/\/[^\s/:@]+:)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|xox[baprs]-[\w-]{12,})/g, '[redacted]')
    .trim();
}
