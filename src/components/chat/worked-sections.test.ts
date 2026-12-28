// @vitest-environment jsdom
/**
 * WORKED SECTIONS — the SHARED event-processing layer both tool UIs
 * consume (PRD "Activity & Modern Tool UI", 2026-12-28 §4). These tests pin
 * the one classification + grouping contract:
 *
 *   · Test A — consecutive thinking/tool events → ONE worked segment.
 *   · Test B — normal assistant text between tools → the text ENDS the
 *     current segment and becomes its own chronological entry.
 *   · Test C — multiple interruptions → a segment per run; a later tool
 *     execution NEVER continues an interrupted segment.
 *   · Test D — consecutive normal messages stay messages; NO empty worked
 *     segments are created around them.
 *   · Dedup: replayed tool calls (same id) never duplicate a step.
 *   · Idempotency: re-processing the same history yields identical
 *     segments (reconnect/refresh safety).
 *   · Structural classification only — working-state placeholders
 *     (`pending-` ghosts) are never mistaken for tool calls.
 */
import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/types";
import type { FlowItem } from "./activity-bar";
import { buildMessageSegments, segmentSpanMs } from "./worked-sections";

const NOW = 1_798_000_000_000;

function tc(
  id: string,
  name: string,
  over: Partial<ToolCall> = {},
): ToolCall {
  return {
    id,
    name,
    args: {},
    status: "completed",
    startedAt: NOW,
    endedAt: NOW + 100,
    ...over,
  };
}

const tool = (call: ToolCall): FlowItem => ({
  kind: "tool",
  partId: `p-${call.id}`,
  toolCall: call,
});
const text = (id: string, t: string): FlowItem => ({
  kind: "text",
  partId: id,
  text: t,
});
const think = (id: string, open = false): FlowItem => ({
  kind: "thinking",
  partId: id,
  text: "Considering the options",
  variant: "thinking",
  open,
  startedAt: NOW,
  endedAt: NOW + 500,
});

describe("buildMessageSegments — Test A (consecutive tools)", () => {
  it("five tools without text form ONE segment carrying all five", () => {
    const segs = buildMessageSegments([
      tool(tc("t1", "run_terminal")),
      tool(tc("t2", "web_search")),
      tool(tc("t3", "read_file")),
      tool(tc("t4", "run_python")),
      tool(tc("t5", "edit_file")),
    ]);
    expect(segs).toHaveLength(1);
    expect(segs[0]!.kind).toBe("worked");
    if (segs[0]!.kind !== "worked") return;
    expect(segs[0]!.items).toHaveLength(5);
  });

  it("thinking runs belong to the SAME segment as adjacent tools", () => {
    const segs = buildMessageSegments([
      think("th1"),
      tool(tc("t1", "run_terminal")),
      think("th2"),
    ]);
    expect(segs).toHaveLength(1);
    if (segs[0]!.kind !== "worked") return;
    expect(segs[0]!.items.map((i) => i.kind)).toEqual([
      "thinking",
      "tool",
      "thinking",
    ]);
  });
});

describe("buildMessageSegments — Test B (text between tools)", () => {
  it("tools, text, tools → [worked, text, worked]", () => {
    const segs = buildMessageSegments([
      tool(tc("t1", "run_terminal")),
      tool(tc("t2", "web_search")),
      text("txt1", "Here is the intermediate result."),
      tool(tc("t3", "create_file")),
      tool(tc("t4", "run_terminal")),
    ]);
    expect(segs.map((s) => s.kind)).toEqual(["worked", "text", "worked"]);
    if (segs[0]!.kind === "worked" && segs[2]!.kind === "worked") {
      expect(segs[0]!.items).toHaveLength(2);
      expect(segs[2]!.items).toHaveLength(2);
    }
    if (segs[1]!.kind === "text") {
      expect(segs[1]!.text).toBe("Here is the intermediate result.");
      expect(segs[1]!.partId).toBe("txt1");
    }
  });
});

