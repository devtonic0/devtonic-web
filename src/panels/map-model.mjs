// Build a small, immutable index. Only the projected graph is handed to d3,
// which rewrites link endpoints, adds simulation fields and pins dragged nodes.
export const colors = {
  pages: "#eb7482", components: "#e5ae47", functions: "#54a6e5", styles: "#dc78c8",
  tests: "#ed8657", config: "#b6a078", api: "#49bb95", data: "#987bf0",
  assets: "#79bb53", docs: "#51c5d1", other: "#8697b4",
};

const ignored = new Set(["node_modules", "dist", "build", "__pycache__", "venv", "coverage", "target", "out"]);
export const skipEntry = name => name.startsWith(".") || ignored.has(name);
export const sourceFile = rel => /\.[cm]?[jt]sx?$/i.test(rel) && !/\.(?:min\.js|d\.ts)$/i.test(rel);

export function fileType(rel) {
  const path = rel.toLowerCase().replaceAll("\\", "/");
  const base = path.split("/").pop();
  if (/^(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock|tsconfig|jsconfig|dockerfile|docker-compose|makefile)|\.config\./.test(base)) return "config";
  if (/(^|\/)(__tests__|tests?|e2e|cypress|playwright)\/|\.(test|spec)\./.test(path)) return "tests";
  if (/\.(css|scss|sass|less|styl|postcss)$/.test(path)) return "styles";
  if (/\.(mdx?|rst|txt)$/.test(path) || /^(readme|license|changelog)$/.test(base)) return "docs";
  if (/(^|\/)(public|static|assets|images?|fonts?|icons?)\/|\.(png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf|mp3|mp4|wav)$/.test(path)) return "assets";
  if (/\.(json|ya?ml|toml|xml|csv|tsv|sql)$/.test(path)) return "data";
  if (/(^|\/)(api|server|handlers?|controllers?|endpoints?|edge)\/|(^|\/)route\.[jt]sx?$/.test(path)) return "api";
  if (/(^|\/)(pages|views?|screens?|routes?)\/|(^|\/)app\/(.*\/)?(page|layout|loading|error|not-found|template)\.[jt]sx?$/.test(path)) return "pages";
  if (/\.(jsx|tsx|svelte|vue)$/.test(path)) return "components";
  if (/\.(?:[mc]?[jt]s|py|rs|go|java|php|rb|cpp|c)$/.test(path)) return "functions";
  return "other";
}

