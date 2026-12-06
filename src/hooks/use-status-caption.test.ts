// @vitest-environment jsdom
/**
 * statusCaptionFor v2 — the working bar never shows a bare "Thinking"
 * again. The collapsed bar's label is derived from REAL state:
 *   · a running tool → the arg-aware tool caption;
 *   · an open reasoning stream → the model's OWN live reasoning sentence
 *     (its actual streamed words — AI-generated activity text, no API
 *     round-trip, never a canned rotation);
 *   · the answer tail → "Writing";
 *   · between rounds / before the first part → phase-aware openers
 *     ("Understanding your request…" / "Continuing — round N…").
 */
import { describe, expect, it } from "vitest";
import { statusCaptionFor } from "./use-status-caption";
import type { ChatMessage, MessagePart } from "@/types";

function streaming(parts: MessagePart[]): ChatMessage {
  return {
    id: "m1",
    role: "assistant",
    content: "",
    timestamp: new Date(),
    isStreaming: true,
    parts,
  } as unknown as ChatMessage;
}

const think = (content: string, round = 1): MessagePart =>
  ({
    id: `p_t${round}`,
    type: "thinking",
    content,
    round,
    roundStartedAt: Date.now(),
  }) as unknown as MessagePart;

const toolPart = (name: string, args: Record<string, unknown>, status = "running"): MessagePart =>
  ({
    id: "p_tool1",
    type: "tool",
    toolCall: { id: "tc1", name, args, status, startedAt: Date.now() },
  }) as unknown as MessagePart;

describe("statusCaptionFor v2 — no more generic 'Thinking'", () => {
  it("settled / user messages → null (no live circle)", () => {
    expect(statusCaptionFor({ ...streaming([]), isStreaming: false })).toBeNull();
    expect(statusCaptionFor({ ...streaming([]), role: "user" })).toBeNull();
  });

  it("a running tool narrates the tool, arg-aware", () => {
    const caption = statusCaptionFor(
      streaming([think("first"), toolPart("web_search", { query: "rust async patterns" })]),
    );
    expect(caption).toContain("rust async patterns");
    expect(statusCaptionFor(streaming([toolPart("run_terminal", {})]))).toBe("Running code");
  });

  it("an open reasoning stream shows the model's OWN live sentence — the last words it streamed", () => {
    const content =
      "The user wants a chart of quarterly revenue. I should fetch the data first, then compute the totals per quarter, then pick a bar chart because time is categorical";
    const caption = statusCaptionFor(streaming([think(content)]));
    expect(caption).toBeTruthy();
    expect(caption).not.toBe("Thinking");
    // The CURRENT tail of the model's actual reasoning (not its beginning).
    expect(caption).toContain("bar chart because time is categorical");
  });

  it("a long reasoning stream is clamped to a readable tail", () => {
    const caption = statusCaptionFor(streaming([think("x".repeat(3000) + " the decisive final thought here")]));
    expect(caption!.length).toBeLessThanOrEqual(160);
    expect(caption).toContain("the decisive final thought here");
  });

  it("reasoning just opened (nothing streamed yet) → the phase-aware opener", () => {
    expect(statusCaptionFor(streaming([think("")]))).toBe("Understanding your request…");
    expect(statusCaptionFor(streaming([think("", 3)]))).toBe("Continuing — round 3…");
  });

  it("the answer tail → Writing", () => {
    const caption = statusCaptionFor(
      streaming([think("planned it"), { id: "p_tx", type: "text", content: "Here is the answer so far" } as unknown as MessagePart]),
    );
    expect(caption).toBe("Writing");
  });

  it("between rounds → phase-aware openers, never bare 'Thinking'", () => {
    expect(statusCaptionFor(streaming([]))).toBe("Understanding your request…");
    // A settled round-2 tool part, no live stream yet → the next round's opener.
    const caption = statusCaptionFor(
      streaming([think("round two", 2), toolPart("run_terminal", {}, "completed")]),
    );
    expect(caption).toBe("Continuing — round 3…");
  });
});
