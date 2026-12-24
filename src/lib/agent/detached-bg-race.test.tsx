// @vitest-environment jsdom
/**
 * THE USER'S EXACT BUG — "after ai do all the task in bg we enter the ui it
 * delete all the reasoning and normal generated text keeps only toolm
 * call".
 *
 * Two races in the entry-after-completion flow, reproduced here with the
 * REAL modules (processor + feeder + checkpointer + landing):
 *
 * RACE 1 (the partial-flush preserve): the user enters while the run is
 * already terminal. The SSE bridge replays a LONG event log; the adoption
 * poll sees terminal on its first poll and the 4s drain cap fires
 * MID-REPLAY. flushBeforeLand then checkpoints the bubble in its
 * MID-REPLAY state — the tool cards landed, the text/reasoning deltas
 * still in flight. The history fetch then hiccups at the landing moment
 * (2 attempts, best-effort). preserveExisting sees "the bubble has parts"
 * → settles the PARTIAL state in place: reasoning + text are gone, only
 * the tool card survives.
 *
 * RACE 2 (the trailing-checkpoint clobber): the landing lands the FULL
 * response from history; the bridge (still draining) then delivers a few
 * more events and the throttled checkpointer fires one LAST time — its
 * write() only checks the EXEC STORE's streaming flag, which nothing
 * settles at landing, so saveAgentCheckpoint OVERWRITES the fully landed
 * Dexie row with the mid-replay exec-store state.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const USER = "user_bg_race";

const SEED = [
  { role: "system", content: "You are Onyx." },
  { role: "user", content: "prior question" },
  { role: "user", content: "Do the task: write hello.txt" },
];
const HISTORY_FULL = [
  ...SEED,
  {
    role: "assistant",
    content: "",
    reasoning: "I should use the tool to write the file.",
    tool_calls: [
      { id: "call_1", type: "function", function: { name: "create_file", arguments: "{\"path\":\"hello.txt\",\"content\":\"hi\"}" } },
    ],
  },
  { role: "tool", tool_call_id: "call_1", name: "create_file", content: "wrote hello.txt" },
  {
    role: "assistant",
    content: "The task is complete: hello.txt now contains hi.",
    reasoning: "The tool succeeded, so I can answer.",
  },
];
const EVENTS_FULL: Array<{ i: number; type: string; ts: number; data?: Record<string, unknown> }> = [
  { i: 1, type: "run.started", ts: 1000, data: { model: "m1", seed_count: 3 } },
  { i: 2, type: "round.started", ts: 1100, data: { round: 1 } },
  { i: 3, type: "reasoning.delta", ts: 1200, data: { text: "I should use the tool to write the file." } },
  { i: 4, type: "tool.started", ts: 1300, data: { call_id: "call_1", name: "create_file", args: { path: "hello.txt", content: "hi" } } },
  { i: 5, type: "tool.result", ts: 1400, data: { call_id: "call_1", result: "wrote hello.txt" } },
  { i: 6, type: "round.started", ts: 1500, data: { round: 2 } },
  { i: 7, type: "reasoning.delta", ts: 1600, data: { text: "The tool succeeded, so I can answer." } },
  { i: 8, type: "response.delta", ts: 1700, data: { text: "The task is complete: " } },
  { i: 9, type: "response.delta", ts: 1800, data: { text: "hello.txt now contains hi." } },
  { i: 10, type: "response.completed", ts: 1900, data: { content: "The task is complete: hello.txt now contains hi." } },
];

// What the bridge delivered by the time the drain cap fired: the tool
// round only — NO reasoning, NO final text.
const EVENTS_PARTIAL = EVENTS_FULL.slice(0, 5);

let historyFetchFails = false;
const fakeClient = {
  execGet: vi.fn(async (executionId: string, opts?: { includeHistory?: boolean }) => {
    if (opts?.includeHistory) {
      if (historyFetchFails) throw new Error("sandbox unreachable at landing");
      return {
        executionId,
        meta: { state: "completed" },
        result: { state: "completed" },
        runnerAlive: false,
        heartbeatAgeMs: 5000,
        terminal: true,
        history: HISTORY_FULL,
        sandboxTodos: null,
        statusProjection: { status: "completed" },
      };
    }
    return {
      executionId,
      meta: { state: "completed" },
      result: { state: "completed" },
      runnerAlive: false,
      heartbeatAgeMs: 5000,
      terminal: true,
      statusProjection: { status: "completed" },
    };
  }),
  execEvents: vi.fn(async () => ({ events: EVENTS_FULL, cursor: EVENTS_FULL.length, state: "completed", terminal: true })),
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
import type { DetachedRunRow } from "./detached-run";

let convId = "";
let bubbleId = ""; // the REAL placeholder id addMessage minted

beforeEach(async () => {
  historyFetchFails = false;
  fakeClient.execGet.mockClear();
  fakeClient.execEvents.mockClear();
  const conv = await conversationService.create(USER, "BG race");
  convId = conv.id;
  await conversationService.addMessage(convId, USER, {
    role: "user",
    content: "Do the task: write hello.txt",
  });
  const placeholder = await conversationService.addMessage(convId, USER, {
    role: "assistant",
    content: "",
    parts: [],
  });
  await conversationService.updateMessage(placeholder.id, { is_streaming: true } as never);
  bubbleId = placeholder.id;
  const row: DetachedRunRow = {
    id: "run_race",
    user_id: USER,
    conversation_id: convId,
    sandbox_id: "sbx_race",
    exec_id: "x_race",
    status: "running",
    prompt: "Do the task: write hello.txt",
    seed_count: SEED.length,
    provider_model: "m1",
    chat_url: "",
    started_at: Date.now() - 60_000,
    updated_at: Date.now() - 60_000,
  };
  await getDB().detached_runs.put(row);
});

afterEach(async () => {
  const db = getDB();
  await db.detached_runs.where("conversation_id").equals(convId).delete();
  await db.conversations.delete(convId);
});

/** The reattach wiring (use-chat 1595-1677), mirroring
 *  makeDetachedCheckpointer's write() exactly. */
