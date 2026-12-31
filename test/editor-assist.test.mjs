import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import { buildSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { langKeyFor } from '../src/panels/code-langs.js';

// Use the dock's extensions and real language packs in memory. Only the DOM
// container is replaced; commands, lazy packs, parsing and linting are real.
const entry = new URL('../src/panels/CodeEditor.jsx', import.meta.url);
const bundle = buildSync({ stdin: { loader: 'jsx', resolveDir: fileURLToPath(new URL('.', entry)),
  contents: readFileSync(entry, 'utf8') + `
    export { EditorState, Compartment, baseExtensions, loadEditorLanguage, EditorStatus, nextError, inspectError, setProjectProblems };
    export { language, syntaxTreeAvailable } from '@codemirror/language';
    export { TreeFragment } from '@lezer/common';
    export { forceLinting, forEachDiagnostic } from '@codemirror/lint';
    export { runScopeHandlers, ViewPlugin } from '@codemirror/view';
    export { undo } from '@codemirror/commands';
    export { autocompletion, completionStatus, currentCompletions, selectedCompletion } from '@codemirror/autocomplete';
  ` }, platform: 'node', external: ['react', 'lucide-react'], loader: { '.css': 'empty' }, bundle: true, write: false });
const require = createRequire(import.meta.url);
const mod = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(mod, require);
const { EditorState, Compartment, baseExtensions, loadEditorLanguage, ViewPlugin, language, syntaxTreeAvailable, forceLinting, forEachDiagnostic,
  runScopeHandlers, undo, autocompletion, completionStatus, currentCompletions, selectedCompletion } = mod.exports;

function open(path, text) {
  const view = { focus() {}, plugin: () => null, slot: new Compartment(),
    dispatch: spec => { view.state = spec.state || view.state.update(spec).state; } };
  view.state = EditorState.create({ doc: text, extensions: baseExtensions(view.slot, () => {}, path, text, () => {}) });
  return view;
}
async function loaded(path, text = '') {
  const view = open(path, text);
  await loadEditorLanguage(view, view.slot);
  return view;
}
function status(view) {
  return renderToStaticMarkup(React.createElement(mod.exports.EditorStatus, { view }));
}
async function lint(view, host = { plugin: spec => spec.create(view) }) {
  forceLinting(host);
  await Promise.resolve();
  const errors = [];
  forEachDiagnostic(view.state, (error, from, to) => errors.push({ ...error, from, to }));
  return errors;
}

test('pack resolution accounts for names, versioned interpreters and bounded content', () => {
  assert.equal(langKeyFor('bin/run', '#!/usr/bin/env -S python3.12 -u\nprint(1)'), 'python');
  assert.equal(langKeyFor('bin/run', 'const result = 1;'), 'js');
  assert.equal(langKeyFor('lib/types.mts'), 'ts');
  assert.equal(langKeyFor('README'), 'markdown');
  assert.equal(langKeyFor('notes.foo', ' '.repeat(4096) + 'def run():\n  pass'), null);
});

test('detecting a filename alone does not advertise a working parser', async () => {
  const view = open('example.py', 'value = ');
  assert.doesNotMatch(status(view), /Local syntax checks/);
  await loadEditorLanguage(view, view.slot);
  assert.match(status(view), /Local syntax checks/);
});

test('the real grammar and status follow an extensionless file', async () => {
  for (const [text, grammar, name] of [
    ['#!/usr/bin/env -S python3.12 -u\nprint(42)', 'python', 'Python'],
    ['#!/opt/bin/node\nconsole.log(1)', 'javascript', 'JavaScript'],
    ['\uFEFF#!/usr/bin/env ts-node\nconst value: number = 3;', 'typescript', 'TypeScript'],
    ['def run(value):\n    return value', 'python', 'Python'],
    ['const run = () => true;', 'javascript', 'JavaScript'],
    ['export interface Row { key: string }', 'typescript', 'TypeScript'],
    ['  {"answer": 42}', 'json', 'JSON'], ['[ {"active": true} ]', 'json', 'JSON'],
    ['<!doctype html>\n<html></html>', 'html', 'HTML'], ['<?xml version="1.0"?><doc/>', 'xml', 'XML'],
    ['fn main() {}', 'rust', 'Rust'], ['#include <iostream>\nint main() {}', 'cpp', 'C++'],
  ]) {
    const view = await loaded('bin/run', text);
    assert.equal(view.state.facet(language)?.name, grammar, text);
    assert.ok(status(view).includes(`>${name}</span>`), text);
  }
});

test('file names win over conflicting samples; dialects have distinct labels', async () => {
  for (const [path, name] of [
    ['src/view.TSX', 'TSX'], ['a.jsx', 'JSX'], ['view.mts', 'TypeScript'], ['app.cjs', 'JavaScript'],
    ['lib/stub.pyi', 'Python'], ['src/main.rs', 'Rust'], ['style.css', 'CSS'], ['file.svg', 'SVG'],
    ['docs/README.md', 'Markdown'], ['queries.sql', 'SQL'], ['data.json', 'JSON'], ['dir/config.jsonc', 'JSONC'],
    ['web/Dockerfile', 'Dockerfile'], ['app/Makefile', 'Makefile'], ['.bashrc', 'Shell'], ['.zshrc', 'Shell'],
    ['Cargo.toml', 'TOML'], ['workflow.yml', 'YAML'], ['lib\\view.cpp', 'C++'], ['setup.sh', 'Shell'],
  ]) assert.ok(status(await loaded(path, '#!/bin/python3\nprint(42)')).includes(`>${name}</span>`), path);
});

test('unrelated interpreters, prose and evidence beyond the sample stay plain text', async () => {
  for (const text of ['Please import the data.', 'A list:\n- one\n- two', '#!/usr/bin/other python\nconst n = 1;',
    ' '.repeat(5000) + 'def hidden():\n    pass']) {
    const view = await loaded('note.unknown', text);
    assert.equal(view.state.facet(language), null);
    assert.match(status(view), />Plain text<\/span>/);
  }
});

test('an edit and undo re-detect in place and invalidate an outstanding grammar load', async () => {
  const view = await loaded('run');
  const text = '#!/usr/bin/python3\nprint(1)';
  view.dispatch({ changes: { from: 0, insert: text }, selection: { anchor: text.length } });
  const old = mod.exports.loadEditorLanguage(view, view.slot);
  assert.match(status(view), />Python<\/span>/);
  assert.equal(view.state.selection.main.head, text.length);
  assert.ok(undo(view));
  await old;
  assert.equal(view.state.doc.length, 0);
  assert.equal(view.state.facet(language), null);
  assert.match(status(view), />Plain text<\/span>/);
});

test('strict JSON error jumps to the UTF-16 offset, clears on correction, and never flags JSONC', async () => {
  const source = '{"💡": true,\n "broken": }';
  const view = await loaded('config.json', source);
  const errors = await lint(view);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].from, source.indexOf('}'));
  assert.match(status(view), /<button[^>]*class="code-problems"[^>]*aria-label="1 error[^"\n]*next error/i);
  mod.exports.nextError(view);
  assert.equal(view.state.selection.main.from, errors[0].from);
  view.dispatch({ changes: { from: errors[0].from, insert: 'false' } });
  assert.deepEqual(await lint(view), []);
  assert.doesNotMatch(status(view), /code-problems/);
  const comments = '{\n  // comment\n  "item": 1,\n}';
  assert.equal((await lint(await loaded('package.json', comments))).length, 1);
  for (const path of ['settings.jsonc', 'tsconfig.base.json', 'jsconfig.json', '.vscode/settings.json',
    '.eslintrc', 'config.json5', 'site.vue', 'page.svelte', 'style.scss', 'style.sass', 'style.less', 'README.md', 'run.sh', 'notes.txt']) {
    assert.deepEqual(await lint(await loaded(path, comments)), [], path);
  }
});

