import React, { useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D from "force-graph";
import { forceCollide, forceX, forceY } from "d3-force";
import { ArrowUpRight, Crosshair, List, Maximize, Minus, Network, Plus, RefreshCw, RotateCcw, Search, SlidersHorizontal, X } from "lucide-react";
import { projectRoot, bus, loadMissionAsync as loadMission } from "../store.js";
import { buildMap, colors, localImports, mapLayout, mapView, skipEntry, sourceFile } from "./map-model.mjs";
import "./project-map.css";

const fs = window.require("fs").promises;
const path = window.require("path");
const MAX_ENTRIES = 3000, MAX_DEPTH = 10, MAX_LINKS = 20000;
const empty = buildMap([], []);

// Map discovery deliberately needs neither a synchronous tree walk nor one
// bridge stat per file. Skip symlinks/special files and keep a bounded frontier.
async function scan(root, current, publish) {
  const files = [], queue = [{ id: root, rel: "", depth: 0 }];
  let limited = false, skipped = 0;
  for (let i = 0; i < queue.length; i++) {
    if (!current()) return;
    const dir = queue[i];
    let entries;
    try { entries = await fs.readdir(dir.id, { withFileTypes: true }); }
    catch (e) { if (!i) throw e; skipped++; continue; }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length + queue.length > MAX_ENTRIES) { limited = true; break; }
      if (skipEntry(entry.name)) continue;
      const id = path.join(dir.id, entry.name);
      const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (dir.depth + 1 < MAX_DEPTH) queue.push({ id, rel, depth: dir.depth + 1 });
        else limited = true;
      } else if (entry.isFile()) files.push({ id, rel });
    }
    if (files.length + queue.length > MAX_ENTRIES) { limited = true; break; }
  }
  if (!current()) return;
  const paths = new Map(files.map(file => [file.rel, file.id]));
  const sources = files.filter(file => sourceFile(file.rel));
  const edges = [];
  if (sources.length) publish({ graph: buildMap(files, []), loading: "Finding imports…", limited, skipped });
  // Read in small batches, dropping text immediately. Bound total I/O and
  // stop scheduling work as soon as a project switch or rescan supersedes us.
  let budget = 18_000_000;
  for (let i = 0; i < sources.length; i += 12) {
    if (!current()) return;
    if (edges.length >= MAX_LINKS || budget <= 0) { limited = true; break; }
    const batch = sources.slice(i, i + 12);
    const results = await Promise.all(batch.map(async file => {
      try {
        const stat = await fs.stat(file.id);
        if (!current()) return [];
        if (!stat.isFile() || stat.size > 150_000) { skipped++; return []; }
        if (stat.size > budget) { limited = true; return []; }
        budget -= stat.size;
        const source = await fs.readFile(file.id, "utf8");
        return current() ? localImports(source, file.rel, paths) : [];
      } catch { skipped++; return []; }
    }));
    results.forEach((imports, index) => {
      for (const target of imports) {
        if (edges.length >= MAX_LINKS) { limited = true; break; }
        edges.push([batch[index].id, paths.get(target)]);
      }
    });
  }
  if (current()) publish({ graph: buildMap(files, edges), limited, skipped });
}

function MapButton({ label, children, ...props }) {
  return <button type="button" title={label} aria-label={label} {...props}>{children}</button>;
}

function tooltip(node) {
  // force-graph interprets strings as HTML. Project paths must remain text.
  const label = document.createElement("span");
  label.className = "dm-tooltip";
  label.textContent = `${node.rel} · ${node.imports.length} imports · ${node.importedBy.length} imported by`;
  return label;
}

function fit(g) {
  if (!g?.graphData().nodes.length || !g.width() || !g.height()) return;
  const margin = Math.min(52, Math.min(g.width(), g.height()) * 0.19);
  g.zoomToFit(0, margin);
}

