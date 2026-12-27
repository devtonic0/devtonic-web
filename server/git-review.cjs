// Read-only working-tree comparisons for one conversation turn or verified worker run.
// Don't stash, write an index/tree, or feed file contents into a command argument.
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const policy = import('../src/review-policy.mjs');
const options = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
const maxFile = 1024 * 1024;
const maxReview = 4 * maxFile;

function git(cwd, args, input) {
  return new Promise((resolve, reject) => {
    const proc = execFile('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
      { cwd, timeout:5000, windowsHide:true, maxBuffer:2 * maxFile }, (err, stdout) => {
        // --no-index returns 1 for a successful comparison with differences.
        if (err && !(args.includes('--no-index') && err.code === 1 && stdout)) reject(err);
        else resolve(stdout);
      });
    proc.stdin.on('error', () => {}); // Git can close early (binary files, timeout).
    proc.stdin.end(input);
  });
}

async function pool(items, work) {
  const out = [], queue = items.entries();
  await Promise.all(Array.from({length:Math.min(4,items.length)}, async () => {
    for (const [index, item] of queue) out[index] = await work(item);
  }));
  return out;
}

async function repositories(root) {
  // A Devtonic project can be a subfolder of a checkout, or a workspace of sibling repos.
  if ((await git(root, ['rev-parse','--is-inside-work-tree']).catch(() => '')).trim() === 'true') return [''];
  const children = await fs.readdir(root, { withFileTypes:true });
  const dirs = children.filter(d => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules');
  const found = await pool(dirs, async d => {
    const meta = await fs.lstat(path.join(root,d.name,'.git')).catch(() => null);
    return meta && !meta.isSymbolicLink() ? d.name : null;
  });
  return found.filter(Boolean);
}

async function changes(cwd, head) {
  const { reviewable } = await policy;
  const [changed, other] = await Promise.all([
    git(cwd, head ? ['diff', ...options, '--name-only','--relative','-z',head,'--','.'] : ['ls-files','--cached','-z','--','.']),
    git(cwd, ['ls-files','--others','--exclude-standard','-z','--','.']),
  ]);
  const untracked = new Set(other.split('\0').filter(reviewable));
  return { names:new Set([...changed.split('\0').filter(reviewable), ...untracked]), untracked };
}

async function fileInfo(cwd, name) {
  const file = path.join(cwd,name);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || await fs.realpath(file) !== file) return { skip:true };
    return { stamp:`${stat.ino}:${stat.size}:${stat.ctimeMs}:${stat.mode}`, large:stat.size > maxFile };
  } catch (err) { return err.code === 'ENOENT' ? { absent:true } : { skip:true }; }
}

async function baseline(root, working = false) {
  const { reviewable } = await policy;
  const dirs = (await repositories(root)).filter(folder => !folder || reviewable(folder));
  let remaining = maxReview;
  const repos = await pool(dirs, async folder => {
    const cwd = path.join(root,folder);
    const head = (await git(cwd,['rev-parse','--verify','HEAD']).catch(() => '')).trim();
    const before = new Map();
    if (!working) {
      const { names } = await changes(cwd, head);
      await pool([...names], async name => {
        const info = await fileInfo(cwd,name);
        before.set(name,info);
        if (!info.stamp || info.large || remaining <= 0) return;
        const content = await fs.readFile(path.join(cwd,name)).catch(() => null);
        if (content && content.length <= remaining) {
          remaining -= content.length;
          info.content = content;
        }
      });
    }
    return { folder, head, before };
  });
  return { root, repos };
}

