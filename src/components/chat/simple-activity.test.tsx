// @vitest-environment jsdom
// PRD Part J — §21 Activity Presentation Tests + §22 Intermediate Text Tests
// + §25 UI Compatibility Tests, for the SIMPLE TOOL UI.
//
//   • 10 executions → ONE activity control (§21)
//   • 30 executions → still ONE control (§21)
//   • chronological order preserved — NO tool-type grouping (§21/§4)
//   • no nested tool-group disclosure controls (§21)
//   • individual execution details stay accessible (§21)
//   • collapsed state stays compact (§21)
//   • intermediate assistant text is NEVER hidden inside the disclosure (§22)
//   • completion summary is honest and countable (§23)
//   • Technical UI keeps the detailed ActivityBar — no functionality removed (§25)
//   • switching modes is presentation-only (§18)
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { MessageItem } from "./message-item";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { useActivityBarStore } from "@/stores/activity-bar-store";
import type { ChatMessage, MessagePart, ToolCall } from "@/types";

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

const toolPart = (
  partId: string,
  over: Partial<ToolCall> & { name: string },
): MessagePart =>
  ({
    id: partId,
    type: "tool",
    toolCall: {
      id: over.id ?? `tc-${partId}`,
      name: over.name,
      args: over.args ?? {},
      status: over.status ?? "completed",
      result: over.result ?? "{}",
      startedAt: over.startedAt,
      endedAt: over.endedAt,
    },
  }) as MessagePart;

const textPart = (partId: string, content: string): MessagePart =>
  ({ id: partId, type: "text", content }) as MessagePart;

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

/** N mixed tool executions with alternating types + honest stamps. */
function nToolParts(n: number, opts: { failed?: number } = {}): MessagePart[] {
  const names = ["run_python", "web_search", "read_file", "use_browser"];
  const failed = opts.failed ?? 0;
  const out: MessagePart[] = [];
  for (let i = 0; i < n; i++) {
    out.push(
      toolPart(`p${i}`, {
        id: `tc-${i}`,
        name: names[i % names.length]!,
        status: i >= n - failed ? "error" : "completed",
        startedAt: 1000 + i * 100,
        endedAt: 1050 + i * 100,
        args: names[i % names.length] === "web_search" ? { query: "test" } : {},
      }),
    );
  }
  return out;
}

const controlEl = (container: HTMLElement) =>
  container.querySelector("[data-activity-control]");
const controlRows = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-activity-execution]"));

describe("Simple Tool UI — PRD §21 Activity Presentation Tests", () => {
  beforeEach(() => {
    cleanup();
    useToolDisplayStore.getState().setMode("simple");
    useActivityBarStore.getState().closeAll();
  });

  it("10 executions produce ONE activity control", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: msg(nToolParts(10)) }),
    );
    const controls = container.querySelectorAll("[data-activity-control]");
    expect(controls.length).toBe(1);
    expect(controlEl(container)!.getAttribute("data-activity-count")).toBe("10");
  });

  it("30 executions produce ONE activity control", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: msg(nToolParts(30)) }),
    );
    expect(container.querySelectorAll("[data-activity-control]").length).toBe(1);
    expect(controlEl(container)!.getAttribute("data-activity-count")).toBe("30");
  });

  it("different tool types remain in CHRONOLOGICAL order inside the expanded control — never grouped", async () => {
    // The PRD §4's example order: Read → Code → Search → Read → Code →
    // Browser → Search. The expanded control must display EXACTLY that.
    const { container } = render(
      React.createElement(
        MessageItem,
        {
          message: msg([
            toolPart("a", { name: "read_file" }),
            toolPart("b", { name: "run_python" }),
            toolPart("c", { name: "web_search" }),
            toolPart("d", { name: "read_file" }),
            toolPart("e", { name: "run_python" }),
            toolPart("f", { name: "use_browser" }),
            toolPart("g", { name: "web_search" }),
          ]),
        },
      ),
    );
    const header = container.querySelector('[aria-label^="Tool activity —"]')!;
    expect(header).toBeTruthy();
    expect(header.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(header);
    await waitFor(() => {
      expect(header.getAttribute("aria-expanded")).toBe("true");
      expect(controlRows(container).length).toBe(7);
    });
    const order = controlRows(container).map(
      (el) => el.getAttribute("data-activity-execution"),
    );
    expect(order).toEqual(["tc-a", "tc-b", "tc-c", "tc-d", "tc-e", "tc-f", "tc-g"]);
    // Tool-type grouping would surface as "8 × File Read" style sections —
    // every execution stays an individually identifiable row in sequence.
    const rows = controlRows(container);
    expect(rows.length).toBe(7);
  });

  it("NO nested tool-group disclosure controls appear (§21)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: msg(nToolParts(12)) }),
    );
    const header = container.querySelector('[aria-label^="Tool activity —"]')!;
    fireEvent.click(header);
    await waitFor(() => {
      expect(container.querySelectorAll("[data-activity-execution]").length).toBe(12);
    });
    // A group-level disclosure would nest a second control inside the first.
    const nested = container.querySelector(
      "[data-activity-control] [data-activity-control]",
    );
    expect(nested).toBeNull();
  });

  it("collapsed state stays compact — zero execution rows mounted (§21)", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: msg(nToolParts(30)) }),
    );
    expect(container.querySelectorAll("[data-activity-execution]").length).toBe(0);
    const summary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(summary).toContain("30 actions");
  });

  it("individual execution details remain accessible — each row expands on its own (§21)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: msg(nToolParts(3)) }),
    );
    const header = container.querySelector('[aria-label^="Tool activity —"]')!;
    fireEvent.click(header);
    await waitFor(() => {
      expect(container.querySelectorAll("[data-activity-execution]").length).toBe(3);
    });
    // Each individual execution row is its own disclosure (ToolCallCard).
    const rowButtons = container.querySelectorAll(
      "[data-activity-execution] [role='button'][aria-expanded]",
    );
    expect(rowButtons.length).toBe(3);
    fireEvent.click(rowButtons[0]!);
    expect(rowButtons[0]!.getAttribute("aria-expanded")).toBe("true");
  });

  it("expanded state displays EVERY execution — 30/30 (§21)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: msg(nToolParts(30)) }),
    );
    const header = container.querySelector('[aria-label^="Tool activity —"]')!;
    fireEvent.click(header);
    await waitFor(() => {
      expect(container.querySelectorAll("[data-activity-execution]").length).toBe(30);
    });
  });
});

