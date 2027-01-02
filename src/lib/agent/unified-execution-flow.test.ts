import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentEventProcessor } from "./event-processor";
import {
  mapSandboxStreamEvent,
  sandboxEventFeeder,
  type SandboxStreamEvent,
} from "./sandbox-stream-events";
import {
  resolveGranularToUmbrella,
  type ToolLookupTarget,
} from "./tool-call-normalize";
import {
  invalidToolArgsResult,
  validateToolArgs,
} from "./tool-validation";
import {
  classifyProviderError,
  classifyRunnerFailure,
} from "./execution-diagnostics";
import { createExecutionChatStore, type ExecutionChatStore } from "@/stores/chat-store";
import type { ExecutionPhaseState, WSEvent } from "@/types";

/**
 * UNIFIED EXECUTION FLOW & ZERO-UNEXPECTED-STOP (PRD acceptance tests).
 *
 * Covers the remediation's core invariants against the REAL processor +
 * execution store:
 *   §2  event_id dedup — a replayed event applies exactly once
 *   §2  settled-generation guard — a late event never re-opens a settled
 *       turn (no second "Worked" bar / message fragment)
 *   §3  no empty reasoning cards — whitespace-only reasoning never creates
 *       a visible part; settle-time pruning removes insignificant cards
 *   §4  execution-state machine mirror — granular states forwarded, no
 *       message mutation
 *   §5  granular→umbrella tool resolution (the "web_search does not
 *       exist" fix) + argument schema validation before execution
 *   §6  sibling-run isolation — events from another execution in the same
 *       sandbox are dropped by the feeder
 *   §11 termination classifications for every stop reason
 */

const GEN = "gen_unified_1";

function setup(): {
  processor: AgentEventProcessor;
  store: ExecutionChatStore;
  states: Array<{ state: ExecutionPhaseState; detail?: string }>;
} {
  const store = createExecutionChatStore();
  const states: Array<{ state: ExecutionPhaseState; detail?: string }> = [];
  const processor = new AgentEventProcessor({
    store,
    getConversationId: () => "conv-test",
    onExecutionState: (state, detail) => states.push({ state, detail }),
  });
  return { processor, store, states };
}

function emit(
  p: AgentEventProcessor,
  type: WSEvent["type"],
  data?: Record<string, unknown>,
): void {
  p.handle({ type, data } as WSEvent);
}

function assistantCount(store: ExecutionChatStore): number {
  return store.getState().messages.filter((m) => m.role === "assistant").length;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// §2 — EVENT-LEVEL DEDUP (event_id idempotency)
// ---------------------------------------------------------------------------
describe("event envelope dedup (PRD §2/§6)", () => {
  it("applies a duplicate event_id exactly once (text never duplicates)", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN });
    const payload = { index: 0, content: "Hello world", generation_id: GEN, event_id: "ev_1", seq: 1 };
    emit(processor, "text_delta", payload);
    emit(processor, "text_delta", payload); // replayed delivery
    processor.flush();

    const msgs = store.getState().messages;
    const last = msgs[msgs.length - 1];
    expect(last?.content).toBe("Hello world"); // NOT doubled
  });

  it("events without an event_id still pass through (legacy lanes)", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN });
    emit(processor, "text_delta", { index: 0, content: "a" });
    emit(processor, "text_delta", { index: 0, content: "b" });
    processor.flush();
    const msgs = store.getState().messages;
    expect(msgs[msgs.length - 1]?.content).toBe("ab");
  });
});

