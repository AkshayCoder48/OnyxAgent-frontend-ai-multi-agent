/**
 * Streaming-pipeline tests (2026-12-26 PRD: real-time AI streaming).
 *
 * Drives the REAL client pipeline exactly as the live bridge delivers it:
 *   Worker event → translateWorkerEventForClient → sandbox vocabulary →
 *   mapSandboxStreamEvent → AgentEventProcessor → execution chat store.
 *
 *   A. Incremental text — many small deltas append into ONE continuous
 *      text part (never one batch replacement).
 *   B. Thinking lifecycle — ONE indicator per round that streams its
 *      text; a new round opens a new phase; round_retry rewinds the
 *      failed attempt's partials with no duplicates.
 *   C. Parallel tools — cards appear on tool.started BEFORE any result,
 *      update independently, dedupe by call id.
 *   D. Mixed events — interleaved thinking / text / tool events keep
 *      chronological order.
 *   E. Translation — the new Worker streaming events map to the
 *      vocabulary the processor speaks (tool_call_delta, round_retry,
 *      round.started).
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import { createExecutionChatStore } from "@/stores/chat-store";
import { AgentEventProcessor } from "@/lib/agent/event-processor";
import { sandboxEventFeeder, type SandboxStreamEvent } from "@/lib/agent/sandbox-stream-events";
import { translateWorkerEventForClient, type WorkerLaneEvent } from "@/lib/execution/worker-event-vocabulary";

// ── E. Translation layer ──────────────────────────────────────────────────

function translate(ev: Partial<WorkerLaneEvent>) {
  return translateWorkerEventForClient({ seq: 1, timestamp: Date.now(), ...ev } as WorkerLaneEvent);
}

describe("translation: Worker streaming events → sandbox vocabulary", () => {
  it("tool_call_delta → tool.delta → processor tool_call_delta (pending ids for unnamed slots)", () => {
    const out = translate({
      type: "tool_call_delta",
      data: { round: 2, index: 0, id: "call_abc", name: "search", arguments: '{"q' },
    });
    expect(out.type).toBe("tool.delta");
    expect(out.data.call_id).toBe("call_abc");
    expect(out.data.arguments).toBe('{"q');

    const pending = translate({ type: "tool_call_delta", data: { round: 2, index: 3, arguments: "x" } });
    expect(pending.data.call_id).toBe("pending-3");
  });

  it("round_retry → provider.request_retry → processor round_retry", () => {
    const sandbox = translate({ type: "round_retry", data: { round: 3, reason: "stream aborted" } });
    expect(sandbox.type).toBe("provider.request_retry");
    expect(sandbox.data.round).toBe(3);
  });

  it("round.started passes through (processor model_request_start + assembler round boundary)", () => {
    const sandbox = translate({ type: "round.started", data: { round: 4 } });
    expect(sandbox.type).toBe("round.started");
    expect(sandbox.data.round).toBe(4);
  });

  it("streaming thinking/text deltas still map to reasoning.delta / response.delta", () => {
    expect(translate({ type: "thinking_delta", data: { round: 1, delta: "Hmm" } }).type).toBe("reasoning.delta");
    expect(translate({ type: "text_delta", data: { round: 1, text: "Hi" } }).type).toBe("response.delta");
  });
});

// ── A–D. The real processor + store, fed exactly like the live bridge ────

describe("streaming pipeline through the real event processor (PRD Tests A–D)", () => {
  let store: ReturnType<typeof createExecutionChatStore>;
  let proc: AgentEventProcessor;

  beforeEach(() => {
    vi.useFakeTimers();
    store = createExecutionChatStore();
    proc = new AgentEventProcessor({
      store,
      getConversationId: () => "conv_stream_prd",
    });
  });
  afterEach(() => {
    proc.dispose();
    vi.useRealTimers();
  });

  /** Feed sandbox-vocabulary events through the REAL feeder (the exact
   * wiring openExecEventStream uses), then flush the render buffers. */
  async function feed(events: Array<{ type: string; data?: Record<string, unknown> }>) {
    const feeder = sandboxEventFeeder(proc, "gen_prd");
    for (const ev of events) {
      feeder({ type: ev.type, data: ev.data ?? {}, ts: Date.now() } as SandboxStreamEvent);
    }
    await vi.runAllTimersAsync();
  }

  const streamingMsg = () => {
    const msgs = store.getState().messages;
    return msgs[msgs.length - 1]!;
  };

  it("Test A: 100 incremental text events append into ONE continuous part — no batch replacement", async () => {
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [
      { type: "round.started", data: { round: 1 } },
    ];
    for (let i = 0; i < 100; i++) {
      events.push({ type: "response.delta", data: { text: `chunk${i} ` } });
    }
    await feed(events);

    const msg = streamingMsg();
    const textParts = (msg.parts ?? []).filter((p) => p.type === "text");
    expect(textParts.length).toBe(1);
    expect(textParts[0]!.content).toBe(Array.from({ length: 100 }, (_, i) => `chunk${i} `).join(""));
  });

  it("Test B: one thinking indicator per round, streaming text; round_retry rewinds the failed attempt", async () => {
    await feed([
      { type: "round.started", data: { round: 1 } },
      { type: "reasoning.delta", data: { text: "Let me think " } },
      { type: "reasoning.delta", data: { text: "step one." } },
      { type: "round.started", data: { round: 2 } },
      { type: "reasoning.delta", data: { text: "Second phase " } },
      { type: "reasoning.delta", data: { text: "continues." } },
    ]);
    let thinking = streamingMsg().parts!.filter((p) => p.type === "thinking" || p.type === "reasoning");
    expect(thinking.length).toBe(2);
    expect(thinking[0]!.content).toBe("Let me think step one.");
    expect(thinking[1]!.content).toBe("Second phase continues.");

    // The retry rewinds round 2's partials, then the re-stream replaces
    // them — still exactly two phases, no duplicate content.
    await feed([
      { type: "reasoning.delta", data: { text: "partial attempt " } },
      { type: "provider.request_retry", data: { round: 2 } },
      { type: "reasoning.delta", data: { text: "clean re-stream." } },
    ]);
    thinking = streamingMsg().parts!.filter((p) => p.type === "thinking" || p.type === "reasoning");
    expect(thinking.length).toBe(2);
    expect(thinking[1]!.content).toBe("clean re-stream.");
  });

  it("Test C: five parallel tools appear independently on tool.started, before any result", async () => {
    await feed([
      { type: "round.started", data: { round: 1 } },
      { type: "tool.started", data: { call_id: "t1", name: "search", args: { query: "a" } } },
      { type: "tool.started", data: { call_id: "t2", name: "run_terminal", args: {} } },
      { type: "tool.started", data: { call_id: "t3", name: "read_file", args: {} } },
      { type: "tool.started", data: { call_id: "t4", name: "web_fetch", args: {} } },
      { type: "tool.started", data: { call_id: "t5", name: "write_file", args: {} } },
    ]);
    const msg = streamingMsg();
    const tools = (msg.parts ?? []).filter((p) => p.type === "tool");
    expect(tools.length).toBe(5);
    expect(tools.map((p) => p.toolCall!.id).sort()).toEqual(["t1", "t2", "t3", "t4", "t5"]);

    // Results land independently; a repeated tool.started for the SAME id
    // must not create a sixth card (timeline normalizer dedup). Real
    // pipeline order: the full tool_call precedes its execution result.
    await feed([
      { type: "tool.started", data: { call_id: "t3", name: "read_file", args: { path: "x" } } },
      { type: "tool.result", data: { call_id: "t3", result: "file content" } },
      { type: "tool.result", data: { call_id: "t1", result: "results" } },
    ]);
    const msg2 = streamingMsg();
    expect((msg2.parts ?? []).filter((p) => p.type === "tool").length).toBe(5);
    const t3 = msg2.parts!.find((p) => p.toolCall?.id === "t3")!.toolCall!;
    expect(t3.status).toBe("completed");
    expect(t3.result).toBe("file content");
    const t2 = msg2.parts!.find((p) => p.toolCall?.id === "t2")!.toolCall!;
    expect(t2.status).not.toBe("completed"); // independent — still awaiting
  });

  it("Test D: mixed events keep chronological order (thinking → tool → text)", async () => {
    await feed([
      { type: "round.started", data: { round: 1 } },
      { type: "reasoning.delta", data: { text: "Thinking..." } },
      { type: "tool.started", data: { call_id: "m1", name: "search", args: {} } },
      { type: "response.delta", data: { text: "Starting " } },
      { type: "tool.result", data: { call_id: "m1", result: "found" } },
      { type: "reasoning.delta", data: { text: " more" } },
      { type: "response.delta", data: { text: "answer." } },
    ]);
    const msg = streamingMsg();
    const types = (msg.parts ?? []).map((p) => p.type);
    const thinkIdx = types.findIndex((t) => t === "thinking" || t === "reasoning");
    const toolIdx = types.indexOf("tool");
    const textIdx = types.indexOf("text");
    expect(thinkIdx).toBeGreaterThanOrEqual(0);
    expect(toolIdx).toBeGreaterThan(thinkIdx); // the tool stays BELOW the text it precedes
    expect(textIdx).toBeGreaterThan(toolIdx);
    expect(msg.parts![toolIdx]!.toolCall!.status).toBe("completed");
  });
});