test('grammar errors follow edits and undo without a compiler or interpreter', async () => {
  for (const [path, good, bad] of [
    ['lib.js', 'const ok = 1;', 'const broken = ;'],
    ['main.ts', 'interface Row { id: number }', 'const item: number = ;'],
    ['main.tsx', 'const v = <div />;', 'const v = <div;'],
    ['run', '#!/usr/bin/env python3\nprint(42)', '#!/usr/bin/env python3\ndef missing(:\n    pass'],
    ['main.rs', 'fn main() {}', 'fn main( { let n = ; }'],
    ['app.cpp', 'int main() { return 0; }', 'int main( { return 0; }'],
    ['app.css', 'body { color: black; }', 'body { color: black; '],
    ['site.html', '<ul><li>a<li>b</ul>', '<div></span>'],
    ['data.xml', '<doc>ok</doc>', '<doc></oops>'],
  ]) {
    const view = await loaded(path, good);
    assert.deepEqual(await lint(view), [], path);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: bad } });
    const errors = await lint(view);
    assert.ok(errors.length, path);
    for (const problem of errors) {
      assert.equal(problem.severity, 'error');
      assert.ok(problem.message.length > 5);
      assert.ok(problem.from >= 0 && problem.to >= problem.from && problem.to <= bad.length);
    }
    assert.ok(undo(view));
    assert.deepEqual(await lint(view), [], path);
  }
});

