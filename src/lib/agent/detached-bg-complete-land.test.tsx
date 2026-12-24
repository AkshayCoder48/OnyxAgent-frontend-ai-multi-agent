// @vitest-environment jsdom
/**
 * ENTRY-AFTER-COMPLETION — the user's exact report: "after ai do all the
 * task in bg we enter the ui it delete all the reasoning and normal
 * generated text keeps only toolm call".
 *
 * Scenario: the whole run happened with the app closed (the bubble row
 * holds NOTHING — the placeholder doSend created), the run completed in
 * the sandbox, the user opens the UI. The reattach path must land the
 * FULL response: reasoning blocks, tool cards AND the final text.
 *
 * This harness replicates use-chat's reattach wiring END TO END with the
 * REAL modules: exec store + AgentEventProcessor (claim via
 * adoptStreamingMessage) + the sandbox event feeder (the RAW runner event
 * shapes — response.delta carries data.text) + the detached checkpointer
 * contract (flushBeforeLand) + the REAL adoptDetachedRun landing.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const USER = "user_bg_land";

// The run the sandbox actually recorded: seed [system, u_hist, prompt]
// (seed_count=3, exactly what buildSeedMessages produces), then a 2-round
// answer — round 1: reasoning + a tool call; round 2: reasoning + the
// final text.
const SEED = [
  { role: "system", content: "You are Onyx." },
  { role: "user", content: "prior question" },
  { role: "user", content: "Do the task: write hello.txt" },
];
const HISTORY = [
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

// The RAW event log the SSE bridge tails (events.jsonl) — the runner's own
// vocabulary (data.text on response.delta / reasoning.delta).
const EVENTS: Array<{ i: number; type: string; ts: number; data?: Record<string, unknown> }> = [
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

const fakeClient = {
  execGet: vi.fn(async (executionId: string, opts?: { includeHistory?: boolean }) => {
    if (opts?.includeHistory) {
      return {
        executionId,
        meta: { state: "completed" },
        result: { state: "completed", final_text: "The task is complete: hello.txt now contains hi." },
        runnerAlive: false,
        heartbeatAgeMs: 5000,
        terminal: true,
        history: HISTORY,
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
  execEvents: vi.fn(async () => ({ events: EVENTS, cursor: EVENTS.length, state: "completed", terminal: true })),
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
let bubbleId = "";

beforeEach(async () => {
  fakeClient.execGet.mockClear();
  fakeClient.execEvents.mockClear();
  const conv = await conversationService.create(USER, "BG landing");
  convId = conv.id;
  await conversationService.addMessage(convId, USER, {
    role: "user",
    content: "Do the task: write hello.txt",
  });
  // The placeholder bubble doSend created — EMPTY (the app was closed the
  // whole run, no checkpoint ever fired), still flagged streaming.
  const placeholder = await conversationService.addMessage(convId, USER, {
    role: "assistant",
    content: "",
    parts: [],
  });
  await conversationService.updateMessage(placeholder.id, { is_streaming: true } as never);
  bubbleId = placeholder.id;

  const row: DetachedRunRow = {
    id: "run_bg1",
    user_id: USER,
    conversation_id: convId,
    sandbox_id: "sbx_bg",
    exec_id: "x_bg1",
    status: "running", // stale — only the UI updates it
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

describe("entry-after-completion (app closed the whole run)", () => {
  it("lands the full response — reasoning, tool cards AND final text", async () => {
    // ── the reattach wiring, exactly use-chat.ts 1595-1677 ────────────
    const { createExecutionChatStore } = await import("@/stores/chat-store");
    const { AgentEventProcessor } = await import("./event-processor");
    const { sandboxEventFeeder } = await import("./sandbox-stream-events");
    const executionStore = createExecutionChatStore(() => true);
    const processor = new AgentEventProcessor({
      store: executionStore,
      getConversationId: () => convId,
      onTurnEnd: () => undefined,
    });
    // Seed the store with the DB rows (the deterministic seed).
    const rows = await conversationService.getMessages(convId, USER);
    const { conversationMessageToChatMessage } = await import("@/lib/conversation-to-chat");
    executionStore
      .getState()
      .replaceAllMessages(
        rows.map((r) =>
          conversationMessageToChatMessage({
            id: r.id,
            conversation_id: r.conversation_id,
            role: r.role as "user" | "assistant" | "system",
            content: r.content,
            created_at: r.created_at,
          }),
        ),
      );
    const resumeGenerationId = "x_bg1";
    processor.adoptStreamingMessage(bubbleId, resumeGenerationId, { hydrate: true });
    const feed = sandboxEventFeeder(processor, resumeGenerationId);
    // The checkpointer contract (makeDetachedCheckpointer.flushNow): the
    // processor's buffers flush, then the store's message lands in Dexie.
    const flushBeforeLand = async () => {
      processor.flush();
      const msg = executionStore.getState().messages.find((m) => m.id === bubbleId);
      if (!msg || msg.isStreaming === false) return;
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

    // ── the adoption: poll → terminal → drain → flush → land ───────────
    const adoption = adoptDetachedRun({
      userId: USER,
      conversationId: convId,
      messageId: bubbleId,
      sandboxId: "sbx_bg",
      onEvent: (ev) => {
        feed(ev);
      },
      flushBeforeLand,
      isCancelled: () => false,
      fallbackRef: null,
    });
    // The bridge's burst replay (after=-1 → the whole log) — fired while
    // the first poll sleeps.
    await new Promise((r) => setTimeout(r, 100));
    for (const ev of EVENTS) {
      feed(ev as never);
    }
    const result = await adoption;

    expect(result.status).toBe("completed");
    expect(result.cancelled).toBe(false);

    const bubble = (await getDB().messages.get(bubbleId)) as unknown as {
      content: string;
      parts: Array<{ type: string; content?: string }>;
      thinking?: string | null;
      is_streaming: boolean;
    };
    // THE USER'S BUG: reasoning + text wiped, only the tool card left.
    expect(bubble.parts.map((p) => p.type)).toContain("thinking");
    expect(bubble.parts.map((p) => p.type)).toContain("tool");
    expect(bubble.parts.map((p) => p.type)).toContain("text");
    expect((bubble.content ?? "").trim()).toBe("The task is complete: hello.txt now contains hi.");
    expect(bubble.is_streaming).toBe(false);
  }, 20_000);
});
