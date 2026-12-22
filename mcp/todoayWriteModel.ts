import type { MutationStamp, ThreadRecord, ThreadTaskItem, TodoayState, TodoItem } from "../src/lib/types.ts";
import { getNextTodoSortOrder } from "../src/lib/sync.ts";
import { assertDate } from "./todoayReadModel.ts";

export type TaskInput = { text: string; durationMinutes?: number };
export type TaskPatch = { text?: string; durationMinutes?: number | null; completed?: boolean };

export const newStamp = (state: TodoayState): MutationStamp => {
  // The merge engine compares ISO timestamps then mutation IDs. Ensure an
  // intentional edit is later than the snapshot it was based on, even for
  // consecutive requests in the same millisecond or minor device clock skew.
  const timestamps = [
    ...Object.values(state.todosByDate).flat().map(task => task.updatedAt),
    ...state.threads.flatMap(thread => [thread.updatedAt, ...thread.tasks.map(task => task.updatedAt)]),
    ...Object.values(state.noteDocs).map(note => note.updatedAt),
    ...Object.values(state.syncMetadata.todoTombstones).map(stamp => stamp.deletedAt),
    ...Object.values(state.syncMetadata.threadTombstones).map(stamp => stamp.deletedAt),
    ...Object.values(state.syncMetadata.threadTaskTombstones).map(stamp => stamp.deletedAt),
    ...Object.values(state.syncMetadata.noteTombstones).map(stamp => stamp.deletedAt),
  ];
  const latest = timestamps.reduce((max, timestamp) => Math.max(max, Date.parse(timestamp) || 0), 0);
  return { updatedAt: new Date(Math.max(Date.now(), latest + 1)).toISOString(), mutationId: `mcp:${crypto.randomUUID()}` };
};
const newId = () => crypto.randomUUID();
const appendOrder = (items: { sortOrder: number }[]) => Math.max(0, ...items.map(item => item.sortOrder)) + 1024;
const deletion = (stamp: MutationStamp) => ({ deletedAt: stamp.updatedAt, mutationId: stamp.mutationId });
const nonempty = (value: string) => {
  const text = value.trim();
  if (!text) throw new Error("Text must not be blank.");
  return text;
};
const getThread = (state: TodoayState, id: string) => {
  const thread = state.threads.find(item => item.id === id);
  if (!thread) throw new Error(`Thread not found: ${id}`);
  return thread;
};
const getNote = (state: TodoayState, id: string) => {
  const note = Object.hasOwn(state.noteDocs, id) ? state.noteDocs[id] : undefined;
  if (!note) throw new Error(`Note not found: ${id}`);
  return note;
};
const getDatedTask = (state: TodoayState, id: string) => {
  const match = /^task:(\d{4}-\d{2}-\d{2}):(.+)$/.exec(id);
  if (!match) throw new Error("Use the full dated task ID returned by search: task:yyyy-MM-dd:id.");
  const [, date, taskId] = match;
  assertDate(date);
  const task = (state.todosByDate[date] ?? []).find(item => item.id === taskId);
  if (!task) throw new Error(`Task not found: ${id}`);
  return { date, task };
};
const getThreadTask = (state: TodoayState, threadId: string, taskId: string) => {
  const thread = getThread(state, threadId);
  const task = thread.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`Thread task not found: ${taskId}`);
  return { thread, task };
};
const getTaskTarget = (state: TodoayState, id: string) => {
  if (id.startsWith("task:")) return { ...getDatedTask(state, id), thread: undefined };
  const match = /^thread-task:([^:]+):(.+)$/.exec(id);
  if (!match) throw new Error("Use a full dated task or thread-task ID returned by search.");
  return { ...getThreadTask(state, match[1], match[2]), date: undefined };
};
const taskFields = (input: TaskInput, stamp: MutationStamp) => ({
  id: newId(), referenceId: newId(), text: nonempty(input.text),
  durationMinutes: input.durationMinutes, completed: false, createdAt: stamp.updatedAt, ...stamp,
});
const putDated = (state: TodoayState, date: string, todo: TodoItem) => {
  (state.todosByDate[date] ??= []).push(todo);
  return { id: `task:${date}:${todo.id}`, date, task: todo };
};