function Canvas({ view, selected, focus, onPick, onOpen, onClear, reset }) {
  const mount = useRef(null);
  const state = useRef({});
  useEffect(() => {
    const el = mount.current, st = state.current;
    const labels = [];
    const g = new ForceGraph2D(el)
      .width(el.clientWidth).height(el.clientHeight).backgroundColor("transparent")
      .minZoom(0.04).maxZoom(4).nodeRelSize(1).nodeVal(n => n.r ** 2)
      .nodeLabel(tooltip).onNodeClick((node, event) => {
        if (event.ctrlKey || event.metaKey) st.open(node.id);
        else st.pick(node.id, event.altKey);
      })
      .onBackgroundClick(() => st.clear())
      .onNodeDrag((node, delta) => {
        if (!st.group) return;
        for (const peer of g.graphData().nodes) {
          if (peer === node || peer[st.group] !== node[st.group]) continue;
          peer.fx = peer.x += delta.x;
          peer.fy = peer.y += delta.y;
        }
      })
      .onNodeDragEnd(node => { node.fx = node.x; node.fy = node.y; })
      .linkColor(l => l.active ? st.accent : st.selected ? "#8391aa24" : "#8391aa78")
      .linkWidth(l => l.active ? 2 : 1)
      .linkDirectionalArrowLength(l => l.active ? 5 : g.graphData().links.length < 250 ? 3 : 0)
      .linkDirectionalArrowRelPos(0.85)
      .onRenderFramePre(() => { labels.length = 0; })
      .nodeCanvasObject((n, ctx, scale) => {
        if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return;
        const dimmed = st.selected && !n.nearby;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, 2 * Math.PI);
        ctx.fillStyle = dimmed ? `${n.color}55` : n.color;
        ctx.fill();
        if (n.active || n.fx != null) {
          ctx.lineWidth = 1.5 / scale;
          ctx.strokeStyle = st.text;
          ctx.stroke();
        }
        if (dimmed || labels.length >= 40 || (!n.active && n.r * scale < 7)) return;
        const text = n.name.length > 25 ? `${n.name.slice(0, 22)}…` : n.name;
        const x = n.x * scale, y = (n.y + n.r) * scale + 11;
        ctx.font = `${n.active ? 600 : 500} ${11 / scale}px system-ui`;
        const width = ctx.measureText(text).width * scale + 10;
        if (labels.some(l => Math.abs(l.x - x) < (width + l.width) / 2 && Math.abs(l.y - y) < 17)) return;
        labels.push({ x, y, width });
        ctx.fillStyle = st.text;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(text, n.x, y / scale);
      })
      .nodePointerAreaPaint((n, color, ctx, scale) => {
        if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + 2 / scale, 0, 2 * Math.PI);
        ctx.fillStyle = color;
        ctx.fill();
      })
      .d3Force("x", forceX(n => n.cx).strength(0.065))
      .d3Force("y", forceY(n => n.cy).strength(0.065))
      .d3Force("collide", forceCollide(n => n.r + 6))
      .d3AlphaDecay(0.065).cooldownTicks(55)
      .onEngineTick(() => { if (st.auto && (++st.tick === 1 || st.tick === 10)) fit(g); })
      .onEngineStop(() => { if (st.auto) fit(g); st.auto = false; });
    g.d3Force("charge").strength(-32);
    g.d3Force("link").distance(72).strength(0.05);
    st.g = g;
    const theme = () => {
      const css = getComputedStyle(el);
      st.text = css.color;
      st.accent = css.getPropertyValue("--accent").trim();
      g.zoom(g.zoom());
    };
    theme();
    const observer = new MutationObserver(theme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const resize = new ResizeObserver(() => {
      const { clientWidth: width, clientHeight: height } = el;
      if (!width || !height) { g.pauseAnimation(); return; }
      g.width(width).height(height).resumeAnimation();
      fit(g);
    });
    resize.observe(el);
    const interact = event => {
      st.auto = false;
      st.group = event.shiftKey ? "type" : event.metaKey || event.ctrlKey ? "folder" : null;
    };
    el.addEventListener("pointerdown", interact, true);
    el.addEventListener("wheel", interact, { passive: true });
    return () => {
      observer.disconnect(); resize.disconnect();
      el.removeEventListener("pointerdown", interact, true);
      el.removeEventListener("wheel", interact);
      st.g = null;
      g._destructor();
      el.replaceChildren();
    };
  }, []);

  useEffect(() => {
    const st = state.current, g = st.g;
    const previous = new Map(g.graphData().nodes.map(n => [n.id, n]));
    const same = st.reset === reset && st.focus === focus && (!focus || st.selected === selected)
      && g.graphData().links.length === view.links.length
      && previous.size === view.nodes.length && view.nodes.every(n => previous.has(n.id));
    const nodes = mapLayout(view.nodes, focus);
    if (same) for (const n of nodes) {
      const { x, y, fx, fy } = previous.get(n.id);
      Object.assign(n, { x, y, fx, fy });
    }
    Object.assign(st, { reset, tick: 0, auto: !same, selected, focus });
    g.warmupTicks(same ? 0 : nodes.length > 160 ? 6 : 16).graphData({ nodes, links: view.links.map(l => ({ ...l })) });
  }, [view, reset, selected, focus]);
  useEffect(() => { Object.assign(state.current, { pick: onPick, open: onOpen, clear: onClear }); });

  function zoom(factor) {
    const st = state.current;
    st.auto = false;
    st.g.zoom(st.g.zoom() * factor);
  }
  return <>
    <div className="dm-canvas" ref={mount} role="img" aria-label="File map. Use the file list for keyboard navigation." />
    <div className="dm-zoom">
      <MapButton label="Zoom in" onClick={() => zoom(1.35)}><Plus size={15} /></MapButton>
      <MapButton label="Zoom out" onClick={() => zoom(1 / 1.35)}><Minus size={15} /></MapButton>
      <MapButton label="Fit graph" onClick={() => fit(state.current.g)}><Maximize size={14} /></MapButton>
    </div>
  </>;
}

