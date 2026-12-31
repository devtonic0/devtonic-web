import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import path from 'path-browserify';
import { compileFunction } from 'node:vm';
import { EventEmitter } from 'node:events';
import { transformSync } from 'esbuild';
import React from 'react';
import * as layout from '../src/dock-layout.mjs';
import * as onboarding from '../src/platform/onboarding-model.js';

// Exercise the panel callbacks without a window, real files or a provider.
const source = readFileSync(new URL('../src/panels/Code.jsx', import.meta.url), 'utf8');
const boot = compileFunction(transformSync(source, { loader: 'jsx', format: 'cjs' }).code,
  ['module', 'require', 'window', 'process', 'setTimeout', 'clearTimeout', 'alert']);
const appSource = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
const bootApp = compileFunction(transformSync(appSource, { loader: 'jsx', format: 'cjs' }).code,
  ['module', 'require', 'window', 'localStorage']);
const tick = () => new Promise(resolve => setImmediate(resolve));

function stateHooks() {
  const slots = [];
  let index;
  const useRef = value => slots[index++] ??= { current: value };
  const useState = initial => {
    const id = index++;
    if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial;
    return [slots[id], value => { slots[id] = typeof value === 'function' ? value(slots[id]) : value; }];
  };
  return { useRef, useState, reset: () => { index = 0; } };
}

function findProps(node, match) {
  if (!node) return;
  if (match(node)) return node.props;
  if (Array.isArray(node)) return node.map(child => findProps(child, match)).find(Boolean);
  return findProps(node.props?.children, match);
}

// Run App's actual navigation and setup callbacks against the editor bus, but
// don't mount the dock, start effects or touch the filesystem or Git.
function projectApp(bus, root) {
  const { useRef, useState, reset } = stateHooks();
  const mod = {}, switched = [];
  const Empty = () => null;
  const imports = {
    react: { ...React, useRef, useState, useEffect() {} },
    './store.js': { bus, projectRoot: root, loadSettings: () => ({}),
      setProject(next) { switched.push(next); bus.emit('project', next); } },
    './dock-layout.mjs': layout, './platform/onboarding-model.js': onboarding,
    './platform/hermes.js': { hermesFound: () => true }, './platform/web.js': { pickFolder: async () => '/picked' },
    './panels/lazy.jsx': { lazyPanel: () => Empty },
    './panels/Agents.jsx': { __esModule: true, default: Empty, CurrentTasks: Empty },
  };
  const fs = { promises: { mkdir: async () => {}, access: async file => {
    if (file.startsWith('/picked/new-project/')) throw new Error('not configured');
  } } };
  const child_process = { execFile: (_cmd, _args, _opts, done) => done() };
  bootApp(mod, id => imports[id] ?? Empty, { require: id => ({ fs, path, child_process })[id] }, { getItem: () => null });
  function render(match) {
    reset();
    return findProps(mod.exports.default(), match);
  }
  return { switched, nav: () => render(n => n.props?.actions), setup: () => render(n => n.props?.root),
    name: () => render(n => n.props?.defaultValue === 'new-project') };
}

