import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTodoayMcpServer } from "../../mcp/server.ts";
import type { TodoayRepository, TodoaySnapshot } from "../../mcp/todoayRepository.ts";
import { createInitialState, mergeTodoayStates } from "../../src/lib/sync.ts";
import type { TodoayState } from "../../src/lib/types.ts";
import { applyRevertPatch } from "../../src/lib/store.tsx";

describe("Todoay MCP write tools over MCP protocol", () => {
  let client: Client;
  let server: ReturnType<typeof createTodoayMcpServer>;
  let snapshot: TodoaySnapshot;
  let commits: TodoayState[];
  let race: boolean;

  beforeEach(async () => {
    snapshot = { state: createInitialState(), revision: 1, updatedAt: null };
    commits = [structuredClone(snapshot.state)];
    race = false;
    const repo: TodoayRepository = {
      loadSnapshot: async () => structuredClone(snapshot),
      listHistory: async () => [],
      commitSnapshot: async (state, expectedRevision) => {
        if (race) snapshot.revision++;
        if (expectedRevision !== snapshot.revision) throw new Error("revision conflict");
        snapshot = { state: structuredClone(state), revision: snapshot.revision + 1, updatedAt: new Date().toISOString() };
        commits.push(structuredClone(state));
        return snapshot;
      },
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    server = createTodoayMcpServer(repo);
    client = new Client({ name: "todoay-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });
  afterEach(async () => {
    await client.close();
    await server.close();
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const block = (response.content as { type: string; text: string }[])[0];
    return JSON.parse(block.text);
  }

  it("discovers real write tools with accurate confirmation annotations and no history deletion", async () => {
    const { tools } = await client.listTools();
    expect(tools.filter(tool => tool.annotations?.readOnlyHint)).toHaveLength(9);
    expect(tools.find(tool => tool.name === "create_task")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(tools.find(tool => tool.name === "delete_thread")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.some(tool => tool.name.includes("delete_history"))).toBe(false);
  });

  it("creates, edits, completes, finds and reschedules a dated task, committing exactly once per change", async () => {
    const added = await call("create_task", { date: "2026-12-22", text: "Test task", durationMinutes: 20 });
    const taskId = added.result.id;
    expect(added.revision).toBe(2);
    const edited = await call("update_task", { taskId, text: "Edited", completed: true, durationMinutes: null });
    expect(edited.result.task).toMatchObject({ text: "Edited", completed: true });
    expect(edited.result.task.durationMinutes).toBeUndefined();
    expect((await call("update_task", { taskId, completed: true })).changed).toBe(false);
    const moved = await call("move_task", { taskId, toDate: "2026-12-23" });
    const found = await call("fetch", { id: moved.result.id });
    expect(found.task).toMatchObject({ text: "Edited", completed: true, sourceDate: "2026-12-23" });
    expect((await call("search", { query: "Edited" })).results).toHaveLength(1);
    expect(commits).toHaveLength(4);
  });

  it("appends to threads, schedules references, synchronizes edits and deletes with tombstones", async () => {
    const { result } = await call("create_thread", { title: "Packing", tasks: [{ text: "Item 1" }] });
    const threadId = result.threadId;
    const added = await call("add_thread_tasks", { threadId, tasks: [{ text: "Item 2" }, { text: "Item 3" }] });
    const task = added.result.tasks[0].task;
    const scheduled = await call("schedule_thread_task", { threadId, threadTaskId: task.id, date: "2026-12-23" });
    expect((await call("schedule_thread_task", { threadId, threadTaskId: task.id, date: "2026-12-23" })).changed).toBe(false);
    await call("update_task", { taskId: scheduled.result.id, text: "Edited item", completed: true });
    const thread = await call("get_thread", { threadId });
    expect(thread.thread.tasks).toHaveLength(3);
    expect(thread.thread.tasks[1]).toMatchObject({ text: "Edited item", completed: true, completedAt: expect.any(String) });
    const beforeDelete = structuredClone(snapshot.state);
    await call("delete_task", { taskId: added.result.tasks[0].id, expectedRevision: snapshot.revision });
    expect(snapshot.state.syncMetadata.threadTaskTombstones[task.id]).toBeDefined();
    expect(snapshot.state.syncMetadata.todoTombstones[scheduled.result.task.id]).toBeDefined();
    expect(mergeTodoayStates(beforeDelete, snapshot.state).threads[0].tasks).toHaveLength(2);
    await call("update_thread", { threadId, title: "Renamed" });
    await call("delete_thread", { threadId, expectedRevision: snapshot.revision });
    expect(snapshot.state.threads).toHaveLength(0);
    expect(snapshot.state.syncMetadata.threadTombstones[threadId]).toBeDefined();
  });

  it("creates and edits shared notes, deletes their links, and supports existing selective revert", async () => {
    const created = await call("create_note", { date: "2026-12-22", title: "Test note", content: "First" });
    const noteId = created.result.noteId;
    const before = structuredClone(snapshot.state);
    await call("update_note", { noteId, content: "Second" });
    const after = structuredClone(snapshot.state);
    await call("create_task", { date: "2026-12-22", text: "Unrelated task" });
    const reverted = applyRevertPatch(snapshot.state, after, before, {
      updatedAt: "2099-01-01T00:00:00.000Z", mutationId: "test-revert",
    });
    expect(reverted.noteDocs[noteId].content).toBe("First");
    expect(reverted.todosByDate["2026-12-22"]).toHaveLength(1);
    await call("delete_note", { noteId, expectedRevision: snapshot.revision });
    expect(snapshot.state.noteDocs[noteId]).toBeUndefined();
    expect(snapshot.state.noteIdsByDate["2026-12-22"]).toEqual([]);
    expect(snapshot.state.syncMetadata.noteLinkTombstones["2026-12-22"][noteId]).toBeDefined();
    expect(mergeTodoayStates(before, snapshot.state).noteDocs[noteId]).toBeUndefined();
  });

  it("rejects invalid dates, unknown IDs, unrevisioned deletion and stale concurrent writes", async () => {
    const create = await call("create_task", { date: "2026-12-22", text: "Keep me" });
    const taskId = create.result.id;
    for (const [name, args] of [
      ["create_task", { date: "2026-02-30", text: "Invalid" }],
      ["update_task", { taskId: "task:2026-12-22:missing", text: "Bad" }],
      ["delete_task", { taskId }],
      ["delete_task", { taskId, expectedRevision: 1 }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    }
    expect(commits).toHaveLength(2);
    race = true;
    expect((await client.callTool({ name: "update_task", arguments: { taskId, text: "Stale change" } })).isError).toBe(true);
    expect(snapshot.state.todosByDate["2026-12-22"][0].text).toBe("Keep me");
    expect(commits).toHaveLength(2);
  });
});
