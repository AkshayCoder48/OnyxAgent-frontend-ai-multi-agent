// @vitest-environment jsdom
/**
 * THE V2 REPLAY WIRE (persistent sandbox execution PRD §§4–7): the sandbox
 * runner's event log replayed through sandboxEventFeeder into an
 * AgentEventProcessor that has CLAIMED the checkpointed bubble — the exact
 * sequence use-chat's live send path and reattach-on-return path now share.
 *
 * Proves:
 *   · the full-history replay rebuilds ONE message (no second bubble) in
 *     original order — reasoning, tool call + result, streamed text;
 *   · the same content renders on the LIVE path (model_request_start +
 *     events, no adoption) and the REATTACH path (adoption + full replay)
 *     — the frontend never visually distinguishes the two (PRD §12);
 *   · a RECONNECT (re-adoption + the server re-replaying the full log —
 *     exactly what a refresh mid-run does) never duplicates content: the
 *     adoption's empty-slate reset + the fresh replay rebuild identical
 *     parts, and the terminal settle leaves a single toolbar-ready
 *     message.
 */
import { describe, expect, it } from "vitest";
import { AgentEventProcessor } from "@/lib/agent/event-processor";
import { sandboxEventFeeder, type SandboxStreamEvent } from "@/lib/agent/sandbox-stream-events";
import { createExecutionChatStore } from "@/stores/chat-store";

const GEN = "run_v2_replay";

function ev(type: string, data?: Record<string, unknown>, i = 1): SandboxStreamEvent {
  return { i, type, ts: 1_794_750_000_000 + i, run_id: GEN, data: data ?? null };
}

/** The canonical run shape: reasoning → tool → reasoning → answer. */
function fullRunEvents(): SandboxStreamEvent[] {
  return [
    ev("run.started", { model: "kilo-auto/free" }, 1),
    ev("reasoning.delta", { text: "I should search the web for " }, 2),
    ev("reasoning.delta", { text: "current E2B pricing." }, 3),
    ev("tool.started", { call_id: "call_1", name: "web_search", args: { query: "e2b pricing" } }, 4),
    ev("tool.result", { call_id: "call_1", result: "Pricing page: …" }, 5),
    ev("reasoning.delta", { text: "Now I can answer." }, 6),
    ev("response.delta", { text: "E2B pricing is " }, 7),
    ev("response.delta", { text: "usage-based per sandbox." }, 8),
  ];
}

function makeProcessor() {
  const store = createExecutionChatStore();
  const processor = new AgentEventProcessor({
    store,
    getConversationId: () => "conv_v2",
  });
  return { store, processor };
}

/** Feed a raw sandbox event sequence through the shared mapper. */
function replay(processor: AgentEventProcessor, events: SandboxStreamEvent[]) {
  const feed = sandboxEventFeeder(processor, GEN);
  for (const e of events) feed(e);
  processor.flush();
}

describe("V2 replay → processor (live path shape)", () => {
  it("streams ONE message in order: reasoning → tool → text — never a second bubble", () => {
    const { store, processor } = makeProcessor();
    // The live send path's opening event (use-chat emits it at dispatch).
    processor.handle({
      type: "model_request_start",
      data: { round: 1, generation_id: GEN, model: "kilo-auto/free" },
    });
    replay(processor, fullRunEvents());

    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    const msg = messages[0]!;
    expect(msg.isStreaming).toBe(true);

    const kinds = msg.parts?.map((p) => p.type);
    // Reasoning first, then the tool call (with its result), then text —
    // exactly the original execution order.
    expect(kinds).toEqual(["thinking", "tool", "text"]);
    const thinking = msg.parts?.[0] as { content?: string };
    expect(thinking.content).toContain("search the web");
    expect(thinking.content).toContain("current E2B pricing.");
    const tool = msg.parts?.[1] as {
      toolCall?: { name?: string; status?: string; result?: unknown };
    };
    expect(tool.toolCall?.name).toBe("web_search");
    expect(tool.toolCall?.status).toBe("completed");
    expect(String(tool.toolCall?.result)).toContain("Pricing page");
    const text = msg.parts?.[2] as { content?: string };
    expect(text.content).toBe("E2B pricing is usage-based per sandbox.");
  });
});

describe("V2 replay → processor (reconnect/refresh shape)", () => {
  it("claims the CHECKPOINTED bubble and rebuilds the full timeline INTO it — no second message", () => {
    const { store, processor } = makeProcessor();
    // The reattach path seeds the store with the conversation's rows,
    // including the checkpointed bubble (a stale partial from before the
    // refresh).
    store.getState().addMessage({
      id: "bubble_row",
      role: "assistant",
      content: "stale checkpointed partial",
      timestamp: new Date(),
      isStreaming: true,
      toolCalls: [],
      parts: [{ id: "p0", type: "text", content: "stale checkpointed partial" }],
    });
    processor.adoptStreamingMessage("bubble_row", GEN);
    replay(processor, fullRunEvents());

    const messages = store.getState().messages;
    expect(messages).toHaveLength(1); // the claimed row — never a new one
    expect(messages[0]!.id).toBe("bubble_row");
    const kinds = messages[0]!.parts?.map((p) => p.type);
    expect(kinds).toEqual(["thinking", "tool", "text"]);
  });

  it("a full re-replay after re-adoption (server replays the whole log again) never duplicates content", () => {
    const { store, processor } = makeProcessor();
    processor.adoptStreamingMessage("bubble_row", GEN);
    replay(processor, fullRunEvents());

    // RECONNECT: the viewer left + came back mid-run; the next adoption
    // re-claims the bubble (empty slate) and the server replays the FULL
    // log from event 1 again.
    processor.adoptStreamingMessage("bubble_row", GEN);
    replay(processor, fullRunEvents());

    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    const kinds = messages[0]!.parts?.map((p) => p.type);
    expect(kinds).toEqual(["thinking", "tool", "text"]);
    const text = messages[0]!.parts?.[2] as { content?: string };
    expect(text.content).toBe("E2B pricing is usage-based per sandbox.");
    // The reasoning blocks exist exactly once — not concatenated twice.
    const thinking = messages[0]!.parts?.[0] as { content?: string };
    expect(thinking.content?.match(/search the web/g)).toHaveLength(1);
  });

  it("a partial replay continues the SAME message (the claimed generation is reused)", () => {
    const { store, processor } = makeProcessor();
    processor.adoptStreamingMessage("bubble_row", GEN);
    replay(processor, fullRunEvents().slice(0, 5)); // through the tool result

    // Live tail: the remaining events append into the SAME message.
    replay(processor, fullRunEvents().slice(5));

    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    const kinds = messages[0]!.parts?.map((p) => p.type);
    expect(kinds).toEqual(["thinking", "tool", "text"]);
    expect((messages[0]!.parts?.[2] as { content?: string }).content).toBe(
      "E2B pricing is usage-based per sandbox.",
    );
  });

  it("the terminal settle flips the message out of streaming — the action toolbar's gate", () => {
    const { store, processor } = makeProcessor();
    processor.adoptStreamingMessage("bubble_row", GEN);
    replay(processor, fullRunEvents());
    store.getState().finishExecution();

    const msg = store.getState().messages[0]!;
    expect(msg.isStreaming).toBe(false);
    expect(store.getState().isStreaming).toBe(false);
  });
});