function panel({ holdWrites = false, discard = false, windows = false, hits = ['./first.py'] } = {}) {
  const native = windows ? win32 : posix;
  const root = windows ? 'C:\\p' : '/p';
  const events = new Map(), keys = new Map(), timers = new Set();
  const effects = [], pending = [], saved = [], remote = [];
  const { useRef, useState, reset } = stateHooks();
  const useCallback = (fn, deps) => {
    const slot = useRef(null);
    if (!slot.current || deps.some((d, i) => d !== slot.current.deps[i])) slot.current = { fn, deps };
    return slot.current.fn;
  };
  const useEffect = (run, deps) => {
    const slot = useRef(null), old = slot.current;
    if (deps && old && deps.every((value, i) => value === old.deps?.[i])) return;
    effects.push(() => { old?.cleanup?.(); slot.current = { deps, cleanup: run() }; });
  };
  const bus = { on(key, fn) { events.set(key, fn); return () => events.delete(key); },
    emit(key, data) { events.get(key)?.(data); } };
  const scanTree = () => ({ nodes: [], links: [] });
  const files = { [native.join(root, 'first.py')]: 'firstName', [native.join(root, 'second.js')]: 'secondName' };
  const writes = [], alerts = [], confirms = [];
  const read = p => files[native.normalize(p)];
  function writeFile(p, text) {
    saved.push([p, text]);
    const commit = () => { files[native.normalize(p)] = text; };
    if (!holdWrites) return commit();
    return new Promise((resolve, reject) => writes.push({ resolve() { commit(); resolve(); }, reject }));
  }
  const fs = { promises: { writeFile, readFile: async p => read(p),
    access: async p => { if (p !== root + '/package.json') throw new Error('missing'); } } };
  const searches = [];
  const child_process = { spawn() {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    searches.push(child);
    return child;
  }, execFile(command, args, options, done) {
    if (command === 'rg') return done(null, args.at(-2) === 'Name' ? hits.map(file => `${file}:1:Name`).join('\n') : '');
    assert.equal(command, 'node');
    assert.deepEqual(args, ['--check', path.join(root, 'second.js')]);
    done(null, '', native.join(root, 'second.js') + ':1\nSyntaxError');
  } };
  const fixes = [];
  const win = {
    require: id => ({ fs, path, os: { homedir: () => '/project' }, child_process })[id],
    addEventListener: (key, fn) => keys.set(key, fn), removeEventListener: key => keys.delete(key),
    confirm: text => { confirms.push(text); return discard; },
  };
  function CodeEditor() {}
  const imports = {
    react: { ...React, useState, useRef, useEffect, useLayoutEffect: useEffect, useCallback, useMemo: fn => fn() },
    './CodeEditor.jsx': CodeEditor, 'lucide-react': new Proxy({}, { get: () => 'span' }),
    '../platform/hermes.js': { hermesPath: () => 'test' }, '../llm.js': { ghostComplete: args => remote.push(args),
      fixProblem: () => new Promise(resolve => fixes.push(resolve)) },
    '../store.js': { bus, projectRoot: root, scanTree, scanTreeAsync: async () => scanTree(),
      readFileSafe: read, readFileSafeAsync: p => new Promise(resolve => pending.push(() => resolve(read(p)))) },
  };
  const mod = {};
  boot(mod, id => imports[id], win, { env: {}, platform: windows ? 'win32' : 'linux' },
    fn => { timers.add(fn); return fn; }, fn => timers.delete(fn), text => alerts.push(text));
  function render(match = node => node.type === CodeEditor) {
    reset();
    const tree = mod.exports.default();
    for (const run of effects.splice(0)) run();
    return findProps(tree, match);
  }
  render();
  const open = name => events.get('open-file')(path.join(root, name));
  async function load(name = 'first.py') {
    open(name);
    pending.shift()();
    await Promise.resolve();
    return render();
  }
  const input = () => render(n => n.props?.placeholder === 'Search code…');
  function replace() {
    input().onChange({ target: { value: 'Name' } });
    render(n => n.props?.title === 'search & replace').onClick();
    render(n => n.props?.placeholder === 'replace with…').onChange({ target: { value: 'Value' } });
    return render(n => n.props?.className === 'send-btn replace-btn').onClick();
  }
  return { render, pending, saved, remote, fixes, searches, open, load, writes, alerts, confirms, files, replace, input,
    status: () => render(n => n.props?.className === 'ai-status')?.children,
    dirty: () => !render(n => n.props?.title === 'Ctrl+S').disabled,
    app: () => projectApp(bus, root),
    save: () => keys.get('keydown')({ ctrlKey: true, key: 's', preventDefault() {} }),
    idle: async () => { for (const fn of timers) await fn(); } };
}

