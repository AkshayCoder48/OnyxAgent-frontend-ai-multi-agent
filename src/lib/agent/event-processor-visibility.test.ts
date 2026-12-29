// @vitest-environment jsdom
/**
 * EVENT PROCESSOR — BACKGROUND-TAB CATCH-UP (SVG/background PRD §8):
 * while the tab is hidden the browser throttles the delta flush timers
 * to ~1/minute, so deltas accumulate in the buffers and the UI sits
 * behind the stream. On the visibility RETURN the processor flushes
 * SYNCHRONOUSLY — everything that already arrived lands in the store
 * immediately (no fabricated content; a pure drain of real events).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentEventProcessor } from "./event-processor";
import { createExecutionChatStore, type ExecutionChatStore } from "@/stores/chat-store";
import type { WSEvent } from "@/types";

function setup(): { processor: AgentEventProcessor; store: ExecutionChatStore } {
  const store = createExecutionChatStore();
  const processor = new AgentEventProcessor({
    store,
    getConversationId: () => null,
  });
  return { processor, store };
}

function emit(p: AgentEventProcessor, type: WSEvent["type"], data?: unknown): void {
  p.handle({ type, data } as WSEvent);
}

/** Force a visibility state + fire the real visibilitychange event. */
function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("AgentEventProcessor — background-tab catch-up flush", () => {
  let originalVisibility: string | undefined;

  beforeEach(() => {
    originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
      ?.value as string | undefined;
  });

  afterEach(() => {
    if (originalVisibility !== undefined) {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: originalVisibility,
      });
    }
  });

  it("flushes buffered deltas synchronously when the tab becomes visible", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: "g1" });
    // Deltas land in the TIMER-GATED buffers (no flush timer has fired —
    // in a hidden tab they effectively never do).
    emit(processor, "text_delta", { index: 0, content: "Hello " });
    emit(processor, "text_delta", { index: 1, content: "from the " });
    emit(processor, "text_delta", { index: 2, content: "cloud run." });

    const contentBefore = () => {
      const msgs = store.getState().messages;
      const m = msgs[msgs.length - 1];
      return m && m.role === "assistant" ? (m.content ?? "") : "";
    };

    // The user returns to the tab → the buffered deltas flush NOW.
    setVisibility("visible");
    expect(contentBefore()).toContain("Hello from the cloud run.");
  });

  it("hidden transitions and empty buffers flush nothing (no-op, no throw)", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: "g1" });
    expect(() => setVisibility("visible")).not.toThrow();
    expect(() => setVisibility("hidden")).not.toThrow();
    const msgs = store.getState().messages;
    const m = msgs[msgs.length - 1];
    expect(m?.content ?? "").toBe("");
  });

  it("the listener is removed on dispose (no flush after teardown)", () => {
    const { processor, store } = setup();
    emit(processor, "model_request_start", { round: 1, generation_id: "g1" });
    processor.dispose();
    emit(processor, "text_delta", { index: 0, content: "post-teardown" });
    // The visibility return must NOT touch the disposed processor.
    expect(() => setVisibility("visible")).not.toThrow();
    const msgs = store.getState().messages;
    const m = msgs[msgs.length - 1];
    expect(m?.content ?? "").not.toContain("post-teardown");
  });
});
