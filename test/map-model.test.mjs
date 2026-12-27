import { test } from "node:test";
import assert from "node:assert/strict";
import { fileType, localImports, buildMap, mapView, skipEntry, mapLayout } from "../src/panels/map-model.mjs";

const paths = ["src/App.tsx", "src/lib/util.ts", "src/lib/cards/index.tsx", "src/theme.css", "src/not-used.js", "src/Other.jsx", "README.md"];
const files = paths.map(rel => ({ id: `C:\\project\\${rel.replaceAll("/", "\\")}`, rel }));
const [app, util, cards, theme, unused, other] = files;
const index = () => buildMap(files, [[app.id, util.id], [app.id, theme.id], [other.id, app.id], [util.id, cards.id], [app.id, util.id]]);

test("file types include root-level routes, tests, configs, styles and Windows paths", () => {
  assert.equal(fileType("src\\app\\page.tsx"), "pages");
  assert.equal(fileType("app/route.ts"), "api");
  assert.equal(fileType("src/pages/api/example.ts"), "api");
  assert.equal(fileType("src/ui/Button.test.tsx"), "tests");
  assert.equal(fileType("src/ui/Button.tsx"), "components");
  assert.equal(fileType("vite.config.ts"), "config");
  assert.equal(fileType("src/theme.css"), "styles");
  for (const name of [".env", ".git", ".hermes", "node_modules", "dist", "coverage", "__pycache__"]) assert.equal(skipEntry(name), true);
  assert.equal(skipEntry("src"), false);
});

test("local edges resolve extension alternatives, aliases, side effects, re-exports and dynamic imports once", () => {
  const source = `import { x } from './lib/util.js';
    import type {
      User
    } from '@/lib/util';
    import './theme.css';
    export * from './lib/cards';
    const lazy = import('./Other.jsx?import');
    require( './lib/util' );
    import 'external';
    require('./App');
    require('../../README.md');
    // import './not-used.js';
    /* require('./not-used.js'); */
    const s = "import './not-used.js'";
  `;
  assert.deepEqual([...localImports(source, app.rel, new Set(paths))].sort(), [util.rel, theme.rel, cards.rel, other.rel].sort());
  assert.deepEqual([...localImports(`import '../theme.css'; import '../../README.md';`, util.rel, new Set(paths))].sort(), [theme.rel, "README.md"].sort());
});

test("focus follows one hop in both directions while hiding nodes also removes their links", () => {
  const graph = index();
  const selected = graph.byId.get(app.id);
  assert.deepEqual(selected.imports, [util.id, theme.id]);
  assert.deepEqual(selected.importedBy, [other.id]);
  assert.equal(graph.links.length, 4);
  const result = mapView(graph, { selected: app.id, focus: true, hidden: new Set(["styles"]) });
  assert.deepEqual(new Set(result.nodes.map(n => n.id)), new Set([app.id, util.id, other.id]));
  assert.equal(result.links.length, 2);
  assert.equal(result.links.some(l => l.target === theme.id), false);
  assert.equal(mapView(graph, { connected: true }).nodes.length, 5);
  assert.equal(mapView(graph, { query: "no-match" }).nodes.length, 0);
  assert.equal(mapView(graph, {}).nodes.length, files.length);
});

test("search ranks filenames, matches case-insensitive relative paths, and survives force graph mutations", () => {
  const graph = index();
  const result = mapView(graph, { query: " SRC\\lib " });
  assert.deepEqual(new Set(result.matches.map(n => n.id)), new Set([util.id, cards.id]));
  result.nodes[0].x = 7;
  result.links[0].target = result.nodes[0];
  assert.equal(graph.nodes.some(node => "x" in node), false);
  assert.equal(typeof graph.links[3].target, "string");
  const ranked = buildMap([{ id: "a", rel: "math/test.js" }, { id: "b", rel: "src/math.js" }], []);
  assert.equal(mapView(ranked, { query: "MATH" }).matches[0].id, "b");
});

test("large map caps render work, prioritizes selected file, retains searchable full index and valid endpoints", () => {
  const many = Array.from({ length: 2500 }, (_, i) => ({ id: String(i), rel: `src/f${i}.ts` }));
  const graph = buildMap(many, many.slice(1).map(f => ["0", f.id]));
  const result = mapView(graph, { selected: "2499" }, 70, 20);
  assert.equal(result.nodes.length, 70);
  assert.equal(result.links.length, 20);
  assert.equal(result.matches.length, 2500);
  const visible = new Set(result.nodes.map(n => n.id));
  assert.ok(visible.has("2499"));
  assert.ok(result.links.every(l => visible.has(l.source) && visible.has(l.target)));
  assert.ok(result.links.some(l => l.target === "2499"));
  assert.equal(mapView(graph, { query: "f2499" }).nodes[0].id, "2499");
  const placed = mapLayout(result.nodes);
  assert.ok(placed.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)));
  assert.deepEqual(mapLayout([]), []);
});

test("stale focus or missing targets cannot hide a replacement project's graph", () => {
  const graph = buildMap([unused], [[app.id, unused.id], [unused.id, unused.id]]);
  assert.equal(graph.links.length, 0);
  assert.equal(mapView(graph, { focus: true, selected: app.id }).nodes.length, 1);
  assert.equal(mapView(graph, { hidden: new Set(["functions"]) }).nodes.length, 0);
});

test("focused layout separates importers on the left from dependencies on the right", () => {
  const view = mapView(index(), { selected: app.id, focus: true });
  const placed = new Map(mapLayout(view.nodes, true).map(n => [n.id, n]));
  assert.equal(placed.get(app.id).x, 0);
  assert.ok(placed.get(other.id).x < 0);
  assert.ok(placed.get(util.id).x > 0);
  assert.ok(placed.get(theme.id).x > 0);
  assert.notEqual(placed.get(util.id).y, placed.get(theme.id).y);
});
