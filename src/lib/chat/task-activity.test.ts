// PRD Part J — Activity Presentation Tests (§21, §23) + Completion Tests.
//
// Covers the normalized activity model (task-activity.ts) both Simple and
// Technical adapters read: chronological records, unique-execution counts
// (replays never inflate), honest status tallies, durations, and the
// summary vocabulary ("Working · N actions" / "Worked Xm Ys · N actions" /
// "· N failed" / "Stopped after …").
import { describe, it, expect } from "vitest";
import {
  deriveTaskActivity,
  taskActivitySummary,
  taskActivityBreakdown,
  lifecycleEventForToolCall,
} from "./task-activity";
import type { ChatMessage, MessagePart, ToolCall } from "@/types";

const toolCall = (over: Partial<ToolCall>): ToolCall => ({
  id: over.id ?? "tc-1",
  name: over.name ?? "web_search",
  args: over.args ?? {},
  status: over.status ?? "completed",
  result: over.result,
  startedAt: over.startedAt,
  endedAt: over.endedAt,
});

const toolPart = (
  partId: string,
  over: Partial<ToolCall>,
): MessagePart =>
  ({ id: partId, type: "tool", toolCall: toolCall({ id: `tc-${partId}`, ...over }) }) as MessagePart;

const msg = (parts: MessagePart[], over: Partial<ChatMessage> = {}): ChatMessage =>
  ({
    id: "m1",
    role: "assistant",
    content: "",
    isStreaming: false,
    createdAt: new Date().toISOString(),
    conversationId: "c1",
    parts,
    ...over,
  }) as unknown as ChatMessage;

function manyToolParts(n: number): MessagePart[] {
  const names = ["run_python", "web_search", "read_file"];
  const out: MessagePart[] = [];
  for (let i = 0; i < n; i++) {
    out.push(
      toolPart(`p${i}`, {
        id: `tc-${i}`,
        name: names[i % names.length]!,
        status: i % 5 === 4 ? "error" : "completed",
        startedAt: 1000 + i,
        endedAt: 1100 + i,
      }),
    );
  }
  return out;
}

describe("deriveTaskActivity — PRD §21 activity presentation", () => {
  it("10 executions → one set of 10 chronological records (one control consumes them)", () => {
    const a = deriveTaskActivity(msg(manyToolParts(10)));
    expect(a.total).toBe(10);
    expect(a.records.length).toBe(10);
  });

  it("30 executions → still one normalized history of 30", () => {
    const a = deriveTaskActivity(msg(manyToolParts(30)));
    expect(a.total).toBe(30);
  });

  it("preserves the EXACT execution order — no tool-type grouping, no reordering (§4)", () => {
    // The PRD's own example order: File Read → Code Exec → Web Search →
    // File Read → Code Exec → Browser → Web Search.
    const a = deriveTaskActivity(
      msg([
        toolPart("p0", { name: "read_file", status: "completed" }),
        toolPart("p1", { name: "run_python", status: "completed" }),
        toolPart("p2", { name: "web_search", status: "completed" }),
        toolPart("p3", { name: "read_file", status: "completed" }),
        toolPart("p4", { name: "run_python", status: "completed" }),
        toolPart("p5", { name: "use_browser", status: "completed" }),
        toolPart("p6", { name: "web_search", status: "completed" }),
      ]),
    );
    expect(a.records.map((r) => r.toolCall.name)).toEqual([
      "read_file",
      "run_python",
      "web_search",
      "read_file",
      "run_python",
      "use_browser",
      "web_search",
    ]);
  });

  it("replayed / duplicate tool parts NEVER inflate the counts (§23)", () => {
    const a = deriveTaskActivity(
      msg([
        toolPart("p0", { id: "tc-A", name: "web_search", status: "completed" }),
        toolPart("p1", { id: "tc-B", name: "read_file", status: "completed" }),
        // Replay of tc-A (a re-connected stream re-delivering events):
        toolPart("p0-replay", { id: "tc-A", name: "web_search", status: "completed" }),
        toolPart("p1-replay", { id: "tc-B", name: "read_file", status: "completed" }),
      ]),
    );
    expect(a.total).toBe(2);
    expect(a.completed).toBe(2);
  });

  it("counts every execution state honestly (§9)", () => {
    const a = deriveTaskActivity(
      msg([
        toolPart("p0", { status: "completed" }),
        toolPart("p1", { status: "completed" }),
        toolPart("p2", { status: "error" }),
        toolPart("p3", { status: "error" }),
        toolPart("p4", { status: "running" }),
        toolPart("p5", { status: "pending" }),
        toolPart("p6", { status: "cancelled" }),
        toolPart("p7", { status: "timed_out" }),
        toolPart("p8", { status: "awaiting_approval" }),
      ]),
    );
    expect(a.total).toBe(9);
    expect(a.completed).toBe(2);
    expect(a.failed).toBe(2);
    expect(a.running).toBe(2); // running + awaiting_approval
    expect(a.queued).toBe(1);
    expect(a.cancelled).toBe(1);
    expect(a.timedOut).toBe(1);
    expect(a.awaitingApproval).toBe(true);
  });

  it("never counts undispatched model intentions (pending- placeholders — PRD §7)", () => {
    const a = deriveTaskActivity(
      msg([
        toolPart("real-1", { id: "tc-real", name: "web_search", status: "completed" }),
        // Pre-emit placeholders streaming their arguments (intentions, not
        // dispatches) — adopted only when the real tool_call id lands.
        { id: "ph1", type: "tool", toolCall: { id: "pending-0", name: "run_python", args: {}, status: "pending" } },
        { id: "ph2", type: "tool", toolCall: { id: "pending-1", name: "read_file", args: {}, status: "pending" } },
      ]),
    );
    expect(a.total).toBe(1);
    expect(a.completed).toBe(1);
    expect(a.queued).toBe(0);
  });

  it("is live while the message streams or a call is in flight", () => {
    const streaming = deriveTaskActivity(
      msg([toolPart("p0", { status: "completed" })], { isStreaming: true }),
    );
    expect(streaming.live).toBe(true);

    const runningCall = deriveTaskActivity(
      msg([toolPart("p0", { status: "running" })], { isStreaming: false }),
    );
    expect(runningCall.live).toBe(true);

    const settled = deriveTaskActivity(
      msg([toolPart("p0", { status: "completed" })], { isStreaming: false }),
    );
    expect(settled.live).toBe(false);
  });

  it("falls back to legacy toolCalls when no parts exist (pre-parts messages)", () => {
    const legacy = msg([], {
      toolCalls: [toolCall({ id: "t1", status: "completed" }), toolCall({ id: "t2", status: "error" })],
    });
    const a = deriveTaskActivity(legacy);
    expect(a.total).toBe(2);
    expect(a.completed).toBe(1);
    expect(a.failed).toBe(1);
  });

  it("derives the duration from the execution stamps (first start → last end)", () => {
    const T = 1_700_000_000_000; // epoch-ms scale
    const a = deriveTaskActivity(
      msg([
        { id: "t", type: "thinking", content: "…", roundStartedAt: T, reasoningEndedAt: T + 500 },
        toolPart("p0", { status: "completed", startedAt: T + 600, endedAt: T + 1000 }),
        toolPart("p1", { status: "completed", startedAt: T + 1100, endedAt: T + 3000 }),
      ]),
    );
    expect(a.durationMs).toBe(3000); // T (first round stamp) → T+3000
  });

  it("prefers the generation stamp when present (agreement with the footer chip)", () => {
    const a = deriveTaskActivity(
      msg([toolPart("p0", { status: "completed", startedAt: 100, endedAt: 200 })], {
        generation: { startedAt: 0, completedAt: 5000, durationMs: 5000 },
      }),
    );
    expect(a.durationMs).toBe(5000);
  });
});

