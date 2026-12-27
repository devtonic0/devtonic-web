// Pure dotenv editor. A row owns one logical assignment, not every occurrence
// of a name. Keep the source offsets so untouched bytes never get reformatted.
export const validEnvKey = key => typeof key === 'string' && /^[A-Za-z_][A-Za-z_0-9]*$/.test(key);
export const mask = () => '••••••••';

function assignments(text) {
  if (/[\0\ufffd]|\r(?!\n)/.test(text)) throw new Error('Unsupported file encoding.');
  const rows = [];
  const lines = text.split('\n');
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = i, first = lines[i].replace(/\r$/, '');
    const prefix = /^(?:\uFEFF)?[ \t]*(?:export[ \t]+)?([a-zA-Z_][a-zA-Z0-9_]*)[ \t]*=[ \t]*/.exec(first);
    if (!prefix) { start += lines[i].length + 1; continue; }
    const from = start + prefix[0].length;
    const quote = text[from];
    let to, value;
    if (quote === '"' || quote === "'" || quote === '`') {
      let pos = from + 1;
      while (pos < text.length && text[pos] !== quote) {
        if (text[pos] === '\\') pos++;
        if (text[pos] === '\n') i++;
        pos++;
      }
      if (pos >= text.length || !/^[ \t]*(?:#|\r?\n|$)/.test(text.slice(pos + 1))) {
        throw new Error('Check the quoted value on line ' + (line + 1) + '.');
      }
      to = pos + 1;
      value = text.slice(from + 1, pos);
      if (quote === '"') value = value.replace(/\\(["\\$`])/g, '$1');
      if (quote === "'") value = value.replace(/\\(['\\])/g, '$1');
    } else {
      value = first.slice(prefix[0].length).split('#',1)[0].trimEnd();
      to = from + value.length;
    }
    let end = start;
    for (let l = line; l <= i; l++) end += lines[l].length + 1;
    rows.push({ key:prefix[1], value, line, start, from, to, end });
    start = end;
  }
  return rows;
}

export const parse = text => assignments(text).map(({ key, value, line }) => ({ key, value, line }));
export const parseEnvText = text => Object.fromEntries(parse(text).map(r => [r.key, r.value]));

function locate(text, key, line) {
  if (!validEnvKey(key)) throw new Error('Invalid variable name.');
  const rows = assignments(text).filter(row => row.key === key);
  if (line == null) return rows.at(-1);
  const hit = rows.find(row => row.line === line);
  if (!hit) throw new Error('Assignment changed. Rescan before editing.');
  return hit;
}

export function upsertVar(text, key, value, line) {
  const row = locate(text, key, line);
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('Use a single-line value.');
  const encoded = /^[A-Za-z0-9_@%+:,./=-]*$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
  if (row) {
    const space = text[row.to] === '#' && row.from === row.to ? ' ' : '';
    return text.slice(0, row.from) + encoded + space + text.slice(row.to);
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const final = text.endsWith('\n');
  return text + (text && !final ? eol : '') + `${key}=${encoded}` + (final ? eol : '');
}

export function removeVar(text, key, line) {
  const row = locate(text, key, line);
  if (!row) return text;
  const start = row.start === 0 && text.startsWith('\uFEFF') ? 1 : row.start;
  return text.slice(0, start) + text.slice(row.end);
}

// null = ordinary single-value paste (including base64 padding); {} = an
// assignment block with no matches. Never turn a foreign block into a value.
export function parseSecretPaste(text, names) {
  const multi = /[\r\n]/.test(text);
  const first = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(text)?.[1];
  if (!multi && (!first || (!names.includes(first) && !/^[A-Z][A-Z0-9_]*$/.test(first)))) return null;
  const rows = parse(text).filter(r => names.includes(r.key));
  if (new Set(rows.map(r => r.key)).size !== rows.length || rows.some(r => /[\r\n]/.test(r.value))) {
    throw new Error('Paste one assignment per name.');
  }
  return Object.fromEntries(rows.map(r => [r.key,r.value]));
}

const IGNORE = new Set(['node_modules','dist','build','out','venv','__pycache__','coverage','target','release','linux-unpacked','vendor']);
const template = /(?:^|[._-])(?:examples?|sample|template|defaults?|dist|bak|backup|copy|old|orig|save|swp|txt|md|json|enc|vault|schema|testdata|disabled|lock)(?:$|[._-])/i;
export const isEnvFile = name => /^\.env(?:\.[a-zA-Z0-9_-]+(?:\.local)?)?$/.test(name) && !template.test(name);
export const safeFolder = name => !IGNORE.has(name) && (!name.startsWith('.') || ['.config','.env.d'].includes(name));

// Breadth first, with budgets for empty trees as well as files. Never descend
// through links: both Node and the bridge report them as neither file nor dir.
export async function findEnvFiles(fsp, path, root, maxDepth = 6, maxFiles = 40, peers = new Set()) {
  const files = [], queue = [{dir:root,depth:0}];
  for (let i = 0; i < queue.length && files.length < maxFiles; i++) {
    const {dir,depth} = queue[i];
    let entries;
    try { entries = await fsp.readdir(dir, {withFileTypes:true}); }
    catch { continue; }
    for (const e of entries) {
      if (files.length >= maxFiles) break;
      if (e.isDirectory() && depth < maxDepth && queue.length < 200 && safeFolder(e.name)) {
        queue.push({dir:path.join(dir,e.name),depth:depth+1});
      } else if (e.isFile()) {
        if (/^\.env(?:\.|$)/.test(e.name) && peers.size < maxFiles) peers.add(dir);
        if (isEnvFile(e.name)) files.push(path.join(dir,e.name));
      }
    }
  }
  return files;
}

// No global or production target is ever implicit. A request spanning several
// different services needs a human selection, not an arbitrary first match.
export function suggestEnvFile(files, names = []) {
  const project = files.filter(f => f.scope === 'project' && !f.error);
  const roots = project.filter(f => ['.env.local','.env'].includes(f.rel));
  const hits = new Set();
  for (const name of names) {
    const matches = project.filter(f => f.keys.some(k => k.key === name));
    const primary = roots.find(t => matches.includes(t));
    if (primary) hits.add(primary.file);
    else for (const f of matches) hits.add(f.file);
  }
  if (hits.size > 1) return '';
  if (hits.size) {
    const hit = project.find(f => hits.has(f.file));
    return /(?:^|\/)\.env(?:\.local)?$/.test(hit.rel) ? hit.file : '';
  }
  if (names.some(n => files.some(f => f.scope === 'global' && f.keys.some(k => k.key === n)))) return '';
  return (roots.find(f => f.exists) || roots.find(f => f.rel === '.env'))?.file || '';
}
