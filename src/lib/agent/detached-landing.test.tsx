// @vitest-environment jsdom
/**
 * landDetachedRun — the NEVER-WIPE contract (the "(the run finished
 * without a final message)" fix).
 *
 * The user's exact failure: the run completed, the UI had streamed its
 * real content + reasoning + tool cards, and the landing then REPLACED the
 * whole bubble with "(the run finished without a final message)" — because
 * the history fetch (agentStatus includeHistory) failed at the landing
 * moment. The bubble's own checkpointed state IS the run's real final
 * output: a backend-confirmed COMPLETED run settles it in place — content,
 * reasoning blocks and tool cards untouched, no synthetic copy.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The E2B client seam: the adoption's status polls + the landing's history
// fetch both go through getE2BClient. Status polls answer normally; the
// HISTORY fetch (includeHistory) throws — the exact transient that wiped
// real content.
let statusPolls = 0;
const fakeClient = {
  agentStatus: vi.fn(async (opts?: { includeHistory?: boolean }) => {
    if (opts?.includeHistory) throw new Error("sandbox unreachable at landing");
    statusPolls += 1;
    // Poll 1: still running; poll 2+: completed (backend-confirmed).
    return statusPolls < 2
      ? { sandboxId: "sbx", noSandbox: false, status: { status: "starting" }, history: null, logTail: null, sandboxTodos: null, runnerAlive: true }
      : { sandboxId: "sbx", noSandbox: false, status: { status: "completed" }, history: null, logTail: null, sandboxTodos: null, runnerAlive: false };
  }),
  // EXEC LANE (the deployed dispatch): the STATUS poll answers normally
  // (running → completed); the LANDING history fetch (includeHistory)
  // throws — the exact transient that wiped real content.
  execGet: vi.fn(async (executionId: string, opts?: { includeHistory?: boolean }) => {
    if (opts?.includeHistory) throw new Error("sandbox unreachable at landing");
    statusPolls += 1;
    const terminal = statusPolls >= 2;
    return {
      executionId,
      meta: terminal ? { state: "completed" } : { state: "running" },
      result: terminal ? { state: "completed" } : null,
      runnerAlive: !terminal,
      heartbeatAgeMs: 0,
      terminal,
      history: null,
      sandboxTodos: null,
    };
  }),
  execEvents: vi.fn(async () => ({ events: [] })),
};

vi.mock("@/lib/e2b/client", async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getE2BClient: () => fakeClient };
});
vi.mock("@/lib/workspace/client", async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getE2BClient: () => fakeClient };
});
vi.mock("@/lib/e2b/env-key", () => ({ getEffectiveE2BKey: async () => "test_key" }));
// The detached lane resolves its key through the Cloudflare workspace seam
// (follow-up PRD: background orchestration runs on the user's Worker) —
// mirror the e2b mock there.
vi.mock("@/lib/workspace/env-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace/env-key")>()),
  getEffectiveE2BKey: async () => "test_key",
}));

import { adoptDetachedRun } from "./detached-run";
import { conversationService } from "@/lib/services";
import { getDB } from "@/lib/db";

const USER = "user_landing";
let convId = "";

beforeEach(async () => {
  statusPolls = 0;
  fakeClient.agentStatus.mockClear();
  const conv = await conversationService.create(USER, "Landing preserve");
  convId = conv.id;
});

afterEach(async () => {
  const db = getDB();
  await db.detached_runs.where("conversation_id").equals(convId).delete();
  await db.conversations.delete(convId);
});

/** The checkpointed bubble the checkpointer kept while the user watched:
 * real streamed content, a reasoning block, a completed tool card. */
async function seedBubble() {
  const saved = await conversationService.addMessage(convId, USER, {
    role: "assistant",
    content: "THE REAL STREAMED FINAL ANSWER",
    parts: [
      { id: "p_think", type: "thinking", content: "I should build it first." },
      {
        id: "p_tool",
        type: "tool",
        toolCall: {
          id: "call_real",
          name: "create_file",
          args: { path: "a.txt" },
          result: "created a.txt",
          status: "completed",
          startedAt: Date.now(),
          endedAt: Date.now(),
        },
      },
      { id: "p_text", type: "text", content: "THE REAL STREAMED FINAL ANSWER" },
    ],
    is_streaming: true,
  });
  return saved.id;
}

