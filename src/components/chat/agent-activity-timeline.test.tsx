// @vitest-environment jsdom
/**
 * AgentActivityTimeline — the third tool-display mode ("activity"), a
 * replica of the uploaded reference design (screenshots + recording,
 * 2026-12-28). These tests pin the structure the user asked for:
 *   · ONE collapsed "Worked Xs · N tool calls · N thoughts" summary row
 *   · expanding reveals the trace: thinking rows, tool rows (label +
 *     monospace arg + duration + exit pill), the ask_user question card
 *   · rows expand to their detail (thought text, args + result)
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import React from "react";
import { AgentActivityTimeline } from "./agent-activity-timeline";
import type { ChatMessage, ToolCall } from "@/types";
import type { FlowItem } from "./activity-bar";

afterEach(cleanup);

const base = {
  id: "m1",
  conversationId: "c1",
  role: "assistant",
  content: "",
  createdAt: 1_798_000_000_000,
} as unknown as ChatMessage;

const read: ToolCall = {
  id: "call_read",
  name: "read_file",
  args: { path: "README.md" },
  status: "completed",
  result: { content: "# hi" },
  startedAt: 1_798_000_000_000,
  endedAt: 1_798_000_000_022,
};
const bash: ToolCall = {
  id: "call_bash",
  name: "run_terminal",
  args: { command: "node server.js --port 3000" },
  status: "completed",
  result: { ok: true, exit_code: 0, stdout: "listening" },
  startedAt: 1_798_000_001_000,
  endedAt: 1_798_000_005_200,
};
const failedBash: ToolCall = {
  id: "call_bash2",
  name: "run_terminal",
  args: { command: "node --version" },
  status: "completed",
  result: { ok: false, exit_code: 127, stderr: "not found" },
  startedAt: 1_798_000_006_000,
  endedAt: 1_798_000_010_200,
};
const ask: ToolCall = {
  id: "call_ask",
  name: "ask_user",
  args: { questions: [{ question: "What kind of server do you want me to make?", options: ["Static file server", "API"] }] },
  status: "completed",
  result: { answers: ["Static file server"] },
  startedAt: 1_798_000_011_000,
  endedAt: 1_798_000_012_000,
};

const items: FlowItem[] = [
  {
    kind: "thinking",
    partId: "p-think",
    text: "No context. Ask what kind of server the user wants first.",
    variant: "thinking",
    open: false,
    startedAt: 1_798_000_000_000,
    endedAt: 1_798_000_000_500,
  },
  { kind: "tool", partId: "p-read", toolCall: read },
  { kind: "tool", partId: "p-bash", toolCall: bash },
  { kind: "tool", partId: "p-bash2", toolCall: failedBash },
  { kind: "tool", partId: "p-ask", toolCall: ask },
];

describe("AgentActivityTimeline (the uploaded tool-UI design)", () => {
  it("renders the collapsed summary row — Worked · tool calls · thoughts", () => {
    render(
      <AgentActivityTimeline message={base} items={items} turnLive={false} runKey="k" />,
    );
    const summary = screen.getByRole("button", { expanded: false });
    expect(summary.textContent).toContain("Worked");
    expect(summary.textContent).toContain("4 tool calls");
    expect(summary.textContent).toContain("1 thought");
    expect(summary.textContent).toContain("Thought for");
  });

  it("expands to the trace: thinking rows, tool rows with args + durations, exit pills", () => {
    render(
      <AgentActivityTimeline message={base} items={items} turnLive={false} runKey="k" />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText(/Thinking process · No context\. Ask what kind/)).toBeTruthy();
    expect(screen.getByText("Read file")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
    expect(screen.getByText("22ms")).toBeTruthy();
    expect(screen.getAllByText("Ran bash")).toHaveLength(2);
    expect(screen.getByText(/node server\.js --port 3000/)).toBeTruthy();
    expect(screen.getAllByText("4.2s")).toHaveLength(2);
    expect(screen.getByText("exit 0")).toBeTruthy();
    expect(screen.getByText("exit 127")).toBeTruthy();
  });

  it("renders ask_user as the question card with the selected answer", () => {
    render(
      <AgentActivityTimeline message={base} items={items} turnLive={false} runKey="k" />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("What kind of server do you want me to make?")).toBeTruthy();
    expect(screen.getByText("Static file server")).toBeTruthy();
  });

  it("expands a thinking row to the full thought text", () => {
    render(
      <AgentActivityTimeline message={base} items={items} turnLive={false} runKey="k" />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const thoughtToggle = screen
      .getAllByRole("button")
      .find((el) => el.textContent?.includes("Thinking process"));
    expect(thoughtToggle).toBeTruthy();
    fireEvent.click(thoughtToggle!);
    // preview row + expanded panel both carry the full (short) thought
    expect(screen.getAllByText(/Ask what kind of server the user wants/)).toHaveLength(2);
  });

  it("expands a tool row to its arguments and result", () => {
    render(
      <AgentActivityTimeline message={base} items={items} turnLive={false} runKey="k" />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const row = screen.getByText("README.md").closest("button")!;
    fireEvent.click(row);
    expect(screen.getByText("Arguments")).toBeTruthy();
    expect(screen.getByText("Result")).toBeTruthy();
    expect(screen.getByText(/node --version/)).toBeTruthy(); // failed bash's arg is still its own row
  });

  it("live turns render open with NO 'Working' stat (the orb narrates; no duplicate) and never show stale Worked", () => {
    render(<AgentActivityTimeline message={base} items={items} turnLive runKey="k" />);
    const summary = screen.getByRole("button", { expanded: true });
    // §2.1: the working state never adds a textual activity entry — the
    // live summary carries the real counts only (the orb status line is
    // the one Working indicator; the pulse carries the liveness here).
    expect(summary.textContent).not.toContain("Working");
    expect(summary.textContent).not.toContain("Worked ");
    expect(summary.textContent).toContain("4 tool calls");
    expect(summary.textContent).toContain("1 thought");
  });

  it("normal assistant text is NEVER absorbed into the trace (§2.2/§2.3)", () => {
    render(
      <AgentActivityTimeline
        message={base}
        items={[...items, { kind: "text", partId: "p-txt", text: "An intermediate explanation." }]}
        turnLive={false}
        runKey="k"
      />,
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    // The trace renders its tool/thinking rows…
    expect(screen.getByText("Read file")).toBeTruthy();
    // …but a text item that slips through renders NOTHING inside — the
    // message-level flow renders it as an ordinary bubble outside.
    expect(screen.queryByText("An intermediate explanation.")).toBeNull();
  });
});
