import React, { useLayoutEffect, useReducer, useRef } from "react";
import { TriangleAlert } from "lucide-react";
import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine,
         drawSelection, highlightSpecialChars, tooltips } from "@codemirror/view";
import { defaultKeymap, indentWithTab, history, historyKeymap } from "@codemirror/commands";
import { closeBrackets, closeBracketsKeymap, closeCompletion } from "@codemirror/autocomplete";
import { indentOnInput, syntaxHighlighting, defaultHighlightStyle, language as grammar,
         bracketMatching, foldGutter, foldKeymap } from "@codemirror/language";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { lintKeymap, setDiagnosticsEffect } from "@codemirror/lint";
import { oneDark } from "@codemirror/theme-one-dark";
import { loadPack } from "./code-langs.js";
import { currentLanguage, editorLanguage } from "./editor-language.mjs";
import { predictions } from "./editor-completions.mjs";
import { diagnostics, errorLimit, inspectError, localErrors, maxLength, nextError, setProjectProblems } from "./editor-diagnostics.mjs";
import "./editor-assist.css";

async function loadEditorLanguage(view, slot) {
  const mode = currentLanguage(view.state);
  if (!mode.key) return;
  // Every change of mode replaces the slot, even when undo goes A → B → A.
  const initial = slot.get(view.state);
  try {
    const extensions = await loadPack(mode);
    if (view.destroyed || slot.get(view.state) !== initial) return;
    closeCompletion(view);
    view.dispatch({ effects: slot.reconfigure(extensions) });
  } catch (err) {
    if (!view.destroyed && slot.get(view.state) === initial) console.warn("[code] language pack failed to load:", err);
  }
}

// Keep CodeMirror's default light palette on a light canvas. Reconfigure
// just the theme so changing appearance keeps the document and undo stack.
const theme = new Compartment();
const palette = () => document.documentElement.dataset.theme === 'light' ? [] : oneDark;

// Base extension bundle shared by every editor instance.
function baseExtensions(langSlot, onChange, path, text, refresh) {
  return [
    lineNumbers(), highlightSpecialChars(), history(), foldGutter(), drawSelection(),
    diagnostics, highlightActiveLine(), highlightSelectionMatches(),
    indentOnInput(), bracketMatching(), closeBrackets(), predictions,
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    editorLanguage(path, text, langSlot), langSlot.of([]),
    tooltips({ position: "absolute", tooltipSpace: view => view.dom.getBoundingClientRect() }),
    EditorView.contentAttributes.of({ "aria-label": path }),
    keymap.of([
      indentWithTab,
      ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap,
      ...historyKeymap, ...foldKeymap, ...lintKeymap,
    ]),
    EditorView.updateListener.of(u => {
      if (u.docChanged) onChange(u.state.doc.toString());
      if (currentLanguage(u.startState) !== currentLanguage(u.state)) loadEditorLanguage(u.view, langSlot);
      if (u.startState.facet(grammar) !== u.state.facet(grammar) ||
          u.transactions.some(tr => tr.effects.some(e => e.is(setDiagnosticsEffect)))) refresh();
    }),
    EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { fontFamily: "var(--mono)", fontSize: "12px" } }),
  ];
}

function EditorStatus({ view }) {
  const language = currentLanguage(view.state);
  const checked = language.checked && view.state.doc.length <= maxLength && view.state.facet(grammar);
  const count = localErrors(view.state).length;
  const errors = `${count}${count === errorLimit ? '+' : ''} ${count === 1 ? 'error' : 'errors'}`;
  return <div className="code-status">
    <span className="code-language" title={`Detected language · ${checked ? 'Local syntax checks' : 'No syntax checks'}`}>{language.name}</span>
    {count > 0 && <button className="code-problems" aria-label={`${errors} · Go to next error`}
      title="Go to next error" onClick={() => nextError(view)}>
      <TriangleAlert size={12} aria-hidden />{errors}</button>}
  </div>;
}

export default function CodeEditor({ path, value, onChange, problems, scrollLine }) {
  const parentRef = useRef(null);
  const viewRef = useRef(null);
  const [, refresh] = useReducer(n => n + 1, 0);

  // Create editor once per file change (extensions/languages differ per ext).
  useLayoutEffect(() => {
    if (!parentRef.current) return;
    const langSlot = new Compartment();
    const state = EditorState.create({
      doc: value ?? "",
      extensions: [baseExtensions(langSlot, onChange, path, value ?? "", refresh), theme.of(palette())],
    });
    const view = new EditorView({ state, parent: parentRef.current });
    viewRef.current = view;
    const observer = new MutationObserver(() => view.dispatch({ effects: theme.reconfigure(palette()) }));
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] });
    refresh();
    loadEditorLanguage(view, langSlot);
    return () => { observer.disconnect(); viewRef.current = null; view.destroy(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // Push external value updates into the doc when NOT authored by the editor.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() !== (value ?? "").replace(/\r\n?/g, "\n")) {
      closeCompletion(view);
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value ?? "" } });
    }
  }, [value]);

  useLayoutEffect(() => {
    setProjectProblems(viewRef.current, problems);
  }, [path, problems]);

  // Programmatic scroll (jump to line from Problems panel or search hits).
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || !scrollLine) return;
    const line = Math.max(1, Math.min(view.state.doc.lines, scrollLine));
    const pos = view.state.doc.line(line).from;
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
  }, [path, scrollLine]);

  return <>
    <div className="cm-host" ref={parentRef} onClick={event => inspectError(viewRef.current, event.target)} />
    {viewRef.current && <EditorStatus view={viewRef.current} />}
  </>;
}