const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json"];
function resolve(specifier, from, paths) {
  const spec = specifier.split(/[?#]/, 1)[0];
  const alias = spec.startsWith("@/");
  if (!alias && !/^\.\.?\//.test(spec)) return;
  const parts = alias ? [] : from.split("/").slice(0, -1);
  for (const part of (alias ? spec.slice(2) : spec).split("/")) {
    if (part === "..") {
      if (!parts.length) return; // No traversal beyond the scanned root
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  const path = parts.join("/");
  for (const base of (alias ? [path, `src/${path}`] : [path])) {
    if (paths.has(base)) return base;
    const stem = base.replace(/\.jsx?$/, "");
    for (const ext of extensions) if (paths.has(stem + ext)) return stem + ext;
    for (const ext of extensions) if (paths.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  }
}

// Best effort for literal JS/TS imports, not a full parser. Consume comments
// and strings as single tokens so commented examples aren't treated as links.
const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[\w$]+|\S/g;
export function localImports(text, from, paths) {
  const targets = new Set();
  let prev, before;
  for (const [part] of text.matchAll(token)) {
    if (part.startsWith("//") || part.startsWith("/*")) continue;
    if ((part[0] === '"' || part[0] === "'") && (prev === "from" || prev === "import" ||
        (prev === "(" && (before === "require" || before === "import")))) {
      const target = resolve(part.slice(1, -1), from, paths);
      if (target && target !== from) targets.add(target);
    }
    before = prev;
    prev = part;
  }
  return targets;
}

export function buildMap(files, edges) {
  const counts = new Map();
  const nodes = files.map(file => {
    const type = fileType(file.rel);
    counts.set(type, (counts.get(type) || 0) + 1);
    const cut = file.rel.lastIndexOf("/") + 1;
    return { ...file, name: file.rel.slice(cut), folder: file.rel.slice(0, cut), type,
      color: colors[type], imports: [], importedBy: [] };
  });
  const byId = new Map(nodes.map(node => [node.id, node]));
  const seen = new Set();
  const links = [];
  for (const [source, target] of edges) {
    const key = `${source}\0${target}`;
    if (source === target || !byId.has(source) || !byId.has(target) || seen.has(key)) continue;
    seen.add(key);
    byId.get(source).imports.push(target);
    byId.get(target).importedBy.push(source);
    links.push({ source, target });
  }
  for (const node of nodes) {
    node.degree = node.imports.length + node.importedBy.length;
    node.r = Math.min(14, 5 + Math.sqrt(node.degree) * 1.5);
  }
  const legend = [...counts].sort(([a], [b]) => a.localeCompare(b));
  return { nodes, links, byId, legend };
}

export function mapView(graph, { selected, focus, query = "", hidden = new Set(), connected } = {}, maxNodes = 500, maxLinks = 1600) {
  const term = query.trim().toLowerCase().replaceAll("\\", "/");
  const node = graph.byId.get(selected);
  const nearby = new Set(node ? [node.id, ...node.imports, ...node.importedBy] : []);
  const matches = graph.nodes.filter(n => !hidden.has(n.type) && (!connected || n.degree) &&
    (!focus || !node || nearby.has(n.id)) && n.rel.toLowerCase().includes(term));
  const rank = n => {
    if (n.id === selected) return 0;
    if (nearby.has(n.id)) return 1;
    if (!term) return 2;
    const name = n.name.toLowerCase();
    return name === term ? 2 : name.startsWith(term) ? 3 : name.includes(term) ? 4 : 5;
  };
  matches.sort((a, b) => rank(a) - rank(b) || b.degree - a.degree || a.rel.localeCompare(b.rel));
  const nodes = matches.slice(0, maxNodes).map(n => ({ ...n, active: n.id === selected, nearby: nearby.has(n.id) }));
  const visible = new Set(nodes.map(n => n.id));
  const links = graph.links.filter(l => visible.has(l.source) && visible.has(l.target))
    .map(l => ({ ...l, active: l.source === selected || l.target === selected }));
  if (selected) links.sort((a, b) => Number(b.active) - Number(a.active));
  return { matches, nodes, links: links.slice(0, maxLinks), linkCount: links.length };
}

// Stable seeds keep the first frame useful even before the simulation settles.
export function mapLayout(nodes, focus = false) {
  const center = focus && nodes.find(n => n.active);
  if (center) {
    // Lay the selected module between its callers and its dependencies.
    const to = new Set(center.imports);
    const left = nodes.filter(n => !n.active && !to.has(n.id));
    const right = nodes.filter(n => !n.active && to.has(n.id));
    function side(items, direction) {
      const rows = Math.max(5, Math.ceil(Math.sqrt(items.length * 2)));
      return items.map((n, i) => {
        const column = Math.floor(i / rows);
        const size = Math.min(rows, items.length - column * rows);
        const x = direction * (88 + column * 64), y = (i % rows - (size - 1) / 2) * 48;
        return { ...n, x, y, cx: x, cy: y };
      });
    }
    return [{ ...center, x: 0, y: 0, cx: 0, cy: 0 }, ...side(left, -1), ...side(right, 1)];
  }
  const types = [...new Set(nodes.map(n => n.type))].sort();
  const radius = types.length > 1 ? Math.max(65, 12 * Math.sqrt(nodes.length)) : 0;
  const seen = new Map();
  return nodes.map(n => {
    const angle = types.indexOf(n.type) * 2 * Math.PI / types.length;
    const cx = radius * Math.cos(angle), cy = radius * Math.sin(angle);
    const index = seen.get(n.type) || 0;
    seen.set(n.type, index + 1);
    const offset = 16 * Math.sqrt(index);
    return { ...n, cx, cy, x: cx + offset * Math.cos(index * 2.4), y: cy + offset * Math.sin(index * 2.4) };
  });
}