test('opening and editing code never sends a continuation request, even after idle', async () => {
  const p = panel();
  p.open('first.py');
  p.pending.shift()?.();
  await Promise.resolve();
  const editor = p.render();
  assert.equal(editor.value, 'firstName');
  editor.onChange('firstName\nfirstN');
  p.render();
  await p.idle();
  assert.deepEqual(p.remote, []);
  p.save();
  assert.deepEqual(p.saved, [['/p/first.py', 'firstName\nfirstN']]);
});

test('the open-file listener respects the current dirty buffer when discard is declined', async () => {
  const p = panel();
  p.open('first.py');
  p.pending.shift()?.();
  await Promise.resolve();
  p.render().onChange('unsaved');
  p.render();
  p.open('second.js');
  p.pending.shift()?.();
  await Promise.resolve();
  assert.equal(p.render().value, 'unsaved');
});

test('Ctrl+S queues an undo to the last saved text until the earlier write finishes', async () => {
  const p = panel({ holdWrites: true });
  (await p.load()).onChange('edit');
  p.render(); p.save();
  p.render().onChange('firstName');
  p.render(); p.save();
  assert.deepEqual(p.saved, [['/p/first.py', 'edit']]);
  p.writes.shift().resolve();
  await tick();
  assert.deepEqual(p.saved, [['/p/first.py', 'edit'], ['/p/first.py', 'firstName']]);
  assert.ok(p.dirty());
  assert.notEqual(p.status(), '✓ saved');
  p.writes.shift().resolve();
  await tick();
  assert.equal(p.files['/p/first.py'], 'firstName');
  assert.equal(p.dirty(), false);
  assert.equal(p.status(), '✓ saved');
});

test('undo during a save still prompts on switch; a late success cannot mark the undo saved', async () => {
  const p = panel({ holdWrites: true });
  (await p.load()).onChange('edit');
  p.render(); p.save();
  p.render().onChange('firstName');
  p.render(); p.open('second.js');
  p.writes.shift().resolve();
  await tick();
  assert.equal(p.confirms.length, 1);
  assert.equal(p.pending.length, 0);
  assert.equal(p.render().value, 'firstName');
  assert.ok(p.dirty());
  assert.notEqual(p.status(), '✓ saved');
});

test('saves serialize and coalesce explicit snapshots, survive errors and allow retry', async () => {
  const p = panel({ holdWrites: true });
  await p.load();
  for (const text of ['first', 'superseded', '']) {
    p.render().onChange(text);
    p.render(); p.save();
  }
  assert.deepEqual(p.saved, [['/p/first.py', 'first']]);
  p.writes.shift().reject(new Error('first failed'));
  await tick();
  assert.deepEqual(p.saved, [['/p/first.py', 'first'], ['/p/first.py', '']]);
  p.writes.shift().reject(new Error('disk full'));
  await tick();
  assert.ok(p.dirty());
  assert.match(p.status(), /disk full/);
  p.save();
  p.writes.shift().resolve();
  await tick();
  assert.equal(p.files['/p/first.py'], '');
  assert.equal(p.dirty(), false);
  assert.equal(p.status(), '✓ saved');
});

test('declining a project switch keeps the second explicit save queued on the original file', async () => {
  const p = panel({ holdWrites: true });
  const app = p.app();
  (await p.load()).onChange('A'); p.save();
  p.render().onChange('B'); p.save();
  assert.deepEqual(p.saved, [['/p/first.py', 'A']]);
  await app.nav().actions.switch('/other');
  p.writes.shift().resolve();
  await tick();
  assert.deepEqual(p.saved, [['/p/first.py', 'A'], ['/p/first.py', 'B']]);
  assert.deepEqual(app.switched, []);
  assert.equal(app.nav().project, '/p');
  assert.match(p.confirms[0], /discard.*queued saves/i);
  assert.equal(p.render().value, 'B');
  assert.ok(p.dirty());
  await app.nav().actions.pick();
  await tick();
  assert.deepEqual(app.switched, []);
  assert.equal(p.confirms.length, 2);
  p.writes.shift().resolve();
  await tick();
  assert.equal(p.files['/p/first.py'], 'B');
  assert.equal(p.dirty(), false);
  await app.nav().actions.switch('/other');
  assert.deepEqual(app.switched, ['/other']);
  assert.equal(app.nav().project, '/other');
  assert.equal(p.confirms.length, 2);
  assert.equal(p.render(), undefined);
});

