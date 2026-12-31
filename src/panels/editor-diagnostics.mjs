import { Compartment } from '@codemirror/state';
import { ensureSyntaxTree, language, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { forEachDiagnostic, linter, lintGutter } from '@codemirror/lint';
import { activateHover, ViewPlugin } from '@codemirror/view';

export const errorLimit = 20;
export const maxLength = 256 * 1024;
const delay = 300;

function problem(doc, from, to, message) {
  const line = doc.lineAt(from);
  // Highlight a whole character when possible. At EOL use a point marker
  // rather than selecting the newline or the next line.
  if (from === to && from < line.to) to += line.text.codePointAt(from - line.from) > 0xffff ? 2 : 1;
  return { from, to: Math.min(line.to, to), severity: 'error', message, source: `Line ${line.number}` };
}

function syntaxMessage(doc, cursor) {
  const token = doc.sliceString(cursor.from, Math.min(cursor.to, cursor.from + 24)).trim();
  if (cursor.name === 'MismatchedCloseTag') return `Unmatched closing tag “${token}”.`;
  if (!token && /(?:^|[^=<>!])=\s*$/.test(doc.sliceString(Math.max(0, cursor.from - 80), cursor.from))) {
    return 'Expected a value after “=”.';
  }
  const parent = cursor.node.parent?.name || 'syntax';
  const context = parent.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return token ? `Unexpected “${token}” in ${context}.`
    : `Incomplete ${context}. Check for a missing value or delimiter.`;
}

function onIdle(win, run) {
  if (win.requestIdleCallback && win.cancelIdleCallback) {
    const id = win.requestIdleCallback(run, { timeout: 250 });
    return () => win.cancelIdleCallback(id);
  }
  const id = win.setTimeout(run, 16);
  return () => win.clearTimeout(id);
}

// CodeMirror can stop 100k past the viewport. Only the debounced tree
// checker requests extra work, and only for the current document/grammar.
const grammarChanged = ({ startState, state }) => startState.facet(language) !== state.facet(language);
const maxSlices = 256;
const finishParsing = ViewPlugin.define(view => {
  let cancel, remaining = maxSlices;
  function schedule() {
    if (cancel || !remaining) return;
    const ticket = onIdle(view.dom.ownerDocument.defaultView, deadline => {
      if (cancel !== ticket) return;
      cancel = null;
      remaining--;
      const { state } = view;
      const budget = Math.max(1, Math.min(8, deadline?.timeRemaining() ?? 8));
      const tree = ensureSyntaxTree(state, state.doc.length, budget);
      if (!tree) return schedule();
      // Publish once at EOF. The linter's needsRefresh observes this change.
      if (tree !== syntaxTree(state)) view.dispatch({});
    });
    cancel = ticket;
  }
  function reset() {
    cancel?.();
    cancel = null;
    remaining = maxSlices;
  }
  return {
    schedule,
    update(update) {
      if (update.docChanged || grammarChanged(update)) reset();
    },
    destroy: reset,
  };
});

function treeErrors(view) {
  const { state } = view;
  const { doc } = state;
  if (!doc.length || doc.length > maxLength) return [];
  const tree = syntaxTree(state);
  // Partial parses contain synthetic recovery nodes. Don't flag a false EOF.
  if (tree.length !== doc.length || !syntaxTreeAvailable(state)) {
    view.plugin(finishParsing)?.schedule();
    return [];
  }
  const errors = [];
  const cursor = tree.cursor();
  let through = -1;
  do {
    // HTML/XML retain mismatches as regular nodes, not recovery nodes.
    if (cursor.from <= through || (!cursor.type.isError && cursor.name !== 'MismatchedCloseTag')) continue;
    errors.push(problem(doc, cursor.from, cursor.to, syntaxMessage(doc, cursor)));
    through = doc.lineAt(cursor.from).to;
  } while (errors.length < errorLimit && cursor.next());
  return errors;
}

function jsonErrors(view, parseJSON) {
  const { doc } = view.state;
  if (!doc.length || doc.length > maxLength) return [];
  const [error] = parseJSON(view);
  if (!error) return [];
  // Some engines omit positions; prefer a parser recovery point to offset 0.
  let { from, message } = error;
  if (!from && !/at (?:position|line) \d+/.test(message)) {
    from = /unexpected end/i.test(message) ? doc.length : treeErrors(view)[0]?.from ?? 0;
  }
  return [problem(doc, from, from, message.slice(0, 180))];
}

const config = { delay, needsRefresh: update => grammarChanged(update) ||
  (syntaxTree(update.startState) !== syntaxTree(update.state) && syntaxTreeAvailable(update.state)) };
export const jsonChecks = parseJSON => [finishParsing, linter(view => jsonErrors(view, parseJSON), config)];
export const syntaxChecks = [finishParsing, linter(treeErrors, config)];

// A second lint source, not setDiagnostics: showing/hiding the explicit
// project check must never replace the live parser's results or rerun tools.
const project = new Compartment();
const projectSource = problems => linter(({ state: { doc } }) => problems.map(p => {
  const { from, to } = doc.line(Math.min(doc.lines, Math.max(1, p.line || 1)));
  // CodeMirror stops decorating at EOF. Mark the last line at its start
  // so a separate missing-value diagnostic at the end remains reachable.
  return { from, to: to === doc.length ? from : to,
    severity: p.sev === 'error' ? 'error' : 'warning', message: p.text, source: 'Project' };
}), { delay });
export const diagnostics = [lintGutter(), project.of(projectSource([]))];
export function setProjectProblems(view, problems) {
  view.dispatch({ effects: project.reconfigure(projectSource(problems || [])) });
}

export function localErrors(state) {
  const ranges = [];
  forEachDiagnostic(state, (d, from, to) => {
    if (d.source !== 'Project') ranges.push({ anchor: from, head: to });
  });
  return ranges;
}
function explain(view, from) {
  activateHover(view, from, 1, { until: tr => tr.docChanged || !!tr.selection });
}
function showError(view, range) {
  if (!range) return;
  view.dispatch({ selection: range, scrollIntoView: true });
  view.focus();
  explain(view, range.anchor);
}
export function nextError(view) {
  if (view.composing) return;
  const ranges = localErrors(view.state);
  showError(view, ranges.find(r => r.anchor > view.state.selection.main.to) || ranges[0]);
}
export function inspectError(view, target) {
  const marker = target.closest('.cm-lint-marker, .cm-lintRange-error, .cm-lintPoint');
  if (!marker || view.composing) return;
  // Clicking underlined text must leave the caret where the user put it.
  if (!marker.matches('.cm-lint-marker')) return explain(view, view.posAtDOM(marker));
  const { top, height } = marker.getBoundingClientRect();
  const line = view.lineBlockAtHeight(top + height / 2 - view.documentTop);
  let range;
  forEachDiagnostic(view.state, (_, from, to) => {
    if (!range && from >= line.from && from <= line.to) range = { anchor: from, head: to };
  });
  showError(view, range);
}
