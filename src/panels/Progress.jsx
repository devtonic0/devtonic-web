import React, { useEffect, useRef, useState } from "react";
import { loadMissionAsync as loadMission, saveMissionAsync as saveMission, projectRoot, bus } from "../store.js";
import { taskView, editTask } from "./progress-view.mjs";
import "./progress.css";

export default function Progress() {
  const [root, setRoot] = useState(projectRoot);
  useEffect(() => bus.on("project", setRoot), []);
  return <TaskList key={root} root={root} />;
}

function TaskList({ root }) {
  const [mission, setMission] = useState(null);
  const [text, setText] = useState("");
  const [order, setOrder] = useState("original");
  const [hideDone, setHideDone] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);

  useEffect(() => {
    // Mission notifications are not tagged with a project. A previous project's
    // delayed watcher or save must never install its tasks into this one.
    async function reload() {
      const id = ++generation.current;
      try {
        const value = await loadMission(root);
        if (id === generation.current) setMission(value);
      } catch {
        if (id === generation.current) setError("Could not load this project’s tasks.");
      }
    }
    reload();
    const off = bus.on("mission", reload);
    return () => { generation.current++; off(); };
  }, [root]);

  if (!mission) return <div className="panel-body dt-progress"><div className="prog-wrap" role="status">{error || "Loading tasks…"}</div></div>;
  const todos = mission.todos ?? [];
  if (!Array.isArray(todos) || todos.some(t => !t || typeof t.text !== "string")) {
    return <div className="panel-body dt-progress"><div className="prog-wrap" role="alert">Check the task list in devtonic.config.json before editing.</div></div>;
  }
  const { items, done, percent } = taskView(todos, order, hideDone);

  async function update(next, added = false) {
    if (saving || root !== projectRoot) return;
    generation.current++;
    setSaving(true);
    setError("");
    const value = { ...mission, todos: next };
    try {
      await saveMission(value, root);
      setMission(value);
      if (added) setText("");
    } catch {
      setError("Could not save tasks. Check project write access and retry.");
    } finally {
      setSaving(false);
    }
  }

  function add(event) {
    event.preventDefault();
    const label = text.trim();
    if (label) update([...todos, { id: crypto.randomUUID(), text: label, done: false }], true);
  }

  return (
    <div className="panel-body dt-progress">
      <div className="prog-wrap">
        <div className="prog-bar-outer" role="progressbar" aria-label="Completed tasks" aria-valuenow={percent}>
          <div className="prog-bar-inner" style={{ width: `${percent}%` }} />
        </div>
        <div className="prog-label" aria-live="polite">{done}/{todos.length} complete · {percent}%{hideDone && done > 0 ? ` · ${done} hidden` : ""}</div>
        <div className="task-controls">
          <label><input type="checkbox" checked={hideDone} onChange={e => setHideDone(e.target.checked)} />Hide completed</label>
          <select aria-label="Sort tasks" value={order} onChange={e => setOrder(e.target.value)}>
            <option value="original">Original order</option>
            <option value="open">Incomplete first</option>
            <option value="done">Completed first</option>
          </select>
        </div>
        {!items.length && <div className="task-empty">{todos.length ? "All tasks complete. Uncheck Hide completed to see them." : "No tasks yet. Add the first one below."}</div>}
        {items.map(({ task, index }) => (
          <div key={`${task.id}:${index}`} className={`todo-row ${task.done ? "done" : ""}`}>
            <button className="todo-check" role="checkbox" aria-checked={!!task.done} aria-label={task.text}
              disabled={saving} onClick={() => update(editTask(todos, index, "toggle"))}>✓</button>
            <span className="todo-text">{task.text}</span>
            <button className="todo-del" aria-label={`Delete ${task.text}`} title="Delete task"
              disabled={saving} onClick={() => update(editTask(todos, index, "remove"))}>✕</button>
          </div>
        ))}
        <form className="todo-add" onSubmit={add}>
          <input aria-label="New task" value={text} readOnly={saving} placeholder="Add task…" onChange={e => setText(e.target.value)} />
          <button className="send-btn" disabled={saving || !text.trim()}>Add</button>
        </form>
        {error && <div role="alert">{error}</div>}
      </div>
    </div>
  );
}