test('new project setup and same-project rescan check for unsaved edits at completion', async () => {
  const p = panel();
  const app = p.app();
  await p.load();
  await app.nav().actions.create();
  app.name().onKeyDown({ key: 'Enter', target: { value: 'new-project' } });
  await tick();
  assert.equal(app.setup().root, '/picked/new-project');
  p.render().onChange('draft');
  app.setup().onDone();
  assert.deepEqual(app.switched, []);
  app.nav().actions.scan();
  assert.equal(app.setup().root, '/p');
  app.setup().onDone();
  assert.deepEqual(app.switched, []);
  assert.equal(app.nav().project, '/p');
  assert.equal(p.confirms.length, 2);
  assert.equal(p.render().value, 'draft');
});

test('explicit file and project discards retire queued saves and ignore late replies', async () => {
  const p = panel({ holdWrites: true, discard: true });
  (await p.load()).onChange('first');
  p.render(); p.save();
  p.render().onChange('discarded');
  p.render(); p.save();
  (await p.load('second.js')).onChange('second');
  p.render(); p.save();
  p.writes.shift().reject(new Error('stale error'));
  await tick();
  assert.deepEqual(p.saved, [['/p/first.py', 'first'], ['/p/second.js', 'second']]);
  assert.ok(p.dirty());
  assert.equal(p.status(), undefined);
  const app = p.app();
  p.render().onChange('discard on switch'); p.save();
  await app.nav().actions.switch('/other');
  p.writes.shift().resolve();
  await tick();
  assert.deepEqual(app.switched, ['/other']);
  assert.equal(p.confirms.length, 2);
  assert.match(p.confirms[1], /discard.*queued saves/i);
  assert.deepEqual(p.saved, [['/p/first.py', 'first'], ['/p/second.js', 'second']]);
  assert.equal(p.render(), undefined);
  assert.equal(p.status(), undefined);
});

test('reopening the same path waits for its outstanding write, not an obsolete read', async () => {
  const p = panel({ holdWrites: true, discard: true });
  (await p.load()).onChange('in flight');
  p.render(); p.save();
  await p.load('second.js');
  p.open('first.py');
  assert.equal(p.pending.length, 0);
  p.writes.shift().resolve();
  await tick();
  p.pending.shift()();
  await tick();
  assert.equal(p.render().value, 'in flight');
  assert.equal(p.dirty(), false);
});

test('Replace All rejects a dirty later target before writing any files, including Windows hits', async () => {
  for (const windows of [false, true]) {
    const p = panel({ windows, hits: ['./second.js', windows ? '.\\first.py' : './first.py'] });
    (await p.load()).onChange('draft');
    await p.replace();
    assert.deepEqual(p.saved, []);
    assert.deepEqual(p.alerts, []);
    assert.match(p.status(), /save.*replac/i);
    assert.equal(p.render().value, 'draft');
  }
});

test('a new search suppresses stale results and alerts, not a clean active replacement', async () => {
  const p = panel({ windows: true, holdWrites: true, hits: ['.\\first.py', './first.py'] });
  await p.load();
  const replacing = p.replace();
  await tick();
  p.input().onChange({ target: { value: 'different' } });
  for (const write of p.writes) write.resolve();
  await replacing;
  assert.equal(p.render().value, 'firstValue');
  assert.equal(p.dirty(), false);
  assert.equal(p.saved.length, 1);
  assert.equal(p.files['C:\\p\\first.py'], 'firstValue');
  assert.equal(p.input().value, 'different');
  assert.deepEqual(p.alerts, []);
});