function FileList({ files, onPick, onOpen }) {
  const [limit, setLimit] = useState(50);
  return <div className="dm-files">
    {files.slice(0, limit).map(file => <div key={file.id}>
      <button onClick={() => onPick(file.id, true)} title={`Focus ${file.rel}`}><i style={{ background: file.color }} /><span>{file.rel}</span><small>{file.degree}</small></button>
      <MapButton label={`Open ${file.rel} in Code`} onClick={() => onOpen(file.id)}><ArrowUpRight size={15} /></MapButton>
    </div>)}
    {files.length > limit && <button onClick={() => setLimit(limit + 50)}>Show more · {files.length - limit} remaining</button>}
  </div>;
}

function Inspector({ node, graph, focus, onPick, onOpen, onClear, onFocus }) {
  return <div className="dm-inspector">
    <div className="dm-actions">
      <strong title={node.rel}><i style={{ background: node.color }} />{node.rel}</strong>
      <MapButton label="Clear selection" onClick={onClear}><X size={14} /></MapButton>
    </div>
    <div className="dm-actions">
      <button className="dm-primary" onClick={() => onOpen(node.id)}>Open in Code <ArrowUpRight size={14} /></button>
      <button aria-pressed={focus} onClick={onFocus}><Crosshair size={14} />{focus ? "Exit focus" : "Focus"}</button>
    </div>
    <div className="dm-relations">
      {[['Imports', node.imports], ['Imported by', node.importedBy]].map(([label, ids]) => <details key={label}>
        <summary>{label} · {ids.length}</summary>
        {ids.length ? ids.map(id => <button key={id} onClick={() => onPick(id, true)}>{graph.byId.get(id).rel}</button>) : <span>None found</span>}
      </details>)}
    </div>
  </div>;
}