async function compare({ root, repos }) {
  const { cleanPatch } = await policy;
  let remaining = maxReview;
  const files = [];
  for (const { folder, head, before } of repos) {
    const cwd = path.join(root,folder);
    if (await fs.realpath(cwd) !== cwd) continue;
    const { names, untracked } = await changes(cwd,head);
    // A file can revert to HEAD or disappear entirely during the run.
    for (const name of before.keys()) names.add(name);
    const results = await pool([...names].sort(), async name => {
      const prior = before.get(name), current = await fileInfo(cwd,name);
      if (current.skip || prior?.skip || (prior && prior.stamp === current.stamp)) return;
      const file = { path:folder ? `${folder}/${name}` : name, added:0, removed:0 };
      if (current.large || remaining <= 0) return { ...file, note:'Patch exceeds the review size limit.' };
      let patch;
      try {
        if (prior?.stamp) {
          if (!prior.content) return { ...file, note:'Original uncommitted contents unavailable.' };
          patch = await git(cwd,['diff','--no-index',...options,'--','-',current.absent ? '/dev/null' : name],prior.content);
        } else if (prior?.absent || !head || untracked.has(name)) {
          if (current.absent) return;
          patch = await git(cwd,['diff','--no-index',...options,'--','/dev/null',name]);
        } else {
          patch = await git(cwd,['diff',...options,'--relative',head,'--',name]);
        }
      } catch { return { ...file, note:'Patch unavailable or too large.' }; }
      if (!patch) return;
      if (/^Binary files /m.test(patch)) return { ...file, note:'Binary file changed.' };
      const start = patch.search(/^@@ /m);
      if (start < 0) return { ...file, note:/^new file mode/m.test(patch) ? 'Empty file added.' :
        /^deleted file mode/m.test(patch) ? 'File removed.' : 'File mode changed.' };
      const hunks = cleanPatch(patch.slice(start));
      if (!hunks) return; // Private key material.
      file.added = hunks.match(/^\+/gm)?.length ?? 0;
      file.removed = hunks.match(/^-/gm)?.length ?? 0;
      if (hunks.length > remaining || hunks.length > maxFile) return { ...file, note:'Patch exceeds the review size limit.' };
      remaining -= hunks.length;
      return { ...file, patch:hunks };
    });
    files.push(...results.filter(Boolean));
  }
  return { files:files.sort((a,b) => a.path.localeCompare(b.path)), available:repos.length > 0 };
}

// Store patches apart from chat/history exports. The key includes the canonical
// project and a fresh run UUID; requests never supply a path into the cache.
function createReviews(cache = path.join(os.homedir(),'.devtonic','reviews')) {
  const active = new Map();
  async function save(file, value) {
    await fs.mkdir(cache,{recursive:true,mode:0o700});
    await fs.writeFile(file, JSON.stringify(value), { flag:'wx',mode:0o600 });
    const names = (await fs.readdir(cache)).filter(n => /^[a-f0-9]{64}\.(json|base)$/.test(n));
    const entries = await pool(names, async n => {
      const p = path.join(cache,n);
      const stat = await fs.stat(p).catch(() => null);
      return { p, time:stat?.mtimeMs ?? 0 };
    });
    const oldest = entries.sort((a,b) => b.time-a.time).slice(100);
    await Promise.all(oldest.map(({p}) => fs.unlink(p).catch(() => {})));
  }
  async function load(file) {
    try { return JSON.parse(await fs.readFile(file,'utf8')); } catch { return null; }
  }
  return async function review({ op, root, id, worker }) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
    root = await fs.realpath(root);
    if (root === os.homedir() || root === path.parse(root).root) return null;
    if (op === 'working') return compare(await baseline(root,true));
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) return null;
    const key = createHash('sha256').update(JSON.stringify([root,id])).digest('hex');
    const file = path.join(cache, key + '.json'), base = path.join(cache,key + '.base');
    if (op === 'read') return load(file);
    if (op === 'begin') {
      const initial = baseline(root);
      if (active.size >= 24) active.delete(active.keys().next().value);
      active.set(key,initial);
      const { repos } = await initial;
      // Restart support for detached work. Never persist dirty file contents.
      if (worker) await save(base, repos.map(({folder,head,before}) => ({ folder,head,
        before:[...before].map(([name,{ content, ...info }]) => [name,info]) })));
      return true;
    }
    if (op !== 'preview' && op !== 'finish') return null;
    let snapshot = await active.get(key);
    if (!snapshot) {
      const repos = await load(base);
      if (!repos) return load(file);
      const { reviewable } = await policy;
      if (!repos.every(r => (!r.folder || reviewable(r.folder) && !r.folder.includes('/')) &&
          (!r.head || /^[a-f0-9]{40,64}$/.test(r.head)) && r.before.every(([name]) => reviewable(name)))) return null;
      snapshot = { root, repos:repos.map(r => ({...r,before:new Map(r.before)})) };
    }
    if (op === 'finish') active.delete(key);
    const result = await compare(snapshot);
    if (op === 'finish') {
      if (result.files.length) {
        try { await save(file,result); result.id = id; }
        catch { /* Keep the in-memory review usable on a read-only profile. */ }
      }
      if (worker) await fs.unlink(base).catch(() => {});
    }
    return result;
  };
}
module.exports = { createReviews };
