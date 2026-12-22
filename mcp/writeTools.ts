import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { normalizeState, serializeState } from "../src/lib/sync.ts";
import type { MutationStamp, TodoayState } from "../src/lib/types.ts";
import type { TodoayRepository } from "./todoayRepository.ts";
import * as mutations from "./todoayWriteModel.ts";

const additive = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const modifying = { ...additive, destructiveHint: true };
const idempotentModification = { ...modifying, idempotentHint: true };
const text = z.string().trim().min(1).max(10000);
const title = z.string().trim().min(1).max(1000);
const id = z.string().min(1).max(1000);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Calendar date in the user's local timezone, yyyy-MM-dd.");
const duration = z.number().int().min(1).max(1440);
const taskInput = z.object({ text, durationMinutes: duration.optional() });
const revision = z.number().int().nonnegative().optional().describe("Latest revision from Todoay reads, if known; rejects stale edits.");
const requiredRevision = z.number().int().nonnegative().describe("Current revision from get_overview. A stale revision is rejected.");
const taskId = id.describe("Full search result ID: task:yyyy-MM-dd:id or thread-task:threadId:taskId.");
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
type Revision = { expectedRevision?: number };
type RequiredRevision = { expectedRevision: number };

export function registerWriteTools(server: McpServer, repository: TodoayRepository) {
  const mutate = async <T>(expectedRevision: number | undefined, operation: (draft: TodoayState, stamp: MutationStamp) => T) => {
    const current = await repository.loadSnapshot();
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw new Error("Todoay changed since the requested revision. Read the latest data before retrying.");
    }
    // Normalize to obtain an independent draft and compare semantic state, avoiding no-op history commits.
    const draft = normalizeState(structuredClone(current.state));
    const value = operation(draft, mutations.newStamp(draft));
    const next = normalizeState(draft);
    if (serializeState(next) === serializeState(current.state)) {
      return result({ changed: false, revision: current.revision, result: value });
    }
    const saved = await repository.commitSnapshot(next, current.revision);
    return result({ changed: true, revision: saved.revision, updatedAt: saved.updatedAt, result: value });
  };

  server.registerTool("create_task", {
    title: "Add a dated task",
    description: "Create one dated Todoay task. Supply the intended local calendar date. Creates a versioned history entry.",
    annotations: additive,
    inputSchema: { date, text, durationMinutes: duration.optional(), expectedRevision: revision },
  }, ({ date, text, durationMinutes, expectedRevision }: Revision & mutations.TaskInput & { date: string }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.createTask(draft, date, { text, durationMinutes }, stamp)));

  server.registerTool("create_thread", {
    title: "Create a thread",
    description: "Create a Todoay thread (an undated checklist), optionally with up to 50 initial tasks in one history entry. Search existing threads first when the user wants to reuse a list.",
    annotations: additive,
    inputSchema: { title, tasks: z.array(taskInput).max(50).optional(), expectedRevision: revision },
  }, ({ title, tasks, expectedRevision }: Revision & { title: string; tasks?: mutations.TaskInput[] }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.createThread(draft, title, tasks ?? [], stamp)));

  server.registerTool("add_thread_tasks", {
    title: "Add tasks to a thread",
    description: "Append one or more tasks to an existing active thread without replacing its current tasks. Fetch the thread first to avoid unintended duplicates.",
    annotations: additive,
    inputSchema: { threadId: id, tasks: z.array(taskInput).min(1).max(50), expectedRevision: revision },
  }, ({ threadId, tasks, expectedRevision }: Revision & { threadId: string; tasks: mutations.TaskInput[] }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.addThreadTasks(draft, threadId, tasks, stamp)));

  server.registerTool("update_task", {
    title: "Edit a task",
    description: "Change only the supplied text, duration, completion or pinned fields of an existing dated or thread task. Shared task references are updated consistently across all linked dates and the thread. Use explicit requested values, not a toggle; null clears duration.",
    annotations: idempotentModification,
    inputSchema: { taskId, text: text.optional(), durationMinutes: duration.nullable().optional(), completed: z.boolean().optional(), pinned: z.boolean().optional(), expectedRevision: revision },
  }, ({ taskId, expectedRevision, ...patch }: Revision & mutations.TaskPatch & { taskId: string; pinned?: boolean }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.updateTask(draft, taskId, patch, stamp)));

  server.registerTool("move_task", {
    title: "Reschedule a dated task",
    description: "Move one dated task instance to another date, preserving its task reference, content, completion and thread link. Refuses to remove or replace an existing matching instance on the destination date.",
    annotations: modifying,
    inputSchema: { taskId: id.describe("Full dated task ID returned by search: task:yyyy-MM-dd:id."), toDate: date, expectedRevision: revision },
  }, ({ taskId, toDate, expectedRevision }: Revision & { taskId: string; toDate: string }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.moveTask(draft, taskId, toDate, stamp)));

  server.registerTool("schedule_thread_task", {
    title: "Schedule a thread task",
    description: "Add a linked dated instance of an existing thread task without removing it from the thread. Already scheduled instances on the same date are not duplicated.",
    annotations: { ...additive, idempotentHint: true },
    inputSchema: { threadId: id, threadTaskId: id, date, expectedRevision: revision },
  }, ({ threadId, threadTaskId, date, expectedRevision }: Revision & { threadId: string; threadTaskId: string; date: string }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.scheduleThreadTask(draft, threadId, threadTaskId, date, stamp)));

  server.registerTool("update_thread", {
    title: "Edit a thread",
    description: "Rename, pin, unpin, archive or unarchive an existing thread. Its tasks are preserved.",
    annotations: idempotentModification,
    inputSchema: { threadId: id, title: title.optional(), archived: z.boolean().optional(), pinned: z.boolean().optional(), expectedRevision: revision },
  }, ({ threadId, expectedRevision, ...patch }: Revision & { threadId: string; title?: string; archived?: boolean; pinned?: boolean }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.updateThread(draft, threadId, patch, stamp)));

  server.registerTool("create_note", {
    title: "Create a note",
    description: "Create a dated note with a title and content. This does not overwrite existing notes.",
    annotations: additive,
    inputSchema: { date, title, content: z.string().max(100000), expectedRevision: revision },
  }, ({ date, title, content, expectedRevision }: Revision & { date: string; title: string; content: string }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.createNote(draft, date, title, content, stamp)));

  server.registerTool("update_note", {
    title: "Edit a note",
    description: "Change only supplied note title, content or pinned status. Content replaces the existing complete note text; fetch first to preserve unrelated material. All date links retain the same note.",
    annotations: idempotentModification,
    inputSchema: { noteId: id, title: title.optional(), content: z.string().max(100000).optional(), pinned: z.boolean().optional(), expectedRevision: revision },
  }, ({ noteId, expectedRevision, ...patch }: Revision & { noteId: string; title?: string; content?: string; pinned?: boolean }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.updateNote(draft, noteId, patch, stamp)));

  server.registerTool("delete_task", {
    title: "Delete a task",
    description: "Delete one dated task instance, or a thread task and ALL its linked dated instances. This is destructive: obtain explicit user confirmation of the exact deletion and its scope before calling. Read the current revision using get_overview first.",
    annotations: modifying,
    inputSchema: { taskId, expectedRevision: requiredRevision },
  }, ({ taskId, expectedRevision }: RequiredRevision & { taskId: string }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.deleteTask(draft, taskId, stamp)));

  server.registerTool("delete_thread", {
    title: "Delete a thread and its tasks",
    description: "Delete a thread, every task in it, and the tasks' linked dated instances. This is destructive: obtain explicit user confirmation of the entire deletion and its scope before calling. Read the current revision using get_overview first.",
    annotations: modifying,
    inputSchema: { threadId: id, expectedRevision: requiredRevision },
  }, ({ threadId, expectedRevision }: RequiredRevision & { threadId: string }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.deleteThread(draft, threadId, stamp)));

  server.registerTool("delete_note", {
    title: "Delete a note everywhere",
    description: "Delete the note document and every date link to it. This is destructive: obtain explicit user confirmation before calling. Read the current revision using get_overview first.",
    annotations: modifying,
    inputSchema: { noteId: id, expectedRevision: requiredRevision },
  }, ({ noteId, expectedRevision }: RequiredRevision & { noteId: string }) =>
    mutate(expectedRevision, (draft, stamp) => mutations.deleteNote(draft, noteId, stamp)));
}