async function buildRattachWiring(): Promise<{
  feed: (ev: unknown) => void;
  flushBeforeLand: () => Promise<void>;
  checkpoint: () => Promise<void>;
}> {
  const { createExecutionChatStore } = await import("@/stores/chat-store");
  const { AgentEventProcessor } = await import("./event-processor");
  const { sandboxEventFeeder } = await import("./sandbox-stream-events");
  const store = createExecutionChatStore(() => true);
  const processor = new AgentEventProcessor({
    store,
    getConversationId: () => convId,
    onTurnEnd: () => undefined,
  });
  const rows = await conversationService.getMessages(convId, USER);
  const { conversationMessageToChatMessage } = await import("@/lib/conversation-to-chat");
  store
    .getState()
    .replaceAllMessages(
      rows.map((r) =>
        conversationMessageToChatMessage({
          id: r.id,
          conversation_id: r.conversation_id,
          role: r.role as "user" | "assistant" | "system",
          content: r.content,
          created_at: r.created_at,
          parts: r.parts ?? null,
          thinking: (r as { thinking?: string | null }).thinking,
          reasoning: (r as { reasoning?: string | null }).reasoning,
        }),
      ),
    );
  const generationId = "x_race";
  processor.adoptStreamingMessage(bubbleId, generationId, { hydrate: true });
  const feed = sandboxEventFeeder(processor, generationId);
  const checkpoint = async () => {
    const msg = store.getState().messages.find((m) => m.id === bubbleId);
    if (!msg || msg.isStreaming === false) return;
    // Mirrors the FIXED makeDetachedCheckpointer contract: a checkpoint
    // may only write while the Dexie row still says it is streaming — the
    // landing owns the row once it settles.
    const row = await conversationService.getMessageById(bubbleId);
    if (row && (row as { is_streaming?: boolean }).is_streaming !== true) return;
    await conversationService.saveAgentCheckpoint(convId, USER, bubbleId, {
      content: msg.content ?? "",
      thinking: msg.thinking || undefined,
      reasoning: msg.reasoning || undefined,
      parts: msg.parts ?? [],
      toolCalls: (msg.toolCalls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.name,
        args: (tc.args ?? {}) as Record<string, unknown>,
        result: tc.result,
        status: tc.status === "running" ? "running" : tc.status === "error" ? "error" : "completed",
      })),
      isStreaming: true,
    });
  };
  return {
    feed: (ev: unknown) => feed(ev as never),
    flushBeforeLand: async () => {
      processor.flush();
      await checkpoint();
    },
    checkpoint,
  };
}

async function bubbleRow(): Promise<{
  content: string;
  parts: Array<{ type: string }>;
  thinking?: string | null;
}> {
  return (await getDB().messages.get(bubbleId)) as never;
}

describe("RACE 1 — mid-replay flush + failed history fetch (the reported wipe)", () => {
  it("lands the durable event log's reasoning + text, never the tool-only partial", async () => {
    await seedRunFlag();
    historyFetchFails = true; // the landing-moment transient
    const wiring = await buildRattachWiring();
    // The bridge delivered only the tool round before the drain cap fired.
    for (const ev of EVENTS_PARTIAL) wiring.feed(ev);
    await new Promise((r) => setTimeout(r, 80)); // let the processor gates flush

    const result = await adoptDetachedRun({
      userId: USER,
      conversationId: convId,
      messageId: bubbleId,
      sandboxId: "sbx_race",
      onEvent: (ev) => wiring.feed(ev),
      flushBeforeLand: wiring.flushBeforeLand,
      isCancelled: () => false,
      fallbackRef: null,
    });
    expect(result.status).toBe("completed");
    expect(result.cancelled).toBe(false);

    const row = await bubbleRow();
    const types = row.parts.map((p) => p.type);
    expect(types).toContain("tool");
    expect(types).toContain("text");
    expect((row.content ?? "").trim()).toBe("The task is complete: hello.txt now contains hi.");
  }, 20_000);
});

describe("RACE 2 — trailing checkpoint after the landing", () => {
  it("never overwrites the landed row (the write guard must check the Dexie row)", async () => {
    const wiring = await buildRattachWiring();
    const result = await adoptDetachedRun({
      userId: USER,
      conversationId: convId,
      messageId: bubbleId,
      sandboxId: "sbx_race",
      onEvent: (ev) => wiring.feed(ev),
      flushBeforeLand: wiring.flushBeforeLand,
      isCancelled: () => false,
      fallbackRef: null,
    });
    expect(result.status).toBe("completed");
    const landed = await bubbleRow();
    expect((landed.content ?? "").trim()).toBe("The task is complete: hello.txt now contains hi.");

    // The bridge delivers the stale tail AFTER the landing (the adoption
    // closed it mid-replay) and the throttled checkpointer fires one last
    // time on those events.
    for (const ev of EVENTS_PARTIAL) {
      wiring.feed(ev);
      await wiring.checkpoint();
    }
    await new Promise((r) => setTimeout(r, 120));

    const after = await bubbleRow();
    expect((after.content ?? "").trim()).toBe("The task is complete: hello.txt now contains hi.");
    expect(after.parts.map((p) => p.type)).toContain("text");
  }, 20_000);
});

/** No-op: the run row is seeded in beforeEach; kept for symmetry. */
async function seedRunFlag(): Promise<void> {
  /* seeded in beforeEach */
}