test('a late replacement cannot overwrite a newer edit or selection', async () => {
  for (const switchFile of [false, true]) {
    const p = panel({ holdWrites: true });
    await p.load();
    const replacing = p.replace();
    await tick();
    if (switchFile) await p.load('second.js');
    else p.render().onChange('newer edit');
    p.writes.shift().resolve();
    await replacing;
    assert.equal(p.render().value, switchFile ? 'secondName' : 'newer edit');
    assert.equal(p.dirty(), !switchFile);
  }
});

test('a save made during a replacement writes last and preserves subsequent unsaved edits', async () => {
  const p = panel({ holdWrites: true });
  await p.load();
  const replacing = p.replace();
  await tick();
  p.render().onChange('save this');
  p.render(); p.save();
  p.render().onChange('keep editing');
  assert.deepEqual(p.saved, [['/p/first.py', 'firstValue']]);
  p.writes.shift().resolve();
  await replacing;
  await tick();
  p.writes.shift().resolve();
  await tick();
  assert.equal(p.files['/p/first.py'], 'save this');
  assert.equal(p.render().value, 'keep editing');
  assert.ok(p.dirty());
  assert.notEqual(p.status(), '✓ saved');
});

test('Windows Problems recognizes the active dirty file and refuses an AI fix', async () => {
  const p = panel({ windows: true });
  (await p.load('second.js')).onChange('draft');
  await p.render(n => n.props?.children === '▲ problems').onClick();
  assert.equal(p.render().problems.length, 1);
  p.render(n => n.props?.title === 'Fix with AI').onClick();
  await tick();
  assert.equal(p.fixes.length, 0);
  assert.match(p.status(), /save.*fix/i);
});

test('a pending read never exposes a previous file under a new name, nor survives a project switch', async () => {
  const p = panel();
  p.open('first.py');
  p.pending.shift()();
  await Promise.resolve();
  assert.equal(p.render().value, 'firstName');
  p.open('second.js');
  const waiting = p.render();
  assert.notEqual(waiting?.path, '/p/second.js');
  p.save();
  assert.deepEqual(p.saved, []);
  await p.app().nav().actions.switch('/other');
  p.pending.shift()();
  await Promise.resolve();
  assert.equal(p.render(), undefined);
  p.open('first.py');
  p.open('second.js');
  p.pending.pop()();
  await Promise.resolve();
  p.pending.pop()();
  await Promise.resolve();
  assert.equal(p.render().value, 'secondName');
});

test('only a requested project check runs a tool; an AI fix cannot overwrite later edits', async () => {
  const p = panel();
  p.open('second.js');
  p.pending.shift()();
  await Promise.resolve();
  await p.render(n => n.props?.children === '▲ problems').onClick();
  const fix = p.render(n => n.props?.title === 'Fix with AI').onClick();
  await Promise.resolve();
  p.render().onChange('new content');
  p.fixes.shift()('late fix');
  await fix;
  assert.deepEqual(p.saved, []);
  assert.equal(p.render().value, 'new content');
});

test('AI search is explicit and a late reply cannot replace a new query', () => {
  const { render, searches } = panel();
  render(n => n.props?.title === 'Text search (ripgrep)').onClick();
  const input = () => render(n => n.props?.placeholder === 'Ask about code…');
  input().onChange({ target: { value: 'first query' } });
  assert.equal(searches.length, 0);
  input().onKeyDown({ key: 'Enter' });
  assert.equal(searches.length, 1);
  input().onChange({ target: { value: 'new query' } });
  searches[0].stdout.emit('data', 'stale.js:5 — old match');
  searches[0].emit('close');
  assert.equal(render(n => n.props?.className === 'hit-file'), undefined);
});
