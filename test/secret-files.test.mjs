import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-files-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
globalThis.window = { require: name => ({fs, path, os:{homedir:()=>tmp}})[name] };
const api = await import('../src/env-prompt.js');
function fixture() {
  const dir = fs.mkdtempSync(path.join(tmp, 'project-'));
  const root = path.join(dir,'root'), home = path.join(dir,'home');
  for (const p of [root,home]) fs.mkdirSync(p);
  const file = rel => path.join(root,rel);
  const write = (rel,text) => { fs.mkdirSync(path.dirname(file(rel)),{recursive:true}); fs.writeFileSync(file(rel),text); return file(rel); };
  return { root, home, opts:{ root, home, fsp:fs.promises }, file, write };
}

test('preserves BOM, CRLF, duplicate identity, spaces, inline comments and quoted multiline data', () => {
  const a='\uFEFF  export A = one  # keep\r\n', b='B="first\r\nA=fake\r\nlast"\r\n', c='A = "two#2"  # note\r\n';
  const text = a+b+c;
  assert.deepEqual(api.parseEnvText(text), { A:'two#2', B:'first\r\nA=fake\r\nlast' });
  assert.equal(api.upsertVar(text,'A','new'), a+b+'A = new  # note\r\n');
  assert.equal(api.upsertVar(text,'A','new',0), a.replace('one','new')+b+c);
  assert.equal(api.removeVar(text,'A',4), a+b);
  assert.equal(api.removeVar(text,'B',1), a+c);
  assert.throws(()=>api.upsertVar(text,'A','new',2));
  assert.throws(()=>api.upsertVar('Z="unfinished\nA=1','A','new'));
  for (const value of [' a#b ', '"$x`\\',"a'b",'x=y','héllo']) {
    assert.equal(api.parseEnvText(api.upsertVar('','X',value)).X,value);
  }
  assert.equal(api.mask('short'),api.mask('longer string'));
  assert.equal(api.mask('short').replace(/•/g,''),'');
});

test('paste matches only requested names, never falls back to saving a whole foreign block', () => {
  assert.deepEqual(api.parseSecretPaste('export B="a b" # ok\nX=ignore\nA=x=y\n',['A','B']),{A:'x=y',B:'a b'});
  assert.deepEqual(api.parseSecretPaste('A=value',['A']),{A:'value'});
  assert.deepEqual(api.parseSecretPaste('X=a\nY=b',['A']),{});
  assert.equal(api.parseSecretPaste('aGVsbG8=',['A']),null);
  assert.throws(()=>api.parseSecretPaste('A=x\nA=y',['A']));
});

test('recursive discovery merges safe config aliases, root creates, nested local peers and global, names only', async () => {
  const {root,home,opts,file,write} = fixture();
  write('apps/api/.env','A=sensitive-fixture');
  write('apps/web/.env.local','B=sensitive-fixture');
  write('mods/demo/.env.example','A=ignore');
  for (const rel of ['node_modules/mod/.env','.git/.env','build/.env','.env.template','.env.bak','.env.sample.local','.env.production.example','.envrc']) write(rel,'A=ignore');
  fs.symlinkSync(file('apps'),file('alias'));
  fs.symlinkSync(file('apps/api/.env'),file('.env.local'));
  const mission = {secrets:[{name:'API',file:'apps/api/.env'},{name:'other',file:'../home/.env'},{file:'/bad'},null]};
  const all = await api.scanEnvFiles(root,{...opts,mission});
  const rels = all.filter(t=>t.scope==='project').map(t=>path.relative(root,t.file));
  assert.deepEqual(rels.sort(),['.env','apps/api/.env','apps/api/.env.local','apps/web/.env','apps/web/.env.local','mods/demo/.env','mods/demo/.env.local']);
  assert.equal(all.at(-1).file,path.join(home,'.hermes','.env'));
  assert.ok(all.some(t=>t.label.includes('API') && t.label.includes('apps/api/.env')));
  assert.ok(!JSON.stringify(all).includes('sensitive-fixture'));
  assert.equal(api.suggestEnvFile(all,['A']),file('apps/api/.env'));
  assert.equal(api.suggestEnvFile(all,['A','B']),'');
  assert.equal(api.suggestEnvFile(all.slice(-1),['A']),'');
  assert.equal((await api.scanEnvFiles(home,{...opts,root:home})).filter(t=>t.scope==='project').length,0);
});

test('local overrides root even when empty; last assignment wins; no imports from nested, mode, template, startup controls or links', async () => {
  const {root,opts,file,write} = fixture();
  const local=write('.env.local','A= # blank\nB=old\nB="chosen#value" # ok\nNODE_OPTIONS=ignore\n');
  const base=write('.env','A=shadowed\nB=shadowed\nC=ok\n');
  for (const rel of ['api/.env','.env.production','.env.example']) write(rel,'D=ignore');
  assert.deepEqual(await api.loadProjectEnv(root,opts),{A:'',B:'chosen#value',C:'ok'});
  assert.deepEqual(await api.filterUnset(['A','B','C'],[local,base],opts), ['A']);
  const files=await api.scanEnvFiles(root,opts);
  assert.equal(api.suggestEnvFile(files,['A']),local);
  assert.equal(api.suggestEnvFile(files,['B']),local);
  fs.unlinkSync(local); fs.symlinkSync(file('api/.env'),local);
  assert.deepEqual(await api.loadProjectEnv(root,opts),{A:'shadowed',B:'shadowed',C:'ok'});
});

