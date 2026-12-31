// Detected mode → CodeMirror language mapping. Each language pack is loaded
// on demand so the Code panel chunk only carries the editor core; opening a
// .py file fetches @codemirror/lang-python the first time, and so on.
import { detectLanguage } from './editor-language.mjs';
import { jsonChecks, syntaxChecks } from './editor-diagnostics.mjs';

/** Language key for a file path, or null when there is no language pack. */
export function langKeyFor(path, text) {
  return detectLanguage(path, text).key;
}

/** Keys that also get the emmet abbreviation tracker. */
export const EMMET_KEYS = new Set(["jsx", "tsx", "html"]);

const emmet = async key => (await import("@emmetio/codemirror6-plugin")).abbreviationTracker({
  syntax: key === 'html' ? 'html' : 'jsx',
});

const LOADERS = {
  js: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
  jsx: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
  ts: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true }),
  tsx: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }),
  css: async () => (await import("@codemirror/lang-css")).css(),
  html: async () => (await import("@codemirror/lang-html")).html(),
  json: async checked => {
    const { json, jsonParseLinter } = await import("@codemirror/lang-json");
    return [json(), checked ? jsonChecks(jsonParseLinter()) : []];
  },
  markdown: async () => (await import("@codemirror/lang-markdown")).markdown(),
  python: async () => (await import("@codemirror/lang-python")).python(),
  xml: async () => (await import("@codemirror/lang-xml")).xml(),
  sql: async () => (await import("@codemirror/lang-sql")).sql(),
  rust: async () => (await import("@codemirror/lang-rust")).rust(),
  cpp: async () => (await import("@codemirror/lang-cpp")).cpp(),
};

export const LANG_KEYS = Object.keys(LOADERS);

/** Resolve the extension array for a path ([] when unknown). */
export async function loadLanguage(path, text) {
  return loadPack(detectLanguage(path, text));
}

export async function loadPack({ key, checked }) {
  if (!key) return [];
  const parts = [LOADERS[key](checked)];
  if (checked && key !== 'json') parts.push(syntaxChecks);
  if (EMMET_KEYS.has(key)) parts.push(emmet(key));
  return Promise.all(parts);
}
