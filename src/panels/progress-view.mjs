// Never reorder the saved list. A legacy mission can have missing or duplicate IDs.
export function taskView(tasks, order, hideDone) {
  const done = tasks.filter(task => task.done).length;
  const items = tasks.map((task, index) => ({ task, index }))
    .filter(({ task }) => !hideDone || !task.done);
  if (order === "open" || order === "done") {
    const direction = order === "open" ? 1 : -1;
    items.sort((a, b) => direction * (Number(!!a.task.done) - Number(!!b.task.done)));
  }
  return { items, done, percent: tasks.length ? Math.round(done * 100 / tasks.length) : 0 };
}

export function editTask(tasks, index, action) {
  if (action === "remove") return tasks.filter((_, i) => i !== index);
  return tasks.map((task, i) => i === index ? { ...task, done: !task.done } : task);
}