// ---------------------------------------------------------------------------
// §2 — SETTLED-GENERATION GUARD (the fragmented-timeline regression)
// ---------------------------------------------------------------------------
describe("settled-generation guard (PRD §2 — no post-complete fragments)", () => {
  it("a late model_request_start from the SETTLED generation never creates a second message", () => {
    const { processor, store } = setup();
    // Turn 1 runs and completes.
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "final answer", generation_id: GEN, event_id: "e2", seq: 2 });
    processor.flush();
    emit(processor, "final_result", { output: "final answer", generation_id: GEN, event_id: "e3", seq: 3 });
    emit(processor, "complete", { generation_id: GEN, event_id: "e4", seq: 4 });
    const settled = assistantCount(store);
    expect(settled).toBe(1);

    // Stale events from the SAME generation arrive late (SSE replay overlap).
    emit(processor, "model_request_start", { round: 2, generation_id: GEN, event_id: "e5", seq: 5 });
    emit(processor, "text_delta", { index: 0, content: " stray text ", generation_id: GEN, event_id: "e6", seq: 6 });
    processor.flush();

    // Exactly ONE assistant message — no fragment, no second "Worked" bar.
    expect(assistantCount(store)).toBe(1);
    const msgs = store.getState().messages;
    const last = msgs[msgs.length - 1];
    expect(last?.content).toBe("final answer"); // no stray text appended
    expect(last?.isStreaming).toBe(false);
  });

  it("a NEW generation after settle still streams normally (stop → regenerate)", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "one", generation_id: GEN, event_id: "e2", seq: 2 });
    processor.flush();
    emit(processor, "complete", { generation_id: GEN, event_id: "e3", seq: 3 });
    expect(assistantCount(store)).toBe(1);

    const GEN2 = "gen_unified_2";
    emit(processor, "model_request_start", { round: 1, generation_id: GEN2, event_id: "f1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "two", generation_id: GEN2, event_id: "f2", seq: 2 });
    processor.flush();
    expect(assistantCount(store)).toBe(2);
  });

  it("markStoppedByUser also settles the generation (late events dropped)", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "partial", generation_id: GEN, event_id: "e2", seq: 2 });
    processor.flush();
    processor.markStoppedByUser();

    // A tool result from the stopped turn must not spawn a fragment.
    emit(processor, "model_request_start", { round: 2, generation_id: GEN, event_id: "e3", seq: 3 });
    emit(processor, "tool_call", {
      tool_name: "web",
      args: { action: "web_search", query: "x" },
      tool_call_id: "tc_1",
      generation_id: GEN,
      event_id: "e4",
      seq: 4,
    });
    expect(assistantCount(store)).toBe(1);
  });

  it("adoptStreamingMessage clears the settled set — a reattach replay re-applies", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "replayed", generation_id: GEN, event_id: "e2", seq: 2 });
    processor.flush();
    emit(processor, "complete", { generation_id: GEN, event_id: "e3", seq: 3 });

    // Reattach: same generation replays from event 1 into the same row.
    const rowId = store.getState().messages[store.getState().messages.length - 1]!.id;
    processor.adoptStreamingMessage(rowId, GEN, { hydrate: true });
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "r1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "after reattach", generation_id: GEN, event_id: "r2", seq: 2 });
    processor.flush();
    expect(assistantCount(store)).toBe(1);
    const msgs = store.getState().messages;
    expect(msgs[msgs.length - 1]?.content).toContain("after reattach");
  });
});

// ---------------------------------------------------------------------------
// §3 — NO EMPTY REASONING CARDS
// ---------------------------------------------------------------------------
describe("reasoning lifecycle (PRD §3)", () => {
  it("a whitespace-only opening thinking delta never creates a visible card", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "thinking_delta", { index: 0, content: "  \n\n ", generation_id: GEN, event_id: "e2", seq: 2 });
    processor.flush();
    const msgs = store.getState().messages;
    const last = msgs[msgs.length - 1];
    // Flat aggregate may carry it, but NO thinking PART was created.
    expect(last?.parts?.some((p) => p.type === "thinking")).toBe(false);
  });

  it("real reasoning content still creates exactly one card and merges within the round", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "thinking_delta", { index: 0, content: "Analyzing ", generation_id: GEN, event_id: "e2", seq: 2 });
    emit(processor, "thinking_delta", { index: 0, content: "the request", generation_id: GEN, event_id: "e3", seq: 3 });
    processor.flush();
    const msgs = store.getState().messages;
    const last = msgs[msgs.length - 1];
    const thinking = last?.parts?.filter((p) => p.type === "thinking") ?? [];
    expect(thinking).toHaveLength(1);
    expect(thinking[0]?.content).toBe("Analyzing the request");
  });

  it("endReasoning prunes a settled round's empty thinking part", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    // Empty-open guard skipped the card, so create one via real content…
    emit(processor, "thinking_delta", { index: 0, content: "real", generation_id: GEN, event_id: "e2", seq: 2 });
    processor.flush();
    const msgs = store.getState().messages;
    const id = msgs[msgs.length - 1]!.id;
    // …then simulate an insignificant card directly in the store (the case
    // the settle-time pruning covers: a card that ended up whitespace-only).
    store.getState().updateMessage(id, (m) => ({
      ...m,
      parts: [
        ...(m.parts ?? []),
        { id: "p-empty", type: "thinking", content: "   ", round: 1, roundStartedAt: 1 },
      ],
    }));
    store.getState().endReasoning(id, 1, 123);
    const after = store.getState().messages.find((m) => m.id === id);
    expect(after?.parts?.some((p) => p.id === "p-empty")).toBe(false);
    expect(after?.parts?.some((p) => p.type === "thinking" && p.content === "real")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// §4 — EXECUTION-STATE MACHINE MIRROR
// ---------------------------------------------------------------------------
describe("execution_state mirror (PRD §4)", () => {
  it("forwards granular phase states and never mutates messages", () => {
    const { processor, store, states } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "x", generation_id: GEN, event_id: "e2", seq: 2 });
    processor.flush();
    const before = store.getState().messages.length;

    emit(processor, "execution_state", { state: "WAITING_FOR_TOOL", detail: "2 tool call(s) requested", generation_id: GEN, event_id: "e3", seq: 3 });
    emit(processor, "execution_state", { state: "TOOL_RUNNING", generation_id: GEN, event_id: "e4", seq: 4 });
    emit(processor, "execution_state", { state: "RUNNING", detail: "round 2", generation_id: GEN, event_id: "e5", seq: 5 });

    expect(states.map((s) => s.state)).toEqual(["WAITING_FOR_TOOL", "TOOL_RUNNING", "RUNNING"]);
    expect(states[0]?.detail).toBe("2 tool call(s) requested");
    // Pure mirror — no message rows were added or mutated by state events.
    expect(store.getState().messages.length).toBe(before);
    expect(processor.lastExecutionState).toBe("RUNNING");
  });

  it("an execution_state after complete is dropped silently (settled guard)", () => {
    const { processor, states } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "complete", { generation_id: GEN, event_id: "e2", seq: 2 });
    emit(processor, "execution_state", { state: "COMPLETED", generation_id: GEN, event_id: "e3", seq: 3 });
    expect(states).toHaveLength(0); // dropped — the hub already settled
  });
});

