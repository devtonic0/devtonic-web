// Shared policy for Secrets, the chat prompt and provider settings. All IO is
// asynchronous and can run against Node fs.promises or the local web bridge.
import { parse, upsertVar, removeVar, isEnvFile, safeFolder, findEnvFiles } from './panels/secrets-model.js';
import { allowedProjectVar } from './secret-requests.mjs';
export * from './panels/secrets-model.js';
export * from './secret-requests.mjs';
import path from "path-browserify";

const platform = () => globalThis.window?.require;
const fsFor = opts => opts.fsp ?? platform()('fs').promises;
const homeFor = opts => opts.home ?? platform()?.('os').homedir();
const absolute = p => typeof p === 'string' && path.isAbsolute(p) && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(p) &&
  !p.split(path.sep).some(part => part === '.' || part === '..');
export function hermesEnvPath(home = homeFor({}), hermesHome) {
  const dir = hermesHome || (home && path.join(home, '.hermes'));
  if (!absolute(dir)) throw new Error('Choose an absolute Hermes home directory.');
  return path.join(dir, '.env');
}
function globalFile(opts) {
  return hermesEnvPath(homeFor(opts), opts.hermesHome ?? (opts.home == null && globalThis.window?.process?.env?.HERMES_HOME));
}
function projectDir(root, opts) {
  if (!absolute(root)) return '';
  const base = path.resolve(root);
  if (base === path.dirname(base) || base === homeFor(opts) || base === path.dirname(globalFile(opts))) return '';
  return base;
}
function target(file, opts) {
  if (!absolute(file) || file !== path.normalize(file) || !isEnvFile(path.basename(file))) throw new Error('Not a writable dotenv file.');
  if (file === globalFile(opts)) return {scope:'global', rel:'.env', file};
  const base = projectDir(opts.root,opts);
  if (!base || !file.startsWith(base + path.sep)) throw new Error('Choose a file inside this project.');
  const rel = path.relative(base,file).split(path.sep);
  if (!rel.slice(0,-1).every(safeFolder)) throw new Error('Excluded directory.');
  return {scope:'project', rel:rel.join('/'), file};
}