describe("buildMessageSegments — Test C (multiple interruptions)", () => {
  it("tools/text/tools/text/tools → three segments in order", () => {
    const segs = buildMessageSegments([
      tool(tc("t1", "run_terminal")),
      text("a", "First explanation."),
      tool(tc("t2", "read_file")),
      text("b", "Second explanation."),
      tool(tc("t3", "run_terminal")),
    ]);
    expect(segs.map((s) => s.kind)).toEqual([
      "worked",
      "text",
      "worked",
      "text",
      "worked",
    ]);
    for (const s of segs) {
      if (s.kind === "worked") expect(s.items.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("a later tool execution NEVER continues an interrupted segment", () => {
    const segs = buildMessageSegments([
      tool(tc("t1", "run_terminal")),
      text("a", "Interruption."),
      tool(tc("t2", "read_file")),
    ]);
    expect(segs).toHaveLength(3);
    if (segs[0]!.kind === "worked" && segs[2]!.kind === "worked") {
      expect(segs[0]!.items.map((i) => (i as { toolCall: ToolCall }).toolCall.id)).toEqual(["t1"]);
      expect(segs[2]!.items.map((i) => (i as { toolCall: ToolCall }).toolCall.id)).toEqual(["t2"]);
      expect(segs[0]!.id).not.toBe(segs[2]!.id);
    }
  });

  it("never emits empty segments (leading/trailing text)", () => {
    const segs = buildMessageSegments([
      text("t0", "Opening words."),
      tool(tc("t1", "run_terminal")),
      text("t2", "Closing words."),
    ]);
    expect(segs.map((s) => s.kind)).toEqual(["text", "worked", "text"]);
  });
});

describe("buildMessageSegments — Test D (consecutive texts)", () => {
  it("multiple normal messages without tools stay messages — no empty worked segments", () => {
    const segs = buildMessageSegments([
      text("a", "One."),
      text("b", "Two."),
      tool(tc("t1", "run_terminal")),
      text("c", "Three."),
      text("d", "Four."),
    ]);
    expect(segs.map((s) => s.kind)).toEqual([
      "text",
      "text",
      "worked",
      "text",
      "text",
    ]);
    expect(segs.every((s) => s.kind !== "worked" || s.items.length > 0)).toBe(
      true,
    );
  });

  it("a text-only flow has no worked segments at all", () => {
    const segs = buildMessageSegments([text("a", "One."), text("b", "Two.")]);
    expect(segs.map((s) => s.kind)).toEqual(["text", "text"]);
  });
});

describe("buildMessageSegments — structural classification", () => {
  it("deduplicates replayed tool calls by id (no double steps)", () => {
    const call = tc("t1", "run_terminal");
    const segs = buildMessageSegments([tool(call), tool({ ...call })]);
    expect(segs).toHaveLength(1);
    if (segs[0]!.kind !== "worked") return;
    expect(segs[0]!.items).toHaveLength(1);
  });

  it("working-state placeholders (pending- ghosts) are never tool steps", () => {
    const ghost: ToolCall = {
      id: "call_x",
      name: "pending-whatever",
      args: {},
      status: "pending",
    };
    const segs = buildMessageSegments([
      tool(tc("t1", "run_terminal")),
      tool(ghost),
    ]);
    expect(segs).toHaveLength(1);
    if (segs[0]!.kind !== "worked") return;
    expect(segs[0]!.items).toHaveLength(1);
  });

  it("idempotent: the same history re-processed yields identical segments", () => {
    const items = [
      think("th1"),
      tool(tc("t1", "run_terminal")),
      text("a", "Mid."),
      tool(tc("t2", "read_file")),
      tool(tc("t3", "run_python")),
    ];
    const first = buildMessageSegments(items);
    const second = buildMessageSegments(items);
    expect(second).toEqual(first);
  });

  it("replayed duplicates AFTER an interruption never re-open the old segment", () => {
    const call = tc("t1", "run_terminal");
    const segs = buildMessageSegments([
      tool(call),
      text("a", "Interrupt."),
      tool({ ...call }),
    ]);
    // The replay is a duplicate of t1 — it must NOT create a second
    // worked segment NOR attach to the first (which is closed).
    expect(segs.map((s) => s.kind)).toEqual(["worked", "text"]);
  });
});

describe("segment metrics (real stamps only)", () => {
  it("computes each segment's own span from its real stamps", () => {
    const segs = buildMessageSegments([
      tool(tc("t1", "run_terminal", { startedAt: NOW, endedAt: NOW + 1_000 })),
      tool(tc("t2", "read_file", { startedAt: NOW + 2_000, endedAt: NOW + 5_000 })),
    ]);
    const seg = segs[0]!;
    if (seg.kind !== "worked") return;
    expect(seg.startedAt).toBe(NOW);
    expect(seg.endedAt).toBe(NOW + 5_000);
    expect(segmentSpanMs(seg)).toBe(5_000);
  });

  it("flags a segment running only from REAL live steps (never time)", () => {
    const settled = buildMessageSegments([
      tool(tc("t1", "run_terminal", { status: "completed" })),
    ])[0]!;
    const live = buildMessageSegments([
      tool(tc("t2", "run_terminal", { status: "running", endedAt: undefined })),
    ])[0]!;
    const openThink = buildMessageSegments([
      think("th", true),
    ])[0]!;
    if (settled.kind !== "worked" || live.kind !== "worked" || openThink.kind !== "worked") {
      throw new Error("expected worked segments");
    }
    expect(settled.isRunning).toBe(false);
    expect(live.isRunning).toBe(true);
    expect(openThink.isRunning).toBe(true);
  });
});
