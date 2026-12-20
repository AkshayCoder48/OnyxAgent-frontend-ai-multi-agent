// @vitest-environment jsdom
/**
 * HYDRATION-MODE REATTACH — the no-recap contract (V2 continuation fix).
 *
 * Returning to a conversation mid-run must RECONSTRUCT the original
 * message state from the replayed historical events without presenting
 * them as newly generated activity:
 *   · the adopted bubble KEEPS its checkpointed state (no empty-slate wipe);
 *   · replayed events accumulate while the message stays isStreaming:false
 *     (the typewriter pass-through — no word-fade timelapse over history,
 *     no working pill);
 *   · the LIVE EDGE (shortly after the first replayed event) flips the
 *     message to real streaming — new events animate normally;
 *   · a terminal event during hydration settles in place — the live-edge
 *     timer never flips a finished run back to a working state;
 *   · Stop during hydration settles and never flips.
 */
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executionHub } from "./execution-hub";
import type { ChatMessage } from "@/types";

const msg = (id: string, content: string, parts: unknown[]): ChatMessage =>
  ({
    id,
    role: id === "u1" ? "user" : "assistant",
    content,
    parts,
    isStreaming: id !== "u1",
    toolCalls: [],
    timestamp: new Date(),
  }) as unknown as ChatMessage;

function makeExecution() {
  return executionHub.createExecution({
    conversationId: "conv_hydrate",
    mode: "background",
    trigger: "resume",
  });
}

let execIds: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  execIds.forEach((id) => executionHub.finishExecution(id, "completed"));
  execIds = [];
  vi.useRealTimers();
});

describe("hydration-mode reattach (the no-recap contract)", () => {
  it("KEEPS the checkpointed bubble state and settles it — no empty-slate wipe, no streaming presentation", () => {
    const execution = makeExecution();
    execIds.push(execution.id);
    act(() => {
      execution.store.getState().replaceAllMessages([
        msg("u1", "build it", []),
        msg("bubble", "partial answer", [{ id: "p0", type: "text", content: "partial answer" }]),
      ]);
    });

    execution.processor.adoptStreamingMessage("bubble", "gen_1", { hydrate: true });

    const m = () =>
      execution.store.getState().messages.find((x) => x.id === "bubble")!;
    // MODERNIZED (a8ae50b, the instant-working-state fix): the hydration
    // adopt KEEPS isStreaming:true immediately (the UI shows "Working"
    // right away — never a "Finished" flash while reconnecting) while
    // isHydrating:true disables the word-fade typewriter recap over the
    // checkpointed history.
    expect(m().isStreaming).toBe(true);
    expect(m().isHydrating).toBe(true);
    // The checkpointed partial is the display base — never wiped.
    expect(m().content).toBe("partial answer");
    expect(m().parts).toHaveLength(1);
  });

  it("replayed events reconstruct history with the recap disabled, then the LIVE EDGE flips to REAL streaming", () => {
    const execution = makeExecution();
    execIds.push(execution.id);
    act(() => {
      execution.store.getState().replaceAllMessages([msg("u1", "go", [])]);
    });
    execution.processor.adoptStreamingMessage("bubble", "gen_1", { hydrate: true });
    const m = () =>
      execution.store.getState().messages.find((x) => x.id === "bubble");

    // The replay burst: a round of reasoning + text, delivered back-to-back
    // exactly as the SSE bridge forwards the historical backlog.
    execution.processor.handle({
      type: "model_request_start",
      data: { generation_id: "gen_1", model: "m" },
    });
    execution.processor.handle({ type: "text_delta", data: { index: 0, content: "the replayed " } });
    execution.processor.handle({ type: "text_delta", data: { index: 0, content: "history" } });
    execution.processor.flush();

    // History reconstructed — never presented as NEW activity (the recap
    // is gated by isHydrating; the message itself is already in the
    // instant working state, a8ae50b).
    expect(m()?.content).toContain("the replayed history");
    expect(m()?.isStreaming).toBe(true);
    expect(m()?.isHydrating).toBe(true);

    // The live edge: the burst has landed; the recap gate clears and the
    // message continues in REAL streaming so subsequent events animate
    // normally.
    act(() => {
      vi.advanceTimersByTime(1800);
    });
    expect(m()?.isHydrating).toBe(false);
    expect(m()?.isStreaming).toBe(true);
  });

  it("a TERMINAL event during hydration settles in place — the live-edge timer never flips a finished run", () => {
    const execution = makeExecution();
    execIds.push(execution.id);
    act(() => {
      execution.store.getState().replaceAllMessages([msg("u1", "go", [])]);
    });
    execution.processor.adoptStreamingMessage("bubble", "gen_1", { hydrate: true });
    const m = () =>
      execution.store.getState().messages.find((x) => x.id === "bubble");

    execution.processor.handle({
      type: "model_request_start",
      data: { generation_id: "gen_1", model: "m" },
    });
    // The run was ALREADY finished when the user returned: the replay's
    // last event is terminal.
    execution.processor.handle({ type: "complete" });

    expect(m()?.isStreaming).toBe(false);
    expect(m()?.isHydrating).toBe(false);
    // The armed live-edge timer must never resurrect a working state.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(m()?.isStreaming).toBe(false);
  });

  it("Stop during hydration settles the message and never flips it", () => {
    const execution = makeExecution();
    execIds.push(execution.id);
    act(() => {
      execution.store.getState().replaceAllMessages([msg("u1", "go", [])]);
    });
    execution.processor.adoptStreamingMessage("bubble", "gen_1", { hydrate: true });
    execution.processor.handle({
      type: "model_request_start",
      data: { generation_id: "gen_1", model: "m" },
    });

    execution.processor.markStoppedByUser();

    const m = () =>
      execution.store.getState().messages.find((x) => x.id === "bubble");
    expect(m()?.isStreaming).toBe(false);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(m()?.isStreaming).toBe(false);
  });
});
