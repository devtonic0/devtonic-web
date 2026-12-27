import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReviews } from '../server/git-review.cjs';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'review-test-'));
  t.after(() => fs.rmSync(home, { recursive:true, force:true }));
  const root = path.join(home,'project');
  fs.mkdirSync(root);
  const cache = path.join(home, 'cache');
  const run = createReviews(cache);
  const id = randomUUID();
  function repo(folder = '.') {
    const cwd = path.join(root,folder);
    fs.mkdirSync(cwd, { recursive:true });
    const write = (file, content) => fs.writeFileSync(path.join(cwd,file),content);
    const git = (...args) => execFileSync('git', ['-C',cwd,'-c','user.name=Test','-c','user.email=test@example.org',...args],{encoding:'utf8'});
    const commit = () => { git('add','-A'); git('commit','-qm','fixture'); };
    git('init','-q');
    return { git, write, commit, cwd };
  }
  return { root, repo, cache, id, run, call:(op, options) => run({root,id,op,...options}) };
}

test('turn diff excludes pre-existing work, handles edits to dirty files, additions and deletions, never stages', async t => {
  const { repo, call, root } = setup(t);
  const { write, git, commit } = repo();
  write('dirty.txt','initial\n'); write('pre.txt','initial\n'); write('removed file.txt','remove\n'); commit();
  write('pre.txt','unrelated\n'); git('add','pre.txt');
  write('dirty.txt','my edits\n'); write('untracked.txt','unrelated\n');
  await call('begin');
  assert.deepEqual((await call('preview')).files, []);
  write('dirty.txt','my edits\nnew\n'); write('new file.txt','added\n'); fs.unlinkSync(path.join(root,'removed file.txt'));
  const index = git('ls-files','--stage');
  const live = await call('preview');
  assert.deepEqual(live.files.map(f => f.path), ['dirty.txt','new file.txt','removed file.txt']);
  assert.match(live.files[0].patch,/ my edits\n\+new/);
  assert.doesNotMatch(live.files[0].patch,/initial/);
  assert.equal(live.files[1].added,1); assert.equal(live.files[2].removed,1);
  assert.equal(git('ls-files','--stage'),index);
  const final = await call('finish');
  write('dirty.txt','later\n');
  assert.deepEqual((await call('read')).files,final.files);
  assert.equal((await call('working')).files.length,5);
});

test('worker captures committed and staged changes across sibling repos after restart, not another run or project', async t => {
  const {repo, call, root, cache, id} = setup(t);
  const a=repo('app'), b=repo('core');
  for (const r of [a,b]) { r.write('test.js','one\n'); r.commit(); }
  await call('begin',{worker:true});
  a.write('test.js','two\n'); a.commit();
  b.write('test.js','three\n'); b.git('add','test.js');
  const reboot = createReviews(cache);
  const final = await reboot({op:'finish',root,id});
  assert.deepEqual(final.files.map(f => f.path), ['app/test.js','core/test.js']);
  assert.match(final.files[0].patch,/\+two/);
  assert.equal(final.files[1].removed,1);
  assert.equal(await call('read',{root:a.cwd}),null);
  assert.equal(await call('read',{id:randomUUID()}),null);
  assert.equal(await call('read',{id:'../escape'}),null);
});

test('omit credentials, symlinks, ignored paths, binary bytes and private values from live and saved patches', async t => {
  const {repo,call,root,cache} = setup(t);
  const {write,commit} = repo();
  write('safe.js','old\n'); write('.env.local','NEVER-LOG'); write('.gitignore','ignored.txt\n'); commit();
  await call('begin');
  write('.env.local','NEVER-LOG-changed'); write('ignored.txt','NEVER-LOG'); write('cdp_api_key.json','NEVER-LOG');
  write('thing.pem','NEVER-LOG'); write('config.js','API_KEY=NEVER-LOG\n'); write('data.bin',Buffer.from('\x00NEVER-LOG'));
  fs.symlinkSync(path.join(root,'.env.local'),path.join(root,'link.txt'));
  write('safe.js','ordinary\n');
  const result = await call('finish');
  assert.doesNotMatch(JSON.stringify(result),/NEVER-LOG|\.env|cdp_api_key|\.pem|ignored.txt/);
  assert.match(JSON.stringify(result),/ordinary/);
  assert.match(JSON.stringify(result),/binary/i);
  for (const name of fs.readdirSync(cache)) {
    const file=path.join(cache,name);
    assert.doesNotMatch(fs.readFileSync(file,'utf8'),/NEVER-LOG/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077,0);
  }
});

test('without a baseline, never relabel the current checkout as an old diff; support unborn repos', async t => {
  const { call, repo } = setup(t);
  assert.equal(await call('finish'), null);
  const { write } = repo();
  await call('begin'); write('-strange [a].js','new\n');
  assert.equal((await call('finish')).files[0].added,1);
});
test('authentication source remains reviewable, unlike credential files and secret folders', async t => {
  const {repo,call,root} = setup(t);
  const {write} = repo();
  await call('begin');
  fs.mkdirSync(path.join(root,'auth'));
  fs.mkdirSync(path.join(root,'secrets'));
  write('auth/login.tsx','renderForm();\n'); write('auth.ts','login();\n');
  write('Secrets.jsx','renderDialog();\n'); write('auth.json','NEVER-RAW');
  write('secrets/live.txt','NEVER-RAW'); write('auth/credentials.json','NEVER-RAW');
  const {files} = await call('finish');
  assert.deepEqual(files.map(f => f.path).sort(), ['Secrets.jsx','auth.ts','auth/login.tsx']);
  assert.doesNotMatch(JSON.stringify(files),/NEVER-RAW/);
});