function ProjectMap({ root }) {
  const [{ graph, loading, error, limited, skipped }, setScan] = useState({ graph: empty, loading: "Scanning project…" });
  const [mission, setMission] = useState(null);
  const [query, setQuery] = useState("");
  const [hidden, setHidden] = useState(new Set());
  const [connected, setConnected] = useState(false);
  const [filters, setFilters] = useState(false);
  const [selected, setSelected] = useState(null);
  const [focus, setFocus] = useState(false);
  const [list, setList] = useState(false);
  const [reset, setReset] = useState(0);
  const input = useRef(null);
  const view = useMemo(() => mapView(graph, { selected, focus, query, hidden, connected }), [graph, selected, focus, query, hidden, connected]);
  const node = graph.byId.get(selected);

  useEffect(() => {
    let live = true;
    const current = () => live && root === projectRoot;
    scan(root, current, setScan).catch(() => {
      if (current()) setScan({ graph: empty, error: "Can’t read this project. Check folder access and rescan." });
    });
    async function metadata() {
      try { const m = await loadMission(root); if (current()) setMission(m); }
      catch { /* Project descriptions are optional. */ }
    }
    metadata();
    const off = bus.on("mission", metadata);
    return () => { live = false; off(); };
  }, [root]);

  function clear() { setSelected(null); setFocus(false); }
  function resetAll() {
    clear(); setQuery(""); setList(false); setFilters(false); setHidden(new Set()); setConnected(false); setReset(r => r + 1);
  }
  function search(value) { clear(); setQuery(value); setList(!!value.trim()); }
  function toggle(type) {
    const next = new Set(hidden);
    if (next.has(type)) next.delete(type); else next.add(type);
    if (node?.type === type) clear();
    setHidden(next);
  }
  function pick(id, isolate = false) {
    const file = graph.byId.get(id);
    if (!file) return;
    if (hidden.has(file.type)) toggle(file.type);
    setSelected(id); setFocus(isolate); setList(false); setQuery("");
  }
  function open(id) {
    // The workspace routes open-file to the pinned Code tab and its editor.
    if (projectRoot === root && graph.byId.has(id)) bus.emit("open-file", id);
  }
  function keys(event) {
    if (event.key === "Escape") { search(""); setFilters(false); }
    else if (event.key === "/" && event.target !== input.current) { event.preventDefault(); input.current.focus(); }
    else if (event.key === "Enter" && event.target === input.current && !event.nativeEvent.isComposing && view.matches.length) {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) open(view.matches[0].id);
      else pick(view.matches[0].id, true);
    }
  }

  return <div className="panel-body dt-map" onKeyDown={keys}>
    <div className="dm-shell">
      <div className="dm-header">
        <div className="dm-actions">
          <label className="dm-search"><Search size={15} /><input ref={input} type="search" aria-label="Search files" placeholder="Search files or paths…" value={query} onChange={e => search(e.target.value)} /></label>
          <div className="dm-tools">
            <MapButton label={list ? "Show graph" : "Show file list"} aria-pressed={list} onClick={() => setList(!list)}>{list ? <Network size={15} /> : <List size={16} />}<span>{list ? "Graph" : "List"}</span></MapButton>
            <MapButton label="Filter files" aria-expanded={filters} aria-pressed={filters || !!hidden.size || connected} onClick={() => setFilters(!filters)}><SlidersHorizontal size={15} /><span>Filters</span></MapButton>
            <MapButton label="Reset map" onClick={resetAll}><RotateCcw size={15} /><span>Reset</span></MapButton>
            <MapButton label="Rescan project" onClick={() => bus.emit("map-refresh")}><RefreshCw size={15} /><span>Rescan</span></MapButton>
          </div>
        </div>
        <div className="dm-meta" role="status">
          <strong title={root}>{root.split(/[\\/]/).filter(Boolean).pop() || root}</strong>
          {loading && <span>{loading}</span>}
          {!!graph.nodes.length && <span>{view.matches.length === graph.nodes.length ? graph.nodes.length : `${view.matches.length}/${graph.nodes.length}`} files · {!list && view.linkCount !== graph.links.length ? `${view.linkCount}/${graph.links.length}` : graph.links.length} imports</span>}
          {limited && <span>Scan limit reached</span>}
          {skipped > 0 && <span title="Unreadable folders, large sources or inaccessible files">{skipped} skipped</span>}
        </div>
        {filters && <div className="dm-filters">
          {graph.legend.map(([type, count]) => <button key={type} aria-pressed={!hidden.has(type)} title={mission?.clusterInfo?.[type] || mission?.clusterShort?.[type] || type} onClick={() => toggle(type)}>
            <i style={{ background: colors[type] }} />{type} {count}
          </button>)}
          <label><input type="checkbox" disabled={!!loading} checked={connected} onChange={e => { clear(); setConnected(e.target.checked); }} />Only linked files</label>
          {(hidden.size > 0 || connected) && <button onClick={() => { setHidden(new Set()); setConnected(false); }}>Show all types</button>}
        </div>}
      </div>
      <div className="dm-stage">
        {!view.matches.length ? <div className="dm-empty" role={error ? "alert" : "status"}>
          {error || loading || (graph.nodes.length ? "No files match these filters." : "No visible project files found.")}
          {!!graph.nodes.length && <button onClick={resetAll}>Clear filters</button>}
        </div> : list ? <FileList key={query} files={view.matches} onPick={pick} onOpen={open} />
          : <Canvas view={view} selected={selected} focus={focus} onPick={(id, isolate) => pick(id, focus || isolate)} onOpen={open} onClear={clear} reset={reset} />}
      </div>
      {!list && (view.nodes.length < view.matches.length || view.links.length < view.linkCount) && <div className="dm-note">Drawing {view.nodes.length} files · {view.links.length} links. Search or filter to narrow the map.</div>}
      {node && !list ? <Inspector key={node.id} node={node} graph={graph} focus={focus} onPick={pick} onOpen={open} onClear={clear} onFocus={() => setFocus(!focus)} /> :
        <div className="dm-note">{list ? "Enter to focus the first result · ↗ opens Code" : "Select to inspect · Drag to pin · Shift-drag a type · Arrows show local JS/TS imports"}</div>}
    </div>
  </div>;
}

export default function Map3D() {
  const [root, setRoot] = useState(projectRoot);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const project = bus.on("project", setRoot);
    const refresh = bus.on("map-refresh", () => setRevision(n => n + 1));
    return () => { project(); refresh(); };
  }, []);
  return <ProjectMap root={root} key={`${root}:${revision}`} />;
}