// Mutations operate on an isolated snapshot draft. Every changed entity is
// stamped using the same metadata as the local-first browser merge engine.
export function createTask(state: TodoayState, date: string, input: TaskInput, stamp: MutationStamp) {
  assertDate(date);
  return putDated(state, date, {
    ...taskFields(input, stamp), pinned: false, sourceDate: date,
    sortOrder: getNextTodoSortOrder(state.todosByDate[date] ?? []),
  });
}

export function addThreadTasks(state: TodoayState, threadId: string, inputs: TaskInput[], stamp: MutationStamp) {
  const thread = getThread(state, threadId);
  if (thread.archived) throw new Error("Cannot add tasks to an archived thread.");
  const tasks = inputs.map(input => {
    const task: ThreadTaskItem = {
      ...taskFields(input, stamp), sortOrder: appendOrder(thread.tasks),
    };
    thread.tasks.push(task);
    return { id: `thread-task:${thread.id}:${task.id}`, task };
  });
  Object.assign(thread, stamp);
  return { threadId, tasks };
}

export function createThread(state: TodoayState, title: string, tasks: TaskInput[], stamp: MutationStamp) {
  const thread: ThreadRecord = {
    id: newId(), title: nonempty(title), pinned: false, archived: false, tasks: [],
    createdAt: stamp.updatedAt, ...stamp,
    sortOrder: Math.min(1024, ...state.threads.filter(item => !item.archived && !item.pinned).map(item => item.sortOrder)) - 1024,
  };
  state.threads.push(thread);
  if (tasks.length) addThreadTasks(state, thread.id, tasks, stamp);
  return { id: `thread:${thread.id}`, threadId: thread.id, thread };
}

export function updateThread(state: TodoayState, threadId: string, patch: { title?: string; archived?: boolean; pinned?: boolean }, stamp: MutationStamp) {
  const thread = getThread(state, threadId);
  const next = {
    title: patch.title === undefined ? thread.title : nonempty(patch.title),
    archived: patch.archived ?? thread.archived,
    pinned: (patch.archived ?? thread.archived) ? false : patch.pinned ?? thread.pinned,
  };
  if (next.title !== thread.title || next.archived !== thread.archived || next.pinned !== thread.pinned) Object.assign(thread, next, stamp);
  return { id: `thread:${thread.id}`, thread };
}

export function updateTask(state: TodoayState, id: string, patch: TaskPatch & { pinned?: boolean }, stamp: MutationStamp) {
  const target = getTaskTarget(state, id);
  const referenceId = target.task.referenceId;
  if (target.thread && patch.pinned !== undefined) throw new Error("Pinning applies to dated tasks, not thread tasks.");
  const update = (task: TodoItem | ThreadTaskItem, dated: boolean) => {
    const next = {
      text: patch.text === undefined ? task.text : nonempty(patch.text),
      durationMinutes: patch.durationMinutes === undefined ? task.durationMinutes : patch.durationMinutes ?? undefined,
      completed: patch.completed ?? task.completed,
    };
    const pinned = dated ? patch.pinned ?? (task as TodoItem).pinned : undefined;
    const changed = next.text !== task.text || next.completed !== task.completed ||
      next.durationMinutes !== task.durationMinutes || (dated && pinned !== (task as TodoItem).pinned);
    if (!changed) return false;
    if (!dated && patch.completed !== undefined && patch.completed !== task.completed) {
      (task as ThreadTaskItem).completedAt = patch.completed ? stamp.updatedAt : undefined;
    }
    Object.assign(task, next, stamp, dated ? { pinned } : {});
    return true;
  };
  for (const todo of Object.values(state.todosByDate).flat()) {
    if (todo.referenceId === referenceId) update(todo, true);
  }
  for (const thread of state.threads) {
    let changed = false;
    for (const task of thread.tasks) {
      if (task.referenceId === referenceId && update(task, false)) changed = true;
    }
    if (changed) Object.assign(thread, stamp);
  }
  return { id, referenceId, task: target.task };
}

export function moveTask(state: TodoayState, id: string, toDate: string, stamp: MutationStamp) {
  assertDate(toDate);
  const { date, task } = getDatedTask(state, id);
  if (date === toDate) return { id, date, task };
  if ((state.todosByDate[toDate] ?? []).some(item => item.referenceId === task.referenceId)) {
    throw new Error("The same task is already scheduled for the target date. No tasks were changed.");
  }
  state.todosByDate[date] = state.todosByDate[date].filter(item => item.id !== task.id);
  return putDated(state, toDate, {
    ...task, ...stamp, sourceDate: toDate, sortOrder: getNextTodoSortOrder(state.todosByDate[toDate] ?? []),
  });
}