describe("Simple Tool UI — PRD §22 Intermediate Text Tests", () => {
  beforeEach(() => {
    cleanup();
    useToolDisplayStore.getState().setMode("simple");
    useActivityBarStore.getState().closeAll();
  });

  const interleaved = msg([
    textPart("t1", "Let me inspect the existing project first."),
    toolPart("p1", { name: "web_search", args: { query: "architecture" } }),
    toolPart("p2", { name: "read_file" }),
    textPart("t2", "I've identified the relevant components. Now I'll examine the execution system."),
    toolPart("p3", { name: "run_python" }),
    textPart("t3", "Research completed. Implementing the remaining changes."),
    toolPart("p4", { name: "run_python" }),
    textPart("t-final", "Here is the final answer."),
  ]);

  it("assistant text BEFORE the first tool is visible in normal flow", async () => {
    const { container } = render(React.createElement(MessageItem, { message: interleaved }));
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Let me inspect the existing project first.");
    });
  });

  it("assistant text BETWEEN tool calls stays visible — never hidden inside the activity disclosure", async () => {
    const { container } = render(React.createElement(MessageItem, { message: interleaved }));
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("I've identified the relevant components.");
    });
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Research completed.");
    });
    // Part B: intermediate text must NOT live inside the tool disclosure —
    // it renders in the normal conversation flow, outside its element.
    const disclosure = container.querySelector(".tool-activity-disclosure")!;
    expect(disclosure).toBeTruthy();
    expect(disclosure.textContent ?? "").not.toContain("I've identified the relevant components.");
    expect(disclosure.textContent ?? "").not.toContain("Research completed.");
  });

  it("the FINAL response renders after everything, visible without expanding the control", async () => {
    const { container } = render(React.createElement(MessageItem, { message: interleaved }));
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Here is the final answer.");
    });
  });

  it("text order is preserved around the disclosure: text1 → control → text2 → final", async () => {
    const { container } = render(React.createElement(MessageItem, { message: interleaved }));
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Here is the final answer.");
    });
    const all = container.textContent ?? "";
    const iText1 = all.indexOf("Let me inspect");
    const iControl = all.indexOf("4 actions");
    const iText2 = all.indexOf("I've identified");
    const iFinal = all.indexOf("Here is the final answer.");
    expect(iText1).toBeGreaterThanOrEqual(0);
    expect(iControl).toBeGreaterThan(iText1);
    expect(iText2).toBeGreaterThan(iControl);
    expect(iFinal).toBeGreaterThan(iText2);
  });

  it("no generated progress message disappears on a pure-text + tools mix (§22)", async () => {
    const manyTexts = msg([
      textPart("a", "First progress message."),
      toolPart("t1", { name: "read_file" }),
      textPart("b", "Second progress message."),
      toolPart("t2", { name: "run_python" }),
      textPart("c", "Third progress message."),
      toolPart("t3", { name: "web_search" }),
      textPart("d", "Fourth progress message."),
      toolPart("t4", { name: "use_browser" }),
      textPart("e", "The final response."),
    ]);
    const { container } = render(React.createElement(MessageItem, { message: manyTexts }));
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("The final response.");
    });
    const text = container.textContent ?? "";
    for (const phrase of [
      "First progress message.",
      "Second progress message.",
      "Third progress message.",
      "Fourth progress message.",
    ]) {
      expect(text).toContain(phrase);
    }
  });
});