async function seedRunRow(sandboxId: string, seedCount: number, execId?: string) {
  await getDB().detached_runs.put({
    id: `run_${seedCount}`,
    user_id: USER,
    conversation_id: convId,
    sandbox_id: sandboxId,
    status: "running",
    prompt: "build it",
    seed_count: seedCount,
    provider_model: "m",
    chat_url: "http://gw",
    started_at: Date.now() - 5000,
    updated_at: Date.now() - 5000,
    ...(execId ? { exec_id: execId, exec_type: "background" } : {}),
  } as never);
}

describe("landDetachedRun — never wipe a streamed bubble (the missing-final-message fix)", () => {
  it(
    "a COMPLETED run whose history fetch fails keeps the streamed content, reasoning and tool cards — no placeholder, no wipe",
    { timeout: 90_000 },
    async () => {
      const bubbleId = await seedBubble();
      await seedRunRow("sbx", 1);

      const result = await adoptDetachedRun({
        userId: USER,
        conversationId: convId,
        messageId: bubbleId,
        sandboxId: "sbx",
        isCancelled: () => false,
      });

      // The backend said COMPLETED — the landing must report that.
      expect(result.status).toBe("completed");

      const rows = await conversationService.getMessages(convId, USER);
      const bubble = rows.find((r) => r.id === bubbleId)!;
      // The real streamed state survived the landing — NEVER replaced.
      expect((bubble as { content?: string }).content).toBe(
        "THE REAL STREAMED FINAL ANSWER",
      );
      expect((bubble as { content?: string }).content).not.toContain(
        "run finished without a final message",
      );
      expect((bubble as { is_streaming?: boolean }).is_streaming).toBe(false);
      const parts = (bubble as { parts?: Array<{ type: string }> }).parts ?? [];
      expect(parts.some((p) => p.type === "thinking")).toBe(true);
      expect(parts.some((p) => p.type === "tool")).toBe(true);
      expect(parts.some((p) => p.type === "text")).toBe(true);
      // The generation summary settled honestly (completed, not failed).
      const gen = (bubble as { generation?: { failed?: boolean } }).generation;
      expect(gen?.failed).toBe(false);
    },
  );

  it(
    "EXEC LANE (the deployed dispatch): a COMPLETED run whose exec history fetch fails keeps the streamed message — no placeholder, no wipe",
    { timeout: 90_000 },
    async () => {
      const bubbleId = await seedBubble();
      await seedRunRow("sbx", 3, "exec_lane_x");

      const result = await adoptDetachedRun({
        userId: USER,
        conversationId: convId,
        messageId: bubbleId,
        sandboxId: "sbx",
        isCancelled: () => false,
      });

      expect(result.status).toBe("completed");
      const rows = await conversationService.getMessages(convId, USER);
      const bubble = rows.find((r) => r.id === bubbleId)!;
      expect((bubble as { content?: string }).content).toBe(
        "THE REAL STREAMED FINAL ANSWER",
      );
      expect((bubble as { content?: string }).content).not.toContain(
        "run finished without a final message",
      );
      expect((bubble as { is_streaming?: boolean }).is_streaming).toBe(false);
      const parts = (bubble as { parts?: Array<{ type: string }> }).parts ?? [];
      expect(parts.some((p) => p.type === "thinking")).toBe(true);
      expect(parts.some((p) => p.type === "tool")).toBe(true);
    },
  );

  it(
    "settles the streamed bubble in place — exactly ONE assistant bubble, no duplicates",
    { timeout: 90_000 },
    async () => {
      const bubbleId = await seedBubble();
      await seedRunRow("sbx", 1);

      await adoptDetachedRun({
        userId: USER,
        conversationId: convId,
        messageId: bubbleId,
        sandboxId: "sbx",
        isCancelled: () => false,
      });

      const rows = await conversationService.getMessages(convId, USER);
      expect(rows.filter((r) => r.role === "assistant")).toHaveLength(1);
      expect(rows[0]!.id).toBe(bubbleId);
    },
  );
});