test('click the correct gutter marker, then wrap to the next syntax error without editing', async () => {
  const view = await loaded('work.js', 'const bad = ;\nconst alsoBad = ;');
  const doc = view.state.doc;
  const [first, second] = await lint(view);
  const hover = [];
  view.plugin = () => ({ activateHover: (_, offset) => hover.push(offset) });
  view.documentTop = 30;
  view.lineBlockAtHeight = y => doc.line(y >= 20 ? 2 : 1);
  const marker = { closest: () => marker, matches: () => true, getBoundingClientRect: () => ({ top: 51, height: 12 }) };
  mod.exports.inspectError(view, marker);
  assert.equal(view.state.selection.main.from, second.from);
  assert.equal(hover.at(-1), second.from);
  mod.exports.nextError(view);
  assert.equal(view.state.selection.main.from, first.from);
  assert.equal(hover.at(-1), first.from);
  assert.equal(view.state.doc, doc);
});

test('a project warning on the last line does not hide a syntax error at EOF', async () => {
  const view = await loaded('example.py', 'value = ');
  mod.exports.setProjectProblems(view, [{ line: 1, sev: 'warn', text: 'Review this assignment' }]);
  const both = await lint(view);
  assert.deepEqual(both.map(d => d.source), ['Project', 'Line 1']);
  assert.match(status(view), /1 error/);
  mod.exports.nextError(view);
  assert.equal(view.state.selection.main.from, view.state.doc.length);
});

test('project checks and local diagnostics coexist without overwriting or counting each other', async () => {
  const view = await loaded('main.js', 'const a = 1;\nconst amount =   ;');
  mod.exports.setProjectProblems(view, [{ line: 1, sev: 'warn', text: 'project-only warning' }]);
  const errors = await lint(view);
  assert.equal(errors.length, 2);
  assert.equal(errors[0].message, 'project-only warning');
  assert.equal(view.state.sliceDoc(errors[1].from, errors[1].to), ';');
  assert.match(status(view), /1 error/);
  view.dispatch({ changes: { from: errors[1].from, insert: '2' } });
  assert.deepEqual((await lint(view)).map(d => d.message), ['project-only warning']);
  assert.doesNotMatch(status(view), /code-problems/);
  mod.exports.setProjectProblems(view, []);
  assert.deepEqual(await lint(view), []);
});

test('an edit before a partial parse does not turn its cutoff into a real syntax error', async () => {
  const { TreeFragment } = mod.exports;
  const parser = (await loaded('long.js')).state.facet(language).parser;
  const prefix = 'const broken = ;\nfunction run() {\n' + '  work();\n'.repeat(193);
  const source = prefix + '  work();\n'.repeat(900) + '}\nconst last = ;';
  // Reproduce a slow first paint without depending on the runner's speed.
  const partial = parser.startParse(source);
  partial.stopAt(prefix.length - 1);
  let tree;
  do { tree = partial.advance(); } while (!tree);
  assert.ok(tree.length < source.length);
  const fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree, [], true),
    [{ fromA: 0, toA: 0, fromB: 0, toB: 1 }]);
  const errors = [];
  parser.parse(' ' + source, fragments).iterate({ enter(node) {
    if (node.type.isError) errors.push(node.from);
  } });
  assert.deepEqual(errors, [source.indexOf(';') + 1, source.lastIndexOf(';') + 1]);
});

const longScript = 'const broken = ;\nfunction run() {\n' + '  work();\n'.repeat(15_360) + '}\nconst last = ;';
test('idle parsing checks both ends of a long script and cancels stale work', async () => {
  const view = await loaded('long.js', longScript);
  const idle = new Set(), plugins = new Map();
  view.dom = { ownerDocument: { defaultView: {
    requestIdleCallback(run) { idle.add(run); return run; }, cancelIdleCallback(run) { idle.delete(run); },
  } } };
  view.plugin = spec => {
    if (!plugins.has(spec)) plugins.set(spec, spec.create(view));
    return plugins.get(spec);
  };
  const dispatch = view.dispatch;
  view.dispatch = spec => {
    const startState = view.state;
    dispatch(spec);
    const { state } = view;
    for (const plugin of plugins.values()) plugin.update?.({ startState, state, docChanged: startState.doc !== state.doc });
  };
  try {
    assert.deepEqual(await lint(view, view), []);
    assert.ok(!syntaxTreeAvailable(view.state));
    const [stale] = idle;
    view.dispatch({ changes: { from: longScript.indexOf(';'), insert: '1' } });
    assert.equal(idle.size, 0);
    await lint(view, view);
    stale({ timeRemaining: () => 5 });
    assert.equal(idle.size, 1);
    let calls = 0;
    for (const run of idle) {
      assert.ok(++calls <= 300);
      idle.delete(run);
      run({ timeRemaining: () => 5 });
    }
    assert.deepEqual((await lint(view, view)).map(e => e.from), [longScript.lastIndexOf(';') + 1]);
    assert.ok(syntaxTreeAvailable(view.state));
  } finally { for (const plugin of plugins.values()) plugin.destroy?.(); }
  assert.deepEqual(await lint(await loaded('huge.js', longScript.repeat(2))), []);
});

