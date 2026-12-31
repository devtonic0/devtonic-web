import { Compartment, EditorState } from '@codemirror/state';

// Keep labels, grammar keys and syntax-check eligibility distinct. A related
// grammar can highlight a dialect without being an authority on its syntax.
const suffixes = new Map();
function mode(name, extensions, key = null, checked = false) {
  const value = { name, key, checked, extension: [] };
  for (const suffix of extensions.split(' ')) suffixes.set(suffix, value);
  return value;
}
const js = mode('JavaScript', 'js cjs mjs', 'js', true);
mode('JSX', 'jsx', 'jsx', true);
const ts = mode('TypeScript', 'ts mts cts', 'ts', true);
mode('TSX', 'tsx', 'tsx', true);
const py = mode('Python', 'py pyw pyi', 'python', true);
const rs = mode('Rust', 'rs', 'rust', true);
const cxx = mode('C++', 'cc cpp cxx c++ hpp hxx hh ipp', 'cpp', true);
mode('C', 'c', 'cpp');
mode('C/C++', 'h', 'cpp');
const data = mode('JSON', 'json geojson ipynb', 'json', true);
const jsonc = mode('JSONC', 'jsonc code-workspace', 'json');
const json5 = mode('JSON5', 'json5', 'json');
const markup = mode('HTML', 'html htm', 'html', true);
mode('Vue', 'vue', 'html');
mode('Svelte', 'svelte', 'html');
const stylesheet = mode('CSS', 'css', 'css', true);
mode('SCSS', 'scss', 'css');
mode('Sass', 'sass', 'css');
mode('Less', 'less', 'css');
const documentXML = mode('XML', 'xml xsl xslt xsd xhtml', 'xml', true);
const svg = mode('SVG', 'svg', 'xml', true);
const query = mode('SQL', 'sql', 'sql', true);
const md = mode('Markdown', 'md markdown mdown', 'markdown');
mode('MDX', 'mdx', 'markdown');
const shell = mode('Shell', 'sh bash zsh ksh bashrc zshrc bash_profile zprofile profile');
const ruby = mode('Ruby', 'rb rake gemspec');
const perl = mode('Perl', 'pl pm');
const php = mode('PHP', 'php phtml');
const docker = mode('Dockerfile', 'dockerfile containerfile');
const make = mode('Makefile', 'mk mak makefile');
const go = mode('Go', 'go');
mode('YAML', 'yaml yml');
mode('TOML', 'toml');
mode('Java', 'java');
mode('C#', 'cs');
mode('Swift', 'swift');
mode('Kotlin', 'kt kts');
mode('PowerShell', 'ps1 psm1');
const plain = mode('Plain text', 'txt text log');

function byPath(path) {
  const file = path.split(/[\\/]/).pop().toLowerCase();
  if (/^(?:dockerfile|containerfile)(?:\.|$)/.test(file)) return docker;
  if (/^(?:gnu|bsd)?makefile(?:\.|$)/.test(file)) return make;
  if (/^(?:gemfile|rakefile|guardfile)$/.test(file)) return ruby;
  if (/^(?:readme|changelog|contributing)$/.test(file)) return md;
  if (/^(?:ts|js)config(?:\..+)?\.json$/.test(file) || /(?:^|[\\/])\.vscode[\\/][^\\/]+\.json$/i.test(path)) return jsonc;
  if (file === '.eslintrc' || file === '.eslintrc.json') return jsonc;
  if (file === '.babelrc') return json5;
  return file.includes('.') ? suffixes.get(file.split('.').pop()) : null;
}

function shebang(line) {
  const parts = line.slice(2).trim().split(/\s+/);
  let program = parts.shift().split('/').pop();
  if (program === 'env') {
    program = parts.find(part => !part.startsWith('-') && !part.includes('='))?.split('/').pop();
  }
  if (/^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/.test(program)) return py;
  if (/^(?:node|nodejs|bun)$/.test(program)) return js;
  if (/^(?:ts-node|tsx|deno)$/.test(program)) return ts;
  if (/^(?:sh|bash|zsh|ksh|dash|ash)$/.test(program)) return shell;
  if (program === 'ruby') return ruby;
  if (program === 'perl') return perl;
  if (program === 'php') return php;
  return plain;
}

const sampleSize = 4096;
function byContent(sample) {
  const start = sample.trimStart();
  if (start.startsWith('#!')) return shebang(start.split(/[\r\n]/, 1)[0]);
  if (/^<\?xml\b/i.test(start)) return documentXML;
  if (/^<svg\b/i.test(start)) return svg;
  if (/^<(?:!doctype\s+html|html|head|body)\b/i.test(start)) return markup;
  if (/^<\?php\b/.test(start)) return php;
  if (/^(?:\{\s*(?:"(?:[^"\\]|\\.)*"\s*:|\})|\[\s*(?:[\[{"]|-?\d|true\b|false\b|null\b|\]))/.test(start)) return data;
  if (/^ {0,3}(?:```|~~~)/m.test(start)) return md;
  if (/^(?:(?:async\s+)?def\s+\w+\s*\(|from\s+[.\w]+\s+import\s|print\s*\()/m.test(start)) return py;
  if (/^(?:import\s+[.\w]+\s*(?:as\s+\w+\s*)?$|class\s+\w+\s*(?:\([^)]*\))?\s*:)/m.test(start)) return py;
  if (/^(?:export\s+)?(?:interface\s+\w+\s*[{<]|type\s+\w+\s*=|(?:const|let|var)\s+\w+\s*:)/m.test(start)) return ts;
  if (/^(?:export\s+)?(?:(?:const|let|var)\s+[$\w]+\s*=|(?:async\s+)?function\s+[$\w]+\s*\()/m.test(start)) return js;
  if (/^(?:import\b[^\r\n]*\bfrom\s*['"]|(?:console\.(?:log|error)|require)\s*\()/m.test(start)) return js;
  if (/^(?:pub\s+)?(?:async\s+)?fn\s+\w+\s*\(/m.test(start)) return rs;
  if (/^#\s*include\s*[<"]/m.test(start)) return cxx;
  if (/^package\s+\w+\s+(?:import|func)\b/.test(start)) return go;
  if (/^(?:select\b[^\r\n]*\bfrom\s|create\s+table\s|insert\s+into\s)/i.test(start)) return query;
  if (/^(?:[.#][\w-]+|:root|body)\s*\{\s*[\w-]+\s*:/.test(start)) return stylesheet;
  if (/^#{1,6} /.test(start)) return md;
  return plain;
}

export function detectLanguage(path, text = '') {
  return byPath(String(path || '')) || byContent(text.slice(0, sampleSize));
}

const detected = new Compartment();
export const currentLanguage = state => detected.get(state);

export function editorLanguage(path, text, slot) {
  const fixed = byPath(path);
  if (fixed) return detected.of(fixed);
  // Clear a previous grammar synchronously in the edit transaction; a new
  // on-demand pack must not destroy selection, text or undo history.
  return [detected.of(byContent(text.slice(0, sampleSize))), EditorState.transactionExtender.of(tr => {
    if (!tr.docChanged || !tr.changes.touchesRange(0, sampleSize)) return null;
    const next = byContent(tr.newDoc.sliceString(0, sampleSize));
    return next === currentLanguage(tr.startState) ? null : {
      effects: [detected.reconfigure(next), slot.reconfigure([])],
    };
  })];
}
