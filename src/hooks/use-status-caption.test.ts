// @vitest-environment jsdom
/**
 * statusCaptionFor — SIMPLE STATUS WORDS ONLY (user directive: "simple
 * words like synonyms of continuing… not write current thinking texts and
 * round numbers"). The collapsed bar's label narrates the PHASE:
 *   · a running tool → the arg-aware tool caption (those stay);
 *   · an open reasoning stream → "Working…" (user directive 2026-12-20:
 *     the thinking bar's own "Thinking…" label narrates the reasoning —
 *     the status pill must never repeat it beside the bar — no "double
 *     thinking bar"). The model's own reasoning text NEVER leaks into the
 *     status line, and NO round numbers are ever shown;
 *   · the answer tail → "Writing…";
 *   · between rounds → "Continuing…"; a fresh turn → "Working…".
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

const toolPart = (name: string, args: Record<string, unknown>, status = "running", round = 1): MessagePart =>
  ({
    id: "p_tool1",
    type: "tool",
    round,
    toolCall: { id: "tc1", name, args, status, startedAt: Date.now() },
  }) as unknown as MessagePart;

describe("statusCaptionFor — simple status words, no leaked reasoning", () => {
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

  it("an open reasoning stream says Working… — the thinking bar owns 'Thinking…'; reasoning text NEVER leaks", () => {
    const secret = "the decisive final thought about the user's private data";
    const caption = statusCaptionFor(streaming([think("Reasoning sentence with " + secret)]));
    // 2026-12-20: "Working…" — never a second "Thinking…" stacked beside
    // the open thinking bar (the user's "double thinking bar" bug).
    expect(caption).toBe("Working…");
    // The streamed reasoning words must NOT leak into the status line.
    expect(caption).not.toContain(secret);
  });

  it("NO round numbers ever appear in a caption", () => {
    for (const parts of [
      [think("", 3)],
      [think("x", 7)],
      [think("x", 2), toolPart("run_terminal", {}, "completed", 2)],
      [],
    ] as MessagePart[][]) {
      const caption = statusCaptionFor(streaming([...parts]));
      expect(caption ?? "").not.toMatch(/round|\d/);
    }
  });

  it("the answer tail → Writing", () => {
    const caption = statusCaptionFor(
      streaming([think("planned it"), { id: "p_tx", type: "text", content: "Here is the answer so far" } as unknown as MessagePart]),
    );
    expect(caption).toBe("Writing…");
  });

  it("between rounds → Continuing; a fresh turn → Working — simple synonyms, nothing else", () => {
    expect(statusCaptionFor(streaming([]))).toBe("Working…");
    expect(statusCaptionFor(streaming([toolPart("run_terminal", {}, "completed")]))).toBe("Continuing…");
    expect(statusCaptionFor(streaming([think("x", 2), toolPart("run_terminal", {}, "completed", 2)]))).toBe("Continuing…");
  });
});
