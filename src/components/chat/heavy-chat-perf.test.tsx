// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import React from "react";
import { MessageItem } from "./message-item";
import { estimateMessageHeight } from "./message-virtualizer";
import type { ChatMessage } from "@/types";

vi.mock("@/hooks/use-data", () => ({
  useProviders: () => ({ providers: [] }),
}));

vi.mock("@/lib/services", () => ({
  ratingService: {
    rate: vi.fn(async () => ({})),
    remove: vi.fn(async () => undefined),
    getMessageRatings: vi.fn(async () => ({
      likes: 0,
      dislikes: 0,
      user_rating: null,
    })),
  },
}));

afterEach(() => cleanup());

function makeHeavyMessage(toolCount: number): ChatMessage {
  const parts: Record<string, unknown>[] = [];
  for (let i = 0; i < toolCount; i++) {
    parts.push({
      id: `p-tool-${i}`,
      type: "tool",
      toolCall: {
        id: `tc-${i}`,
        name: "run_terminal",
        args: { command: `echo step_${i}` },
        status: "completed",
        result: { stdout: `output_${i}`.repeat(50), exit_code: 0 },
        startedAt: 1000 + i * 100,
        endedAt: 1050 + i * 100,
      },
    });
  }
  parts.push({
    id: "p-final",
    type: "text",
    content: "Final concise answer after heavy tool execution.",
    roundStartedAt: 50000,
    roundEndedAt: 51000,
  });

  return {
    id: "heavy-msg-1",
    role: "assistant",
    content: "Final concise answer after heavy tool execution.",
    isStreaming: false,
    createdAt: new Date().toISOString(),
    conversationId: "conv-heavy",
    parts,
  } as unknown as ChatMessage;
}

describe("Heavy tool-call chat mobile performance contracts", () => {
  it("collapsed 120-tool ActivityBar mounts zero hidden tool cards and paginates when expanded", () => {
    const heavy = makeHeavyMessage(120);
    const { container, getByText } = render(
      React.createElement(MessageItem, { message: heavy }),
    );

    const summary = container.querySelector('[aria-label^="Activity —"]')!;
    expect(summary).toBeTruthy();
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).toContain("Used 120 tools");

    const collapsedNodes = container.querySelectorAll("*").length;
    expect(collapsedNodes).toBeLessThan(80);
    expect(container.textContent).not.toContain("step_0");

    fireEvent.click(summary);
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(getByText(/Show 40 more \(80 remaining\)/)).toBeTruthy();

    fireEvent.click(getByText(/Show 40 more \(80 remaining\)/));
    expect(getByText(/Show 40 more \(40 remaining\)/)).toBeTruthy();
  });

  it("estimateMessageHeight treats 120 folded tools as one ActivityBar instead of 3200px", () => {
    const heavy = makeHeavyMessage(120);
    const h = estimateMessageHeight(heavy);
    expect(h).toBeGreaterThanOrEqual(96);
    expect(h).toBeLessThan(400);
  });
});