const press = (view, key, shiftKey = false) => runScopeHandlers(view, { key, shiftKey }, 'editor');
async function type(view, insert) {
  const from = view.state.doc.length;
  view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.type' });
  if (completionStatus(view.state) === 'pending') {
    autocompletion().find(extension => extension instanceof ViewPlugin).create(view);
    await Promise.resolve();
  }
  return currentCompletions(view.state).map(option => option.label);
}

test('Tab immediately accepts the selected completion with one undo step', async () => {
  const view = await loaded('main.py');
  await type(view, 'prin');
  assert.equal(selectedCompletion(view.state)?.label, 'print');
  assert.ok(press(view, 'Tab'));
  assert.equal(view.state.doc.toString(), 'print');
  assert.equal(completionStatus(view.state), null);
  assert.ok(undo(view));
  assert.equal(view.state.doc.toString(), 'prin');
});

test('same-file identifiers work with arrows, do not leak across files, and ignore comments and strings', async () => {
  const source = 'launchPreview launchProject launchProject\n';
  const view = await loaded('tasks.txt', source);
  assert.deepEqual(await type(view, 'laun'), ['launchPreview', 'launchProject']);
  assert.ok(press(view, 'ArrowDown'));
  assert.equal(selectedCompletion(view.state)?.label, 'launchProject');
  assert.ok(press(view, 'Tab'));
  assert.equal(view.state.doc.toString(), source + 'launchProject');
  assert.deepEqual(await type(await loaded('other.txt'), 'laun'), []);
  const code = await loaded('main.js', '// previewComment\nconst item = { previewName: "previewValue" };\nitem.');
  assert.deepEqual(await type(code, 'previ'), ['previewName']);
  assert.ok(press(code, 'Tab'));
  assert.equal(code.state.doc.line(3).text, 'item.previewName');
});

test('native completions, file identifiers and supplemental language words work together', async () => {
  for (const [path, source, prefix, expected] of [
    ['app.js', 'const customEntry = 3;\n', 'customE', 'customEntry'],
    ['app.js', '', 'cons', 'const'], ['app.ts', '', 'conso', 'console'],
    ['app.jsx', 'console.', 'lo', 'log'], ['script.py', '', 'retu', 'return'],
    ['data.json', '{"ready": ', 'tru', 'true'], ['lib.rs', '', 'stru', 'struct'],
    ['lib.cpp', '', 'namesp', 'namespace'], ['run', '#!/bin/bash\n', 'expo', 'export'],
  ]) {
    const options = await type(await loaded(path, source), prefix);
    assert.equal(options.filter(label => label === expected).length, 1, `${path}: ${options}`);
  }
  assert.deepEqual(await type(await loaded('main.js', 'const localVariable = 3;\n// '), 'localV'), []);
  assert.deepEqual(await type(await loaded('main.py'), 'conso'), []);
});

test('Escape cancels, Tab and Shift-Tab indent normally, Enter keeps a newline', async () => {
  const view = await loaded('name.txt', 'projectName\n');
  await type(view, 'proje');
  assert.equal(completionStatus(view.state), 'active');
  assert.ok(press(view, 'Escape'));
  assert.equal(completionStatus(view.state), null);
  assert.ok(press(view, 'Tab'));
  assert.equal(view.state.doc.toString(), 'projectName\n  proje');
  assert.ok(press(view, 'Tab', true));
  assert.equal(view.state.doc.toString(), 'projectName\nproje');
  await type(view, 'c');
  assert.equal(completionStatus(view.state), 'active');
  assert.ok(press(view, 'Enter'));
  assert.equal(view.state.doc.toString(), 'projectName\nprojec\n');
});

test('fully typed words fall through to indent, while snippets and Emmet still expand', async () => {
  const view = await loaded('main.py');
  await type(view, 'prin');
  await type(view, 't');
  assert.ok(press(view, 'Tab'));
  assert.equal(view.state.doc.toString(), '  print');
  assert.equal(completionStatus(view.state), null);
  assert.ok(undo(view));
  assert.equal(view.state.doc.toString(), 'print');
  const snippet = await loaded('main.py');
  await type(snippet, 'def');
  assert.ok(press(snippet, 'Tab'));
  assert.equal(snippet.state.doc.line(1).text, 'def name(params):');
  assert.ok(press(snippet, 'Tab'));
  assert.equal(snippet.state.sliceDoc(snippet.state.selection.main.from, snippet.state.selection.main.to), 'params');
  const markup = await loaded('index.html');
  await type(markup, 'p');
  assert.ok(press(markup, 'Tab'));
  assert.equal(markup.state.doc.toString(), '<p></p>');
});