describe("Simple Tool UI — PRD §23 Completion Tests", () => {
  beforeEach(() => {
    cleanup();
    useToolDisplayStore.getState().setMode("simple");
    useActivityBarStore.getState().closeAll();
  });

  it("settled turn: honest duration + actual action count — 'Worked 3s · 2 actions'", () => {
    const { container } = render(
      React.createElement(
        MessageItem,
        {
          message: msg(
            [
              toolPart("p1", { name: "web_search", startedAt: 1000, endedAt: 2000 }),
              toolPart("p2", { name: "read_file", startedAt: 2100, endedAt: 3000 }),
              textPart("t", "Done."),
            ],
            { generation: { startedAt: 1000, completedAt: 4000, durationMs: 3000 } },
          ),
        },
      ),
    );
    const summary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(summary).toContain("Worked 3s");
    expect(summary).toContain("2 actions");
  });

  it("failed executions are represented: 'Worked 3s · 4 actions · 2 failed'", () => {
    const parts = nToolParts(4, { failed: 2 });
    const { container } = render(
      React.createElement(
        MessageItem,
        {
          message: msg(parts, {
            generation: { startedAt: 1000, completedAt: 4000, durationMs: 3000 },
          }),
        },
      ),
    );
    const summary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(summary).toContain("4 actions");
    expect(summary).toContain("2 failed");
  });

  it("cancelled executions are represented honestly", () => {
    const parts = [
      toolPart("p1", { name: "read_file", status: "completed" }),
      toolPart("p2", { name: "run_python", status: "cancelled" }),
    ];
    const { container } = render(
      React.createElement(
        MessageItem,
        { message: msg(parts, { generation: { startedAt: 0, completedAt: 3000, durationMs: 3000 } }) },
      ),
    );
    const summary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(summary).toContain("2 actions");
    expect(summary).toContain("1 cancelled");
  });

  it("replayed events do not inflate counts (dedup at the parts store)", () => {
    const replayed = [
      toolPart("p1", { id: "tc-1", name: "read_file" }),
      toolPart("p1-replay", { id: "tc-1", name: "read_file" }),
      toolPart("p1-replay2", { id: "tc-1", name: "read_file" }),
    ];
    const { container } = render(
      React.createElement(MessageItem, { message: msg(replayed) }),
    );
    const summary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(summary).toContain("1 action");
  });

  it("the final summary stays available after completion (settled render)", () => {
    const { container } = render(
      React.createElement(
        MessageItem,
        {
          message: msg(nToolParts(5), {
            generation: { startedAt: 0, completedAt: 10_000, durationMs: 10_000 },
          }),
        },
      ),
    );
    const summary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(summary).toContain("Worked 10s · 5 actions");
  });

  it("live turn: 'Working · N actions' with the live indicator", () => {
    const live = msg(
      [
        toolPart("p1", { name: "web_search", status: "completed" }),
        toolPart("p2", { name: "run_python", status: "running" }),
      ],
      { isStreaming: true },
    );
    const { container } = render(React.createElement(MessageItem, { message: live }));
    const summary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(summary).toContain("Working");
    expect(summary).toContain("2 actions");
  });
});

describe("Simple Tool UI — PRD §18/§25 mode compatibility", () => {
  beforeEach(() => {
    cleanup();
  });

  it("TECHNICAL mode keeps the detailed ActivityBar presentation — no functionality removed", () => {
    useToolDisplayStore.getState().setMode("technical");
    const { container } = render(
      React.createElement(MessageItem, { message: msg(nToolParts(5)) }),
    );
    // The detailed bar exists…
    expect(container.querySelector(".activity-bar")).toBeTruthy();
    // …and the minimal simple-mode control does not.
    expect(container.querySelector(".tool-activity-disclosure")).toBeNull();
    // Existing summary vocabulary survives in technical mode.
    const barText = container.querySelector(".activity-bar")!.textContent ?? "";
    expect(barText).toContain("Worked");
  });

  it("switching modes is presentation-only: execution ids and history are unchanged (§18)", async () => {
    const message = msg(nToolParts(4), {
      generation: { startedAt: 0, completedAt: 4000, durationMs: 4000 },
    });

    useToolDisplayStore.getState().setMode("simple");
    const { container } = render(React.createElement(MessageItem, { message }));
    const simpleIds = controlRows(container).length; // collapsed: 0
    expect(simpleIds).toBe(0);
    // The same normalized count reads identically in both modes.
    const simpleSummary = container.querySelector(".tool-activity-disclosure")!.textContent ?? "";
    expect(simpleSummary).toContain("4 actions");
    cleanup();

    useToolDisplayStore.getState().setMode("technical");
    const { container: c2 } = render(React.createElement(MessageItem, { message }));
    const techSummary = c2.querySelector(".activity-bar")!.textContent ?? "";
    expect(techSummary).toContain("4 tools");
  });

  it("approval gate PINS the simple-mode disclosure open — the card cannot fold away (§10)", () => {
    useToolDisplayStore.getState().setMode("simple");
    const gated = msg(
      [toolPart("p1", { name: "run_terminal", status: "awaiting_approval" })],
      { isStreaming: true },
    );
    const { container } = render(React.createElement(MessageItem, { message: gated }));
    const header = container.querySelector('[aria-label^="Tool activity —"]')!;
    expect(header.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(header); // pinned — the interactive card stays visible
    expect(header.getAttribute("aria-expanded")).toBe("true");
  });
});