describe("taskActivitySummary — PRD §3/§7/§9/§23 vocabulary", () => {
  const completed = (n: number, extra: MessagePart[] = []) => [
    ...manyToolParts(n).map((p, i) =>
      toolPart(`s${i}`, {
        id: (p as { toolCall: ToolCall }).toolCall.id,
        name: (p as { toolCall: ToolCall }).toolCall.name,
        status: "completed",
        startedAt: 1000 + i,
        endedAt: 2000 + i,
      }),
    ),
    ...extra,
  ];

  it("live: 'Working · 8 actions'", () => {
    const a = deriveTaskActivity(
      msg(manyToolParts(8), { isStreaming: true }),
    );
    expect(taskActivitySummary(a, msg(manyToolParts(8), { isStreaming: true }))).toBe(
      "Working · 8 actions",
    );
  });

  it("settled: 'Worked 5m 5s · 14 actions'", () => {
    const parts = completed(14);
    const m = msg(parts, {
      generation: { startedAt: 0, completedAt: 305_000, durationMs: 305_000 },
    });
    const a = deriveTaskActivity(m);
    expect(taskActivitySummary(a, m)).toBe("Worked 5m 5s · 14 actions");
  });

  it("failed: 'Worked 5m 5s · 14 actions · 2 failed' (§7 — never mislabel)", () => {
    const parts = [
      ...completed(14).slice(0, 12),
      toolPart("sf", { status: "error" }),
      toolPart("sf2", { status: "error" }),
    ];
    const m = msg(parts, {
      generation: { startedAt: 0, completedAt: 305_000, durationMs: 305_000 },
    });
    const a = deriveTaskActivity(m);
    expect(taskActivitySummary(a, m)).toBe("Worked 5m 5s · 14 actions · 2 failed");
  });

  it("stopped: 'Stopped after 2m 10s · 6 actions'", () => {
    const parts = completed(6);
    const m = msg(parts, {
      generation: { startedAt: 0, completedAt: 130_000, durationMs: 130_000, stopped: true },
    });
    const a = deriveTaskActivity(m);
    expect(taskActivitySummary(a, m)).toBe("Stopped after 2m 10s · 6 actions");
  });

  it("breakdown: '14 actions · 11 completed · 2 failed · 1 running' (§9 example)", () => {
    const parts = [
      ...completed(11),
      toolPart("e1", { status: "error" }),
      toolPart("e2", { status: "error" }),
      toolPart("r1", { status: "running" }),
    ];
    const a = deriveTaskActivity(msg(parts));
    expect(taskActivityBreakdown(a)).toBe("14 actions · 11 completed · 2 failed · 1 running");
  });
});

describe("lifecycleEventForToolCall — PRD §19 vocabulary", () => {
  it("maps every storage status onto the normalized lifecycle", () => {
    expect(lifecycleEventForToolCall(toolCall({ status: "pending" }))).toBe("tool.queued");
    expect(lifecycleEventForToolCall(toolCall({ status: "running" }))).toBe("tool.started");
    expect(lifecycleEventForToolCall(toolCall({ status: "awaiting_approval" }))).toBe("tool.started");
    expect(lifecycleEventForToolCall(toolCall({ status: "completed" }))).toBe("tool.completed");
    expect(lifecycleEventForToolCall(toolCall({ status: "error" }))).toBe("tool.failed");
    expect(lifecycleEventForToolCall(toolCall({ status: "cancelled" }))).toBe("tool.cancelled");
    expect(lifecycleEventForToolCall(toolCall({ status: "timed_out" }))).toBe("tool.timed_out");
  });
});
