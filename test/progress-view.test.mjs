import { test } from "node:test";
import assert from "node:assert/strict";
import { taskView, editTask } from "../src/panels/progress-view.mjs";

const tasks = Object.freeze([
  { id: "a", text: "Ship", done: true },
  { id: "b", text: "Review", done: false, owner: "Team" },
  { id: "c", text: "Test", done: true },
  { id: "d", text: "Plan" },
].map(Object.freeze));

test("completion sorting is stable and never moves the source tasks", () => {
  const positions = order => taskView(tasks, order, false).items.map(x => x.index);
  assert.deepEqual(positions("open"), [1, 3, 0, 2]);
  assert.deepEqual(positions("done"), [0, 2, 1, 3]);
  assert.deepEqual(positions("original"), [0, 1, 2, 3]);
});

test("hiding completed tasks keeps the full progress denominator and supports all-hidden", () => {
  const view = taskView(tasks, "done", true);
  assert.deepEqual(view.items.map(x => x.task.id), ["b", "d"]);
  assert.equal(view.done, 2);
  assert.equal(view.percent, 50);
  assert.equal(taskView([], "open", true).percent, 0);
  const all = taskView([tasks[0]], "open", true);
  assert.equal(all.percent, 100);
  assert.equal(all.items.length, 0);
});

test("edits address the original position even for missing or duplicate ids", () => {
  const dup = [...tasks, { id: "b", text: "Another" }];
  const { items } = taskView(dup, "open", true);
  const checked = editTask(dup, items[0].index, "toggle");
  assert.deepEqual(checked, [tasks[0], { ...tasks[1], done: true }, ...dup.slice(2)]);
  assert.deepEqual(editTask(checked, items[1].index, "remove"), [checked[0], checked[1], checked[2], checked[4]]);
  assert.deepEqual(editTask(checked, 1, "toggle"), dup);
});