test('project writes are anchored, exclusive, private, line-specific and compared against the open snapshot', async () => {
  const { opts,file,write } = fixture();
  const target=write('api/.env','A=one\r\nA=two\r\n');
  const read=()=>api.readEnvSnapshot(target,opts);
  const expected=await read();
  const updated=await api.saveEnvVars({A:'new'},target,{...opts,expected,line:0});
  assert.deepEqual(updated,{written:['A'],path:target});
  assert.equal(fs.readFileSync(target,'utf8'),'A=new\r\nA=two\r\n');
  assert.equal(fs.statSync(target).mode & 0o777,0o600);
  await assert.rejects(api.saveEnvVars({A:'old'},target,{...opts,expected}));
  const latest=await read();
  await api.deleteEnvVar('A',target,{...opts,expected:latest,line:1});
  assert.equal(fs.readFileSync(target,'utf8'),'A=new\r\n');
  const snapshot=await read();
  write('api/.env','A=abc\r\n');
  await assert.rejects(api.deleteEnvVar('A',target,{...opts,expected:snapshot,line:0}));
  await assert.rejects(api.saveEnvVars({A:'ignored'},target,{...opts,current:()=>false}));
  await assert.rejects(api.saveEnvVars({A:'ignored'},file('.env'),{...opts,expected:snapshot}));
  const fresh=await api.readEnvSnapshot(file('.env'),opts);
  write('.env','');
  await assert.rejects(api.saveEnvVars({A:'bad'},file('.env'),{...opts,expected:fresh}));
  assert.equal(fs.readFileSync(target,'utf8'),'A=abc\r\n');
  assert.equal(fs.readFileSync(file('.env'),'utf8'),'');
});

test('rejects templates, wrong roots, traversal, malformed names and newline injection, symlinks and read failures', async () => {
  const {home,opts,file,write} = fixture();
  const external=write('../home/.env','A=keep\n');
  const original=write('.env','A=original');
  fs.symlinkSync(external,file('.env.local')); fs.symlinkSync(home,file('nested'));
  for (const invalid of ['.env.example','.env.sample','.env.local.bak','.env.dist','other','.envrc','../home/.env','.env.local','nested/.env']) {
    await assert.rejects(api.saveEnvVars({A:'bad'},file(invalid),opts));
  }
  for (const pair of [{'A.*':'bad'},{'A=bad':'x'},{A:'x\nNEW=bad'},{A:'bad\0value'}]) await assert.rejects(api.saveEnvVars(pair,original,opts));
  const faulty={...fs.promises,readFile:async()=>{throw Object.assign(new Error('sensitive-fixture'),{code:'EACCES'});}};
  await assert.rejects(api.saveEnvVars({A:'bad'},original,{...opts,fsp:faulty}));
  assert.equal(fs.readFileSync(external,'utf8'),'A=keep\n');
  assert.equal(fs.readFileSync(original,'utf8'),'A=original');
});

test('global override is scoped to the requested directory and shares the same changed-file protection',async()=>{
  const {home,opts}=fixture();
  const global={...opts,hermesHome:path.join(home,'custom')};
  const expected=await api.readGlobalEnv(global);
  assert.equal(expected.file,path.join(home,'custom','.env'));
  const saved=await api.saveEnvVars({A:'one'},undefined,{...global,expected});
  assert.equal(saved.path,expected.file);
  assert.equal((await api.readGlobalEnv(global)).rows[0].value,'one');
  await assert.rejects(api.saveEnvVars({A:'two'},undefined,{...global,expected}));
  assert.ok(!fs.existsSync(path.join(home,'.hermes','.env')));
  await assert.rejects(api.readGlobalEnv({...opts,hermesHome:'relative'}));
  fs.symlinkSync(global.hermesHome,path.join(home,'.hermes'));
  await assert.rejects(api.saveEnvVars({A:'bad'},undefined,opts));
});

test('never treats a mismatched assignment paste as a single unrelated value', () => {
  assert.deepEqual(api.parseSecretPaste('OTHER=ignore',['A']),{});
  assert.equal(api.parseSecretPaste('abcd==',['A']),null);
});

test('preflight rejects newly swapped files and stale launches and cleans up the staged write',async()=>{
  const {opts,write,root} = fixture();
  const target=write('.env','A=one');
  const expected=await api.readEnvSnapshot(target,opts);
  let active=true;
  const fsp={...fs.promises,writeFile:async(...args)=>{await fs.promises.writeFile(...args);active=false;}};
  await assert.rejects(api.saveEnvVars({A:'two'},target,{...opts,expected,fsp,current:()=>active}));
  assert.deepEqual(fs.readdirSync(root),['.env']);
  assert.equal(fs.readFileSync(target,'utf8'),'A=one');
  fs.renameSync(target,target+'.old');
  write('.env','A=one');
  await assert.rejects(api.saveEnvVars({A:'two'},target,{...opts,expected}));
});
