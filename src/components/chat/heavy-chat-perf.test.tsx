// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/react";
import React from "react";
import { ToolRunTimeline } from "./tool-run-timeline";
import { estimateMessageHeight } from "./message-virtualizer";
import { buildItemOffsets, computeVirtualWindow } from "./list-virtualizer";
import type { ChatMessage, ToolCall } from "@/types";

afterEach(cleanup);

function makeHeavyMessage(toolCount: number): { message: ChatMessage; toolCalls: ToolCall[] } {
  const toolCalls: ToolCall[] = Array.from({ length: toolCount }, (_, i) => ({
    id: `tc-${i}`,
    name: "run_terminal",
    args: { command: `echo step ${i}` },
    result: JSON.stringify({ stdout: "x".repeat(400), exitCode: 0 }),
    status: "completed" as const,
    startedAt: 1_000_000 + i * 500,
    endedAt: 1_000_250 + i * 500,
  }));
  const message: ChatMessage = {
    id: "heavy-msg-1",
    conversationId: "conv-heavy",
    role: "assistant",
    content: "Final summary answer after completing all tool calls.",
    createdAt: new Date(1_000_000).toISOString(),
    generation: { durationMs: toolCount * 500 },
    parts: [
      ...toolCalls.map((tc, i) => ({
        id: `part-tool-${i}`,
        type: "tool" as const,
        toolCall: tc,
      })),
      {
        id: "part-text-final",
        type: "text" as const,
        content: "Final summary answer after completing all tool calls.",
      },
    ],
  };
  return { message, toolCalls };
}

describe("Heavy-chat performance & seamless zero-limit virtualization", () => {
  it("mounts zero hidden tool rows when the ToolTimeline group is collapsed (120 tools)", () => {
    const { toolCalls } = makeHeavyMessage(120);

    const { container, queryAllByTestId } = render(
      React.createElement(ToolRunTimeline, {
        groupKey: "part-tool-0",
        calls: toolCalls,
        turnLive: false,
        isLastGroup: true,
        turnId: "conv-heavy",
      }),
    );

    // Collapsed: the trace renders (cheap rows) but the DETAIL cards are
    // lazy — zero heavy tool cards mount until the user expands.
    expect(queryAllByTestId("tool-call").length).toBe(0);
    expect(container.querySelectorAll("[data-tool-run-execution]").length).toBe(0);
    // ONE group container, not one per tool.
    expect(container.querySelectorAll("[data-tool-run-timeline]").length).toBe(1);
    expect(container.querySelector("[data-tool-run-timeline]")!.getAttribute("data-tool-run-count")).toBe("120");
  });

  it("exposes ALL 120 items on expand without artificial Show-more limits", () => {
    const { toolCalls } = makeHeavyMessage(120);
    const { container } = render(
      React.createElement(ToolRunTimeline, {
        groupKey: "part-tool-0",
        calls: toolCalls,
        turnLive: false,
        isLastGroup: true,
        turnId: "conv-heavy",
      }),
    );

    // The trigger renders BOTH swap layers (active + resting labels are the
    // same "Ran …" text now) — click the trigger element itself.
    fireEvent.click(container.querySelector("[data-slot='collapsible-trigger']")!);

    // No pagination caps / "Show more" buttons ever.
    expect((container.textContent ?? "")).not.toMatch(/Show .* more/i);
    expect((container.textContent ?? "")).not.toMatch(/Show all/i);
    // In jsdom (viewportHeight === 0 fallback) all 120 executions are
    // reachable seamlessly through the virtualized detail list.
    const rows = container.querySelectorAll("[data-tool-run-execution]");
    expect(rows.length).toBe(120);
  });

  it("virtualizes 1,100 items to a tiny mounted slice on a real viewport and unmounts off-screen bars", () => {
    const heights = new Map<string, number>();
    // Simulate some expanded tall tool cards (350px) mixed with compact rows (42px)
    heights.set("k-500", 350);
    heights.set("k-501", 420);
    const offsets = buildItemOffsets(1100, (i) => `k-${i}`, heights, 42);

    // Real mobile viewport (700px tall) scrolled near middle
    const mid = computeVirtualWindow(offsets, 21_000, 700, 6, 42, 20);
    expect(mid.virtualized).toBe(true);
    expect(mid.end - mid.start + 1).toBeLessThan(35);
    // Exact geometry invariant: topPad + slice height + bottomPad === totalHeight
    const sliceHeight = offsets[mid.end + 1]! - offsets[mid.start]!;
    expect(Math.round(mid.topPad + sliceHeight + mid.bottomPad)).toBe(Math.round(mid.totalHeight));

    // Completely scrolled off-screen expanded ActivityBar mounts ZERO inner rows
    const offscreenBelow = computeVirtualWindow(offsets, -5000, 700, 6, 42, 20);
    expect(offscreenBelow.end).toBe(-1);
    expect(offscreenBelow.topPad).toBe(offscreenBelow.totalHeight);

    const offscreenAbove = computeVirtualWindow(offsets, offscreenBelow.totalHeight + 5000, 700, 6, 42, 20);
    expect(offscreenAbove.end).toBe(-1);
    expect(offscreenAbove.topPad).toBe(offscreenAbove.totalHeight);
  });

  it("estimates folded 120-tool message height near its real collapsed size", () => {
    const { message } = makeHeavyMessage(120);
    const h = estimateMessageHeight(message);
    expect(h).toBeGreaterThan(80);
    expect(h).toBeLessThan(400);
  });
});
