/**
 * SCHEDULE SERVICE (Task 41) — the client-side scheduled-task service, against
 * the real Dexie (fake-indexeddb) with a mocked E2B client:
 *
 *   · createTask creates the task's REAL dedicated chat (conversation +
 *     first user message) + registers the definition (with the provider
 *     snapshot) + persists the mirror;
 *   · invalid schedules refuse with the engine's problem code;
 *   · syncTaskChat PUSHES unsent user messages to the sandbox inbox exactly
 *     once (last_inbox_at cursor) and PULLS finished occurrences as
 *     idempotent assistant messages — a repeated sync never duplicates
 *     (the occurrence_id ride-along is the dedupe key);
 *   · refreshFromServer heals the mirrors from the registry (the authority).
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Dexie from "dexie";

// The E2B client is fully mocked — the service talks to a fake sandbox.
const schedRegisterMock = vi.fn(async (task: Record<string, unknown>) => ({
  ok: true,
  task,
}));
const schedHistoryMock = vi.fn(async () => ({ ok: true, runs: [] as Array<Record<string, unknown>> }));
const schedInboxMock = vi.fn(async () => ({ ok: true, queued: 0 }));
const schedTickMock = vi.fn(async () => ({ ok: true, ticked: true }));
const schedListMock = vi.fn(async () => ({ ok: true, tasks: [] as Array<Record<string, unknown>> }));

vi.mock("@/lib/e2b/client", () => ({
  getE2BClient: () => ({
    schedRegister: schedRegisterMock,
    schedHistory: schedHistoryMock,
    schedInbox: schedInboxMock,
    schedTick: schedTickMock,
    schedList: schedListMock,
  }),
}));
vi.mock("@/lib/e2b/env-key", () => ({
  getEffectiveE2BKey: async () => "test_e2b_key",
}));
// The scheduler's background lane resolves its client + key through the
// Cloudflare workspace seam (follow-up PRD: scheduled tasks orchestrate on
// the user's Worker) — mirror the e2b mocks there.
vi.mock("@/lib/workspace/client", () => ({
  getE2BClient: () => ({
    schedRegister: schedRegisterMock,
    schedHistory: schedHistoryMock,
    schedInbox: schedInboxMock,
    schedTick: schedTickMock,
    schedList: schedListMock,
  }),
}));
vi.mock("@/lib/workspace/env-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace/env-key")>()),
  getEffectiveE2BKey: async () => "test_e2b_key",
}));

import { db } from "@/lib/db";
import { scheduleService } from "@/lib/scheduler/schedule-service";
import { conversationService } from "@/lib/services";

const USER = "user_sched_test";

beforeEach(async () => {
  schedRegisterMock.mockClear();
  schedHistoryMock.mockReset().mockResolvedValue({ ok: true, runs: [] });
  schedInboxMock.mockClear();
  schedTickMock.mockClear();
  schedListMock.mockReset().mockResolvedValue({ ok: true, tasks: [] });
  await db.scheduled_tasks.clear();
  await db.executions.clear();
});

describe("createTask — a real chat + registration + mirror", () => {
  it("creates the task's dedicated conversation + first user message + the mirror row", async () => {
    const created = await scheduleService.createTask({
      userId: USER,
      name: "Nightly audit",
      instructions: "Check the site and report.",
      schedule: { type: "daily", time: "09:00" },
      timezone: "Asia/Kolkata",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    // The dedicated persistent chat exists and carries the task prompt.
    const conv = await conversationService.get(created.conversationId, USER);
    expect(conv).not.toBeNull();
    const messages = await conversationService.getMessages(created.conversationId, USER);
    expect(messages.length).toBe(1);
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content).toContain("Check the site");
    // The registry registration carries the definition + provider snapshot.
    expect(schedRegisterMock).toHaveBeenCalledTimes(1);
    const registered = schedRegisterMock.mock.calls[0][0] as Record<string, unknown>;
    expect(registered.schedule).toEqual({ type: "daily", time: "09:00" });
    expect(registered.timezone).toBe("Asia/Kolkata");
    expect((registered.provider as Record<string, unknown>).chat_url).toBeTruthy();
    // The mirror row exists (local, instant, secret-free).
    const mirror = await db.scheduled_tasks.get(created.task.id);
    expect(mirror?.conversation_id).toBe(created.conversationId);
    expect(mirror?.next_run_at).toBeGreaterThan(0);
    expect(JSON.stringify(mirror)).not.toContain("chat_url");
    expect(JSON.stringify(mirror)).not.toContain("api_key");
  });

  it("refuses an invalid schedule with the engine's problem code", async () => {
    const created = await scheduleService.createTask({
      userId: USER,
      name: "Bad",
      instructions: "x",
      schedule: { type: "daily", time: "25:99" } as never,
      timezone: "UTC",
    });
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.error).toContain("missing_time");
    expect(schedRegisterMock).not.toHaveBeenCalled();
  });
});

describe("syncTaskChat — the two-way bridge, idempotent by construction", () => {
  async function seedTask(): Promise<{ taskId: string; conversationId: string }> {
    const created = await scheduleService.createTask({
      userId: USER,
      name: "T",
      instructions: "Do it",
      schedule: { type: "interval", intervalSec: 3600 },
      timezone: "UTC",
    });
    if (!created.ok) throw new Error(created.error);
    return { taskId: created.task.id, conversationId: created.conversationId };
  }

  it("lands finished occurrences once — a repeated sync never duplicates", async () => {
    const { taskId, conversationId } = await seedTask();
    const occ = {
      occurrence_id: "occ_t_1000",
      task_id: taskId,
      trigger: "schedule",
      scheduled_for: 1000,
      started_at: 1100,
      finished_at: 1200,
      duration_ms: 100,
      state: "completed",
      final_text: "The nightly audit passed.",
      error: null,
      error_code: null,
      tool_count: 2,
    };
    schedHistoryMock.mockResolvedValue({ ok: true, runs: [occ] });
    const first = await scheduleService.syncTaskChat(USER, taskId);
    expect(first).toBe(1);
    const second = await scheduleService.syncTaskChat(USER, taskId);
    expect(second).toBe(0); // the occurrence_id dedupe key — never duplicated
    const messages = await conversationService.getMessages(conversationId, USER);
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants.length).toBe(1);
    expect(assistants[0]?.content).toContain("nightly audit passed");
    // The dedupe key rides along on the row.
    const row = messages.find((m) => (m as { occurrence_id?: string }).occurrence_id === "occ_t_1000");
    expect(row).toBeTruthy();
  });

  it("pushes new user messages to the sandbox inbox exactly once", async () => {
    const { taskId, conversationId } = await seedTask();
    await conversationService.addMessage(conversationId, USER, {
      role: "user",
      content: "Please also check the footer links.",
    });
    await scheduleService.syncTaskChat(USER, taskId);
    expect(schedInboxMock).toHaveBeenCalledTimes(1);
    const pushed = schedInboxMock.mock.calls[0][1] as Array<{ content: string }>;
    expect(pushed.length).toBe(1);
    expect(pushed[0]?.content).toContain("footer links");
    // Second sync: the last_inbox_at cursor means nothing new pushes.
    await scheduleService.syncTaskChat(USER, taskId);
    expect(schedInboxMock).toHaveBeenCalledTimes(1);
    // The mirror's cursor advanced.
    const mirror = await db.scheduled_tasks.get(taskId);
    expect(mirror?.last_inbox_at).toBeGreaterThan(0);
  });

  it("taskForConversation finds the task for its chat (and only there)", async () => {
    const { taskId, conversationId } = await seedTask();
    const view = await scheduleService.taskForConversation(USER, conversationId);
    expect(view?.id).toBe(taskId);
    const other = await conversationService.create(USER, "Not a task");
    expect(await scheduleService.taskForConversation(USER, other.id)).toBeNull();
  });
});

describe("refreshFromServer — the registry is the authority", () => {
  it("heals a drifted mirror (enabled/bookkeeping) from the server task", async () => {
    const created = await scheduleService.createTask({
      userId: USER,
      name: "T",
      instructions: "Do it",
      schedule: { type: "daily", time: "07:30" },
      timezone: "UTC",
    });
    if (!created.ok) throw new Error(created.error);
    // The sandbox pauses the task + records a run; the mirror is stale.
    schedListMock.mockResolvedValue({
      ok: true,
      tasks: [
        {
          id: created.task.id,
          conversation_id: created.conversationId,
          name: "T",
          instructions: "Do it",
          schedule: { type: "daily", time: "07:30" },
          timezone: "UTC",
          enabled: false,
          misfire_policy: "run_missed",
          has_provider: true,
          provider_model: "m",
          next_run_at: null,
          last_run_at: 12345,
          last_run_state: "completed",
          last_occurrence_id: "occ_t_1",
        },
      ],
      daemon: {},
    });
    const refreshed = await scheduleService.refreshFromServer(USER);
    const t = refreshed.find((x) => x.id === created.task.id);
    expect(t?.enabled).toBe(false); // healed from the registry
    expect(t?.lastRunAt).toBe(12345);
    expect(t?.lastRunState).toBe("completed");
  });
});

// Silence Dexie's unhandled rejection noise in the upgrade-chain teardown.
Dexie.delete("onyxagent");