// ---------------------------------------------------------------------------
// §5 — GRANULAR-NAME → UMBRELLA RESOLUTION (the web_search fix)
// ---------------------------------------------------------------------------
describe("resolveGranularToUmbrella (PRD §5 — INVALID_TOOL remediation)", () => {
  const UMBRELLA_WEB: ToolLookupTarget = {
    name: "web",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["web_search", "web_fetch", "image_search", "video_search"],
        },
      },
      required: ["action"],
      additionalProperties: true,
    },
  };
  const PLAIN_TOOL: ToolLookupTarget = {
    name: "run_terminal",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  };

  it("routes a bare granular name to its umbrella with the action merged", () => {
    const fix = resolveGranularToUmbrella("web_search", [UMBRELLA_WEB, PLAIN_TOOL]);
    expect(fix).not.toBeNull();
    expect(fix!.name).toBe("web");
    expect(fix!.args).toEqual({ action: "web_search" });
    expect(fix!.actionParam).toBe("action");
  });

  it("routes every granular action of the web umbrella", () => {
    for (const granular of ["web_fetch", "image_search", "video_search"]) {
      expect(resolveGranularToUmbrella(granular, [UMBRELLA_WEB])?.name).toBe("web");
    }
  });

  it("never fuzzy-matches an invented name (falls through to the rich corrective)", () => {
    expect(resolveGranularToUmbrella("search_web", [UMBRELLA_WEB, PLAIN_TOOL])).toBeNull();
    expect(resolveGranularToUmbrella("web_searchx", [UMBRELLA_WEB, PLAIN_TOOL])).toBeNull();
    expect(resolveGranularToUmbrella("", [UMBRELLA_WEB])).toBeNull();
  });

  it("an already-registered name is not rewritten", () => {
    expect(resolveGranularToUmbrella("web", [UMBRELLA_WEB])).toBeNull();
    expect(resolveGranularToUmbrella("run_terminal", [UMBRELLA_WEB, PLAIN_TOOL])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// §5 — ARGUMENT SCHEMA VALIDATION
// ---------------------------------------------------------------------------
describe("validateToolArgs (PRD §5 — validate before executing)", () => {
  const schema = {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "number" },
      action: { type: "string", enum: ["web_search", "web_fetch"] },
    },
    required: ["action", "query"],
    additionalProperties: true,
  };

  it("valid arguments pass", () => {
    expect(validateToolArgs(schema, { action: "web_search", query: "dogs", limit: 5 })).toEqual({ ok: true });
  });

  it("missing required fields are reported and block execution", () => {
    const res = validateToolArgs(schema, { action: "web_search" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.some((i) => i.param === "query" && i.received === "missing")).toBe(true);
    }
  });

  it("type mismatches and enum violations are caught", () => {
    const res = validateToolArgs(schema, { action: "web_search", query: 123, limit: "x" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.some((i) => i.param === "query" && i.received === "number")).toBe(true);
      expect(res.issues.some((i) => i.param === "limit" && i.received === "string")).toBe(true);
    }
    const enumRes = validateToolArgs(schema, { action: "nope", query: "x" });
    expect(enumRes.ok).toBe(false);
    if (!enumRes.ok) {
      expect(enumRes.issues.some((i) => i.param === "action" && i.expected.includes("web_fetch"))).toBe(true);
    }
  });

  it("internal keys are ignored and schema-less tools never block", () => {
    expect(validateToolArgs(schema, { action: "web_search", query: "x", _streaming: "{" })).toEqual({ ok: true });
    expect(validateToolArgs(undefined, { anything: true })).toEqual({ ok: true });
    expect(validateToolArgs({ type: "object" }, null)).toEqual({ ok: true });
  });

  it("the structured result payload tells the model exactly how to fix the call", () => {
    const res = validateToolArgs(schema, { action: "web_search" });
    if (res.ok) throw new Error("expected failure");
    const payload = invalidToolArgsResult("web", res.issues);
    const err = (payload as { error: { code: string; message: string; issues: unknown[]; fix: string } }).error;
    expect(err.code).toBe("INVALID_TOOL_ARGUMENTS");
    expect(err.issues.length).toBeGreaterThan(0);
    expect(err.fix).toContain("query");
  });
});

// ---------------------------------------------------------------------------
// §6 — SIBLING-RUN ISOLATION (shared sandbox event log)
// ---------------------------------------------------------------------------
describe("sandboxEventFeeder sibling-run isolation (PRD §6)", () => {
  function ev(
    type: string,
    data: Record<string, unknown> | null,
    i: number,
    runId: string,
    execId?: string,
  ): SandboxStreamEvent {
    return { i, type, ts: 1794750000000 + i, run_id: runId, ...(execId ? { exec_id: execId } : {}), data };
  }

  it("drops events from a DIFFERENT run (scheduler / sibling execution)", () => {
    const handled: string[] = [];
    const processor = {
      handle: (e: { type: string }) => {
        handled.push(e.type);
      },
    } as never;
    const feed = sandboxEventFeeder(processor, "run_mine");

    feed(ev("run.started", { model: "m" }, 1, "run_mine"));
    feed(ev("response.delta", { text: "mine" }, 2, "run_mine"));
    // Sibling scheduler tick in the same sandbox — must be dropped.
    feed(ev("run.started", { model: "m" }, 3, "run_scheduler_1"));
    feed(ev("response.delta", { text: "not mine" }, 4, "run_scheduler_1"));
    feed(ev("tool.started", { call_id: "c", name: "t", args: {} }, 5, "run_other"));

    expect(handled).toEqual(["model_request_start", "text_delta"]);
  });

  it("drops events from a different exec_id even when the run_id matches loosely", () => {
    const handled: string[] = [];
    const processor = {
      handle: (e: { type: string }) => {
        handled.push(e.type);
      },
    } as never;
    const feed = sandboxEventFeeder(processor, "x_exec1", { acceptedRunIds: ["run_1"] });

    feed(ev("response.delta", { text: "ok" }, 1, "run_1", "x_exec1"));
    feed(ev("response.delta", { text: "no" }, 2, "run_1", "x_exec2"));

    expect(handled).toEqual(["text_delta"]);
  });

  it("legacy events with NO run/exec id still pass (older runners)", () => {
    const handled: string[] = [];
    const processor = {
      handle: (e: { type: string }) => {
        handled.push(e.type);
      },
    } as never;
    const feed = sandboxEventFeeder(processor, "run_mine");
    feed({ i: 1, type: "response.delta", ts: 1, data: { text: "legacy" } });
    expect(handled).toEqual(["text_delta"]);
  });

  it("the exec-scoped mapping still feeds our own events (regression)", () => {
    expect(mapSandboxStreamEvent("run_mine", ev("round.started", { round: 3 }, 9, "run_mine"))).toEqual({
      type: "model_request_start",
      data: { round: 3, generation_id: "run_mine", ts: 1794750000009 },
    });
  });
});

// ---------------------------------------------------------------------------
// §11 — TERMINATION CLASSIFICATIONS
// ---------------------------------------------------------------------------
describe("termination diagnostics (PRD §11)", () => {
  it("classifies provider failures into the PRD vocabulary", () => {
    expect(classifyProviderError("HTTP 429 too many requests")).toBe("PROVIDER_DISCONNECTED");
    expect(classifyProviderError("This model's maximum context length is 128000 tokens")).toBe(
      "MODEL_CONTEXT_ERROR",
    );
    expect(classifyProviderError("TypeError: network error when fetching")).toBe(
      "PROVIDER_DISCONNECTED",
    );
    expect(classifyProviderError("the stream aborted by the network/proxy")).toBe(
      "STREAM_INTERRUPTED",
    );
    expect(classifyProviderError("tool timed out after 300s")).toBe("TOOL_TIMEOUT");
    expect(classifyProviderError("something completely different")).toBe("UNKNOWN_TERMINATION");
  });

  it("classifies runner terminal statuses honestly", () => {
    expect(classifyRunnerFailure("cancelled")).toBe("USER_CANCELLED");
    expect(classifyRunnerFailure("failed", "zombie run detected by the heartbeat watchdog")).toBe(
      "WORKER_TERMINATED",
    );
    expect(classifyRunnerFailure("failed", "HTTP 429")).toBe("PROVIDER_DISCONNECTED");
    expect(classifyRunnerFailure("timeout")).toBe("TOOL_TIMEOUT");
  });

  it("recordTermination never throws (dynamic import is failure-proof)", async () => {
    const { recordTermination } = await import("./execution-diagnostics");
    expect(() =>
      recordTermination({
        executionId: "x_test",
        classification: "ORCHESTRATION_ERROR",
        detail: "test entry",
      }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// §2 — TOOL TIMELINE ORDERING (sequential reasoning → tool → reasoning)
// ---------------------------------------------------------------------------
describe("chronological tool placement (PRD §2)", () => {
  it("a tool call lands AFTER the text that preceded it and BEFORE later text", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "text_delta", { index: 0, content: "Let me search. ", generation_id: GEN, event_id: "e2", seq: 2 });
    emit(processor, "tool_call", {
      tool_name: "web",
      args: { action: "web_search", query: "bcrypt" },
      tool_call_id: "tc_1",
      generation_id: GEN,
      event_id: "e3",
      seq: 3,
    });
    emit(processor, "text_delta", { index: 0, content: "Found it.", generation_id: GEN, event_id: "e4", seq: 4 });
    processor.flush();

    const msgs = store.getState().messages;
    const last = msgs[msgs.length - 1];
    const order = (last?.parts ?? []).map((p) => p.type);
    expect(order.indexOf("text")).toBeLessThan(order.indexOf("tool"));
    expect(order.lastIndexOf("tool")).toBeLessThan(order.lastIndexOf("text"));
    // text → tool → text: three segments, never merged across the boundary.
    expect(order.filter((t) => t === "text")).toHaveLength(2);
  });

  it("parallel tool calls share one grouped run — two cards, one round, both results attach", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: GEN, event_id: "e1", seq: 1 });
    emit(processor, "tool_call", {
      tool_name: "web",
      args: { action: "web_search", query: "a" },
      tool_call_id: "tc_a",
      generation_id: GEN,
      event_id: "e2",
      seq: 2,
    });
    emit(processor, "tool_call", {
      tool_name: "web",
      args: { action: "web_search", query: "b" },
      tool_call_id: "tc_b",
      generation_id: GEN,
      event_id: "e3",
      seq: 3,
    });
    // Results arrive out of order — each attaches to ITS OWN card.
    emit(processor, "tool_result", { tool_call_id: "tc_b", content: "B", status: "completed", generation_id: GEN, event_id: "e4", seq: 4 });
    emit(processor, "tool_result", { tool_call_id: "tc_a", content: "A", status: "completed", generation_id: GEN, event_id: "e5", seq: 5 });

    const msgs = store.getState().messages;
    const last = msgs[msgs.length - 1];
    const toolParts = (last?.parts ?? []).filter((p) => p.type === "tool");
    expect(toolParts).toHaveLength(2);
    expect(toolParts.every((p) => p.toolCall?.status === "completed")).toBe(true);
    expect(toolParts.find((p) => p.toolCall?.id === "tc_a")?.toolCall?.result).toBe("A");
    expect(toolParts.find((p) => p.toolCall?.id === "tc_b")?.toolCall?.result).toBe("B");
    // Same round → one grouped parallel execution, both share the round.
    expect(new Set(toolParts.map((p) => p.round)).size).toBe(1);
  });
});