// The browser bridge has no lstat. Its readdir(withFileTypes) reports links,
// sockets and devices as neither files nor directories. Never fall back to
// following a link just because access() or stat() would succeed.
async function entry(fsp, file, cache) {
  try {
    if (fsp.lstat) return await fsp.lstat(file);
    const parent = path.dirname(file);
    let listing = cache?.get(parent);
    if (!listing) {
      listing = fsp.readdir(parent,{withFileTypes:true});
      cache?.set(parent,listing);
    }
    return (await listing).find(e => e.name === path.basename(file));
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
async function inspectDir(fsp, dir, cache, allowMissing = false) {
  const parts = [];
  for (let p = dir; p !== path.dirname(p); p = path.dirname(p)) parts.push(p);
  for (const p of parts.reverse()) {
    const info = await entry(fsp,p,cache);
    if (!info && allowMissing && p === dir) return false;
    if (!info?.isDirectory()) throw new Error('Missing or linked directory.');
  }
  return true;
}
async function inspectFile(fsp,file,cache) {
  const info = await entry(fsp,file,cache);
  if (!info) return null;
  if (!info.isFile()) throw new Error('Not a regular file.');
  const stat = fsp.lstat ? info : await fsp.stat(file);
  if (!stat.isFile() || stat.nlink > 1 || stat.size > 1024 * 1024) throw new Error('Linked, invalid or oversized file.');
  return [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
}

export async function readEnvSnapshot(file, opts = {}) {
  const dest = target(file,opts);
  const fsp = fsFor(opts);
  const dir = await inspectDir(fsp,path.dirname(file),opts.cache,dest.scope === 'global');
  const version = dir ? await inspectFile(fsp,file,opts.cache) : null;
  const text = version == null ? '' : await fsp.readFile(file,'utf8');
  return { ...dest, exists:version != null, version, text, rows:parse(text) };
}
export const readGlobalEnv = async (opts = {}) => readEnvSnapshot(globalFile(opts), opts);

function guard(opts) {
  if (opts.current && !opts.current()) throw new Error('The selected project or file changed.');
}
async function commit(snapshot, text, opts) {
  const {file} = snapshot;
  const fsp = fsFor(opts);
  const dir = path.dirname(file);
  const verify = async () => {
    guard(opts);
    const latest = await readEnvSnapshot(file, opts);
    if (snapshot.text !== latest.text || snapshot.version !== latest.version || snapshot.scope !== latest.scope) {
      throw new Error('File changed. Rescan before saving.');
    }
    guard(opts);
  };
  await verify();
  if (!snapshot.exists) {
    if (snapshot.scope === 'global' && !(await inspectDir(fsp,dir,undefined,true))) {
      guard(opts);
      await fsp.mkdir(dir,{mode:0o700});
    }
    await inspectDir(fsp,dir);
    guard(opts);
    // Exclusive creation also refuses a newly appeared file or dangling link.
    await fsp.writeFile(file,text,{flag:'wx',mode:0o600});
    return;
  }
  // Stage owner-only, check again, then replace the directory entry, never
  // open the original for truncation. Do not chmod a path after the write.
  const temp = path.join(dir, `.devtonic-${globalThis.crypto.randomUUID()}.tmp`);
  await fsp.writeFile(temp,text,{flag:'wx',mode:0o600});
  try {
    await verify();
    guard(opts);
    await fsp.rename(temp,file);
  } catch (error) {
    await fsp.unlink(temp).catch(() => {});
    throw error;
  }
}

async function edit(file, opts, transform) {
  guard(opts);
  const dest = target(file,opts);
  const before = opts.expected ?? await readEnvSnapshot(file,opts);
  if (before.file !== file || before.scope !== dest.scope || before.rel !== dest.rel) throw new Error('Wrong destination.');
  const text = transform(before.text);
  await commit(before,text,opts);
}

export async function saveEnvVars(pairs, envPath, opts = {}) {
  const file = envPath ?? globalFile(opts);
  const entries = Object.entries(pairs);
  if (!entries.length || (opts.line != null && entries.length !== 1)) throw new Error('Select an assignment.');
  await edit(file,opts,text => {
    const next = entries.reduce((s,[key,value]) => upsertVar(s,key,value,opts.line),text);
    return !text && !next.endsWith('\n') ? next+'\n' : next;
  });
  return {written:entries.map(([key]) => key),path:file};
}
export async function deleteEnvVar(key, file, opts = {}) {
  if (!opts.expected || opts.line == null) throw new Error('Select an assignment.');
  await edit(file,opts,text => removeVar(text,key,opts.line));
}

// Return only names and locations to the file picker. Global is always last,
// never a fallback when a project cannot be opened. No script/template edits.
async function describe(file, opts, alias) {
  const dest = target(file,opts);
  const label = dest.scope === 'global' ? 'Hermes · global' : `${alias ? alias+' · ' : ''}${dest.rel}`;
  try {
    const {rows,exists} = await readEnvSnapshot(file,opts);
    const keys = rows.map(({key,line,value}) => ({key,line,set:!!value.trim()}));
    return {...dest,label,exists,keys};
  } catch {
    return {...dest,label,error:true,exists:false,keys:[]};
  }
}

export async function scanEnvFiles(root, options = {}) {
  const opts = {...options,root,cache:new Map()};
  const fsp = fsFor(opts), base = projectDir(root,opts);
  const targets = new Map();
  if (base) {
    await inspectDir(fsp,base,opts.cache);
    const dirs = new Set([base]);
    const files = await findEnvFiles(fsp,path,base,6,40,dirs);
    for (const dir of dirs) {
      for (const name of ['.env.local','.env']) {
        const file = path.join(dir,name);
        const info = await entry(fsp,file,opts.cache);
        if (!info || info.isFile()) targets.set(file,'');
      }
    }
    for (const file of files) targets.set(file,'');
    const config = options.mission?.secrets;
    if (Array.isArray(config)) for (const item of config.slice(0,40)) {
      if (typeof item?.file !== 'string' || item.file.split(/[\\/]/).includes('..')) continue;
      const file = path.isAbsolute(item.file) ? item.file : path.join(base,item.file);
      try {
        if (target(file,opts).scope !== 'project') continue;
        await inspectDir(fsp,path.dirname(file),opts.cache);
        const info = await entry(fsp,file,opts.cache);
        if (!info || info.isFile()) targets.set(file, typeof item.name === 'string' ? item.name.slice(0,60) : '');
      } catch { /* Ignore unsafe or unavailable config entries. */ }
    }
  }
  targets.set(globalFile(opts),'');
  return Promise.all([...targets].map(([file,alias]) => describe(file,opts,alias)));
}

// Runtime targets are intentionally narrower than the editor: never merge
// multiple apps, production, examples, or a neighboring service into a turn.
export async function detectEnvTargets(root, options = {}) {
  const opts = {...options,root,cache:new Map()};
  const base = projectDir(root,opts);
  const files = base ? [path.join(base,'.env.local'),path.join(base,'.env')] : [];
  files.push(globalFile(opts));
  const targets = await Promise.all(files.map(file => describe(file,opts)));
  return targets.filter(t => !t.error && (t.exists || t.rel !== '.env.local'));
}
export async function loadProjectEnv(root, options = {}) {
  const opts = {...options,root};
  const base = projectDir(root,opts);
  if (!base) return {};
  const vars = new Map();
  for (const name of ['.env','.env.local']) {
    const snapshot = await readEnvSnapshot(path.join(base,name),opts).catch(() => null);
    for (const {key,value} of snapshot?.rows ?? []) if (allowedProjectVar(key)) vars.set(key,value);
  }
  return Object.fromEntries(vars);
}
export async function filterUnset(names, envPaths, options = {}) {
  const files = envPaths ?? [globalFile(options)];
  const root = options.root ?? (files.length ? path.dirname(files[0]) : undefined);
  const found = new Map();
  for (const file of files) {
    const snapshot = await readEnvSnapshot(file,{...options,root}).catch(() => null);
    for (const row of (snapshot?.rows ?? []).slice().reverse()) {
      if (!found.has(row.key)) found.set(row.key,!!row.value.trim());
    }
  }
  return names.filter(name => !found.get(name));
}

/**
 * Human-friendly hint for a var name — helps the user know what to paste.
 * Purely cosmetic; no network calls, no LLM.
 */
export function hintFor(name) {
  const n = name.toUpperCase();
  const hints = [
    [/^ANTHROPIC_API_KEY$/,       "Anthropic key"],
    [/^OPENAI_API_KEY$/,          "OpenAI key"],
    [/^OPENROUTER_API_KEY$/,      "OpenRouter key"],
    [/^DEEPSEEK_API_KEY$/,        "DeepSeek key"],
    [/^(GEMINI|GOOGLE)_API_KEY$/, "Google AI Studio key"],
    [/^XAI_API_KEY$/,             "xAI key"],
    [/^GROQ_API_KEY$/,            "Groq key"],
    [/^GLM_API_KEY$/,             "Z.ai / GLM key"],
    [/^KIMI_API_KEY$/,            "Moonshot Kimi key"],
    [/^REPLICATE(_API)?_TOKEN$/,  "Replicate token"],
    [/^HUGGING(FACE)?_?TOKEN$/,   "Hugging Face token"],
    [/^GITHUB_TOKEN$/,            "GitHub PAT"],
    [/^NOTION_TOKEN$/,            "Notion integration token"],
    [/^SUPABASE_(URL|ANON_KEY|SERVICE_ROLE_KEY)$/, "Supabase project value"],
    [/_API_KEY$/,                 "API key"],
    [/_TOKEN$/,                   "Auth token"],
    [/_SECRET$/,                  "Secret / signing key"],
    [/_URL$/,                     "URL / endpoint"],
    [/_HOST$/,                    "Hostname"],
    [/(PASS|PWD|PASSWORD)$/,      "Password"],
  ];
  for (const [re, msg] of hints) if (re.test(n)) return msg;
  return "";
}