export function scheduleThreadTask(state: TodoayState, threadId: string, taskId: string, date: string, stamp: MutationStamp) {
  assertDate(date);
  const { thread, task } = getThreadTask(state, threadId, taskId);
  if (thread.archived) throw new Error("Cannot schedule a task from an archived thread.");
  const existing = (state.todosByDate[date] ?? []).find(item => item.referenceId === task.referenceId);
  if (existing) return { id: `task:${date}:${existing.id}`, date, task: existing };
  return putDated(state, date, {
    id: newId(), referenceId: task.referenceId, text: task.text, durationMinutes: task.durationMinutes,
    completed: task.completed, pinned: false, createdAt: stamp.updatedAt, ...stamp,
    sourceDate: date, sortOrder: getNextTodoSortOrder(state.todosByDate[date] ?? []), threadId, threadTaskId: taskId,
  });
}

const removeDatedTasks = (state: TodoayState, predicate: (task: TodoItem) => boolean, stamp: MutationStamp) => {
  let removed = 0;
  for (const [date, tasks] of Object.entries(state.todosByDate)) {
    state.todosByDate[date] = tasks.filter(task => {
      if (!predicate(task)) return true;
      state.syncMetadata.todoTombstones[task.id] = deletion(stamp);
      removed++;
      return false;
    });
  }
  return removed;
};

export function deleteTask(state: TodoayState, id: string, stamp: MutationStamp) {
  const target = getTaskTarget(state, id);
  if (target.thread) {
    target.thread.tasks = target.thread.tasks.filter(task => task.id !== target.task.id);
    Object.assign(target.thread, stamp);
    state.syncMetadata.threadTaskTombstones[target.task.id] = deletion(stamp);
    return { id, deleted: true, removedDatedInstances: removeDatedTasks(state, task => task.referenceId === target.task.referenceId, stamp) };
  }
  return { id, deleted: true, removedDatedInstances: removeDatedTasks(state, task => task.id === target.task.id, stamp) };
}

export function deleteThread(state: TodoayState, threadId: string, stamp: MutationStamp) {
  const thread = getThread(state, threadId);
  state.threads = state.threads.filter(item => item.id !== threadId);
  state.syncMetadata.threadTombstones[threadId] = deletion(stamp);
  for (const task of thread.tasks) state.syncMetadata.threadTaskTombstones[task.id] = deletion(stamp);
  const references = new Set(thread.tasks.map(task => task.referenceId));
  return { threadId, deleted: true, removedThreadTasks: thread.tasks.length,
    removedDatedInstances: removeDatedTasks(state, task => task.threadId === threadId || references.has(task.referenceId), stamp) };
}

export function createNote(state: TodoayState, date: string, title: string, content: string, stamp: MutationStamp) {
  assertDate(date);
  const note = { id: newId(), title: nonempty(title), content, pinned: false, createdAt: stamp.updatedAt, ...stamp };
  state.noteDocs[note.id] = note;
  (state.noteIdsByDate[date] ??= []).push(note.id);
  (state.syncMetadata.noteLinkMetadata[date] ??= {})[note.id] = stamp;
  return { id: `note:${note.id}`, noteId: note.id, note, date };
}

export function updateNote(state: TodoayState, noteId: string, patch: { title?: string; content?: string; pinned?: boolean }, stamp: MutationStamp) {
  const note = getNote(state, noteId);
  const next = { title: patch.title === undefined ? note.title : nonempty(patch.title), content: patch.content ?? note.content, pinned: patch.pinned ?? note.pinned };
  if (next.title !== note.title || next.content !== note.content || next.pinned !== note.pinned) Object.assign(note, next, stamp);
  return { id: `note:${noteId}`, note };
}

export function deleteNote(state: TodoayState, noteId: string, stamp: MutationStamp) {
  getNote(state, noteId);
  delete state.noteDocs[noteId];
  state.syncMetadata.noteTombstones[noteId] = deletion(stamp);
  for (const [date, ids] of Object.entries(state.noteIdsByDate)) {
    if (!ids.includes(noteId)) continue;
    state.noteIdsByDate[date] = ids.filter(id => id !== noteId);
    delete state.syncMetadata.noteLinkMetadata[date]?.[noteId];
    (state.syncMetadata.noteLinkTombstones[date] ??= {})[noteId] = deletion(stamp);
  }
  return { noteId, deleted: true };
}
