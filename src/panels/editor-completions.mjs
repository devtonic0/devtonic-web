import { EditorState, Prec } from '@codemirror/state';
import { language, syntaxTree } from '@codemirror/language';
import { keymap } from '@codemirror/view';
import { acceptCompletion, autocompletion, completeAnyWord, completionKeymap, ifNotIn,
  pickedCompletion, selectedCompletion } from '@codemirror/autocomplete';
import { currentLanguage } from './editor-language.mjs';
import { maxLength } from './editor-diagnostics.mjs';

// Supplement the native language sources without querying a provider,
// inspecting the host's globals or importing project code.
const javascript = 'async await console undefined Array Boolean Date Error JSON Map Math Number Object Promise Set String';
const typescript = javascript + ' boolean number string unknown never readonly keyof satisfies';
const c = 'break case char const continue default double else enum float for if include int long return sizeof static struct switch typedef unsigned void while';
const cpp = c + ' auto bool catch class constexpr namespace new nullptr private protected public template throw try using virtual';
const json = 'true false null';
const words = {
  JavaScript: javascript, JSX: javascript, TypeScript: typescript, TSX: typescript,
  Python: 'and as assert async await break continue del elif else except finally global in is lambda nonlocal not or pass raise return with yield',
  Rust: 'async await break const continue crate else enum false fn for if impl let loop match mod move mut pub ref return self static struct trait true type unsafe use where while',
  C: c, 'C++': cpp, 'C/C++': cpp, JSON: json, JSONC: json, JSON5: json,
  Shell: 'case done echo elif else esac exit export false function local printf read return then true until while',
  Go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
};

function fileSuggestions(context) {
  const { state, pos, explicit } = context;
  if (state.readOnly || state.doc.length > maxLength || !state.selection.main.empty) return null;
  const token = context.matchBefore(/[\p{ID_Continue}$]+$/u);
  const prefix = token?.text.toLowerCase() || '';
  if (!explicit && prefix.length < 2) return null;
  const from = token?.from ?? pos;
  const { name } = currentLanguage(state);
  const before = state.sliceDoc(Math.max(0, from - 16), from);
  let extra = words[name];
  if (before.endsWith('.')) {
    extra = /\bconsole\.$/.test(before) && (extra === javascript || extra === typescript)
      ? 'debug error info log table time timeEnd warn' : null;
  }
  const options = new Map();
  for (const label of extra?.split(' ') || []) {
    if (label !== token?.text) options.set(label, { label, type: 'keyword', boost: -1 });
  }
  function add(label) {
    if (options.size >= 256 || options.has(label) || label.length <= prefix.length || label.length > 80) return;
    // A label-only candidate merges with richer native symbol information.
    if (label.toLowerCase().startsWith(prefix) && /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(label)) {
      options.set(label, { label });
    }
  }
  if (!state.facet(language) || name === 'Markdown' || name === 'MDX') {
    for (const { label } of completeAnyWord(context)?.options || []) add(label);
  } else if (!name.startsWith('JSON')) {
    // Use nearby identifier nodes, not literal values or comment text.
    syntaxTree(state).iterate({ from: Math.max(0, pos - 32768), to: pos + 32768, enter(node) {
      if (node.from !== from && node.to - node.from <= 80 && /(?:Name|Identifier|Definition)$/.test(node.name)) {
        add(state.sliceDoc(node.from, node.to));
      }
    } });
  }
  return options.size ? { from, options: [...options.values()],
    validFor: (text, _from, _to, next) => currentLanguage(next).name === name && !options.has(text) &&
      text.toLowerCase().startsWith(prefix) && /^[\p{ID_Continue}$]+$/u.test(text) } : null;
}

const localNames = ifNotIn(['Comment', 'BlockComment', 'LineComment', 'String', 'StringLiteral', 'FormatString',
  'TemplateString', 'RegExp', 'JSXText', 'JSXAttributeValue', 'AttributeValue', 'VariableDefinition', 'TypeDefinition'],
  fileSuggestions);

function tabHint() {
  const key = document.createElement('kbd');
  key.className = 'cm-completion-tab';
  key.textContent = 'Tab';
  key.title = 'Accept suggestion';
  return key;
}

// Native sources can keep a fully typed word (e.g. Python's print) selected.
// Check the actual replacement rather than guessing the source's token range.
const skipIdentical = EditorState.changeFilter.of(tr => {
  const option = tr.annotation(pickedCompletion);
  return !option || typeof option.apply === 'function' || !tr.newDoc.eq(tr.startState.doc);
});
function acceptSuggestion(view) {
  const { state } = view;
  if (view.composing || !acceptCompletion(view)) return false;
  return view.state.doc !== state.doc || typeof selectedCompletion(state)?.apply === 'function';
}

export const predictions = [
  skipIdentical,
  EditorState.languageData.of(() => [{ autocomplete: localNames }]),
  autocompletion({ defaultKeymap: false, filterStrict: true, interactionDelay: 0,
    maxRenderedOptions: 24, addToOptions: [{ position: 90, render: tabHint }] }),
  // Leave Enter for newlines. False falls through to snippets, Emmet or indent.
  Prec.highest(keymap.of([{ key: 'Tab', run: acceptSuggestion }, ...completionKeymap.filter(key => key.key !== 'Enter')])),
];
