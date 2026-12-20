/**
 * Consecutive-tool-group walk (MASTER PRD Part 3, §6 Examples A–D) —
 * the pure segmentation that decides how many ToolTimeline components a
 * turn renders and where each group starts and ends.
 */
import { describe, it, expect } from "vitest";
import { buildFlowSegments, isLiveToolStatus } from "./tool-run-utils";
import type { FlowItem } from "@/components/chat/activity-bar";
import type { ToolCall } from "@/types";

const tool = (id: string, name = "web_search"): FlowItem & { kind: "tool" } => ({
  kind: "tool",
  partId: id,
  toolCall: { id: `tc-${id}`, name, args: {}, status: "completed" } as ToolCall,
});
const text = (id: string): FlowItem & { kind: "text" } => ({
  kind: "text",
  partId: id,
  text: `text-${id}`,
});
const think = (id: string): FlowItem & { kind: "thinking" } => ({
  kind: "thinking",
  partId: id,
  text: `think-${id}`,
  variant: "thinking",
  open: false,
});

describe("buildFlowSegments — consecutive tool-call grouping (§6)", () => {
  it("Example A: three consecutive tool calls → ONE group", () => {
    const segs = buildFlowSegments([tool("a"), tool("b"), tool("c")]);
    expect(segs).toEqual([
      {
        kind: "tool-group",
        groupKey: "a",
        items: [tool("a"), tool("b"), tool("c")],
      },
    ]);
  });

  it("Example B: tool, tool → text → tool, tool → TWO groups split at the text", () => {
    const segs = buildFlowSegments([tool("a"), tool("b"), text("m"), tool("c"), tool("d")]);
    expect(segs.length).toBe(3);
    expect(segs[0]).toMatchObject({ kind: "tool-group", groupKey: "a" });
    expect(segs[1]).toEqual({ kind: "item", item: text("m") });
    expect(segs[2]).toMatchObject({ kind: "tool-group", groupKey: "c" });
    expect(segs[2]!.items.length).toBe(2);
  });

  it("Example C: tool → thinking → tool → TWO groups split at the thinking", () => {
    const segs = buildFlowSegments([tool("a"), think("t"), tool("b")]);
    expect(segs.length).toBe(3);
    expect(segs[0]).toMatchObject({ kind: "tool-group", groupKey: "a" });
    expect(segs[1]).toEqual({ kind: "item", item: think("t") });
    expect(segs[2]).toMatchObject({ kind: "tool-group", groupKey: "b" });
  });

  it("reasoning splits groups exactly like thinking", () => {
    const reasoning: FlowItem = {
      kind: "thinking",
      partId: "r",
      text: "because",
      variant: "reasoning",
      open: false,
    };
    const segs = buildFlowSegments([tool("a"), reasoning, tool("b")]);
    expect(segs.length).toBe(3);
    expect(segs[1]).toEqual({ kind: "item", item: reasoning });
  });

  it("Example D: a result update never creates a new item — the caller merges it into the existing part before this walk", () => {
    // The parts store re-identifies in place: the SAME partId with a
    // settled toolCall is ONE item, never two — only the toolCall payload
    // (status/result) changes.
    const running = tool("a", "run_terminal");
    const settledA = {
      ...running,
      toolCall: { ...running.toolCall, status: "completed", result: "ok" },
    };
    const before = buildFlowSegments([settledA, tool("b")]);
    const after = buildFlowSegments([settledA, tool("b")]);
    expect(after).toEqual(before);
    expect(after[0]!.items.length).toBe(2);
  });

  it("mixed sequences keep strict chronology (§19: Thinking → Tool → Text)", () => {
    const segs = buildFlowSegments([think("t1"), tool("a"), tool("b"), text("x")]);
    expect(segs.map((s) => s.kind)).toEqual(["item", "tool-group", "item"]);
    expect(segs[1]!.items.length).toBe(2);
  });

  it("tool → text → tool → text: two groups, each text between them (§19)", () => {
    const segs = buildFlowSegments([tool("a"), text("x"), tool("b"), text("y")]);
    expect(segs.map((s) => s.kind)).toEqual(["tool-group", "item", "tool-group", "item"]);
    expect(segs[0]!.items[0]!.partId).toBe("a");
    expect(segs[2]!.items[0]!.partId).toBe("b");
  });

  it("unlimited consecutive calls stay ONE group — no artificial cap (§7)", () => {
    const many = Array.from({ length: 50 }, (_, i) => tool(`t${i}`));
    const segs = buildFlowSegments(many);
    expect(segs.length).toBe(1);
    expect(segs[0]!.items.length).toBe(50);
  });

  it("empty and tool-less inputs pass through unchanged", () => {
    expect(buildFlowSegments([])).toEqual([]);
    expect(buildFlowSegments([text("a"), think("b"), text("c")])).toEqual([
      { kind: "item", item: text("a") },
      { kind: "item", item: think("b") },
      { kind: "item", item: text("c") },
    ]);
  });
});

describe("isLiveToolStatus", () => {
  it("pending/running/awaiting_approval are live; settled states are not", () => {
    expect(isLiveToolStatus("pending")).toBe(true);
    expect(isLiveToolStatus("running")).toBe(true);
    expect(isLiveToolStatus("awaiting_approval")).toBe(true);
    expect(isLiveToolStatus("completed")).toBe(false);
    expect(isLiveToolStatus("error")).toBe(false);
    expect(isLiveToolStatus("cancelled")).toBe(false);
    expect(isLiveToolStatus("timed_out")).toBe(false);
  });
});
