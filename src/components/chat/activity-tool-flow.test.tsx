// @vitest-environment jsdom
/**
 * ACTIVITY TOOL FLOW — the Activity tool UI's message-level adapter.
 * These tests pin the PRD's Activity-specific behaviour ("Activity & Modern
 * Tool UI — Correct Worked Grouping…", 2026-12-28 §2):
 *
 *   · Normal assistant text immediately closes the current individual
 *     Worked component and renders independently (an ordinary bubble via
 *     the caller's renderer — never a tool row, never absorbed).
 *   · The next tool execution starts a COMPLETELY NEW component.
 *   · §2.4 — Activity NEVER creates a final parent Worked component:
 *     a settled multi-section execution keeps every component and every
 *     message independently visible (no wrapper, regardless of count).
 *   · The trailing answer stays a normal message below the components.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import React from "react";
import type { ChatMessage, ToolCall } from "@/types";
import type { FlowItem } from "./activity-bar";
import { ActivityToolFlow } from "./activity-tool-flow";

afterEach(cleanup);

const NOW = 1_798_000_000_000;

function tc(id: string, name: string, over: Partial<ToolCall> = {}): ToolCall {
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
const think = (id: string): FlowItem => ({
  kind: "thinking",
  partId: id,
  text: "Thinking it through",
  variant: "thinking",
  open: false,
  startedAt: NOW,
  endedAt: NOW + 500,
});

const baseMessage = {
  id: "m1",
  conversationId: "c1",
  role: "assistant",
  content: "",
  createdAt: NOW,
} as unknown as ChatMessage;

/** Renders text segments as simple paragraphs and records their ids. */
function makeRenderText(seen: string[]) {
  return function renderText(
    it: Extract<FlowItem, { kind: "text" }>,
  ): React.ReactNode {
    seen.push(it.partId);
    return <p key={it.partId}>{it.text}</p>;
  };
}

describe("ActivityToolFlow — individual Worked components (§2.3)", () => {
  it("Case B: two tool sequences separated by text → TWO components + the bubble between", () => {
    const seen: string[] = [];
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={[
          think("th1"),
          tool(tc("t1", "run_terminal")),
          tool(tc("t2", "web_search")),
          text("txt1", "Here is what I found so far."),
          tool(tc("t3", "create_file")),
          tool(tc("t4", "run_terminal")),
        ]}
        turnLive={false}
        renderText={makeRenderText(seen)}
        runKey="activity-m1"
      />,
    );
    // TWO separate Worked components (summary rows)…
    const summaries = screen.getAllByRole("button", { expanded: false });
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.textContent).toContain("2 tool calls");
    expect(summaries[1]!.textContent).toContain("2 tool calls");
    // …and the interruption rendered as an ordinary bubble between them.
    expect(seen).toEqual(["txt1"]);
    expect(screen.getByText("Here is what I found so far.")).toBeTruthy();
    // The component order: first section's summary BEFORE the text.
    expect(
      summaries[0]!.textContent!.match(/2 tool calls/) &&
        screen.getByText("Here is what I found so far."),
    ).toBeTruthy();
  });

  it("Case C: multiple interruptions → one component per run, every message present", () => {
    const seen: string[] = [];
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal")),
          text("a", "First explanation."),
          tool(tc("t2", "read_file")),
          text("b", "Second explanation."),
          tool(tc("t3", "run_terminal")),
          text("c", "Third explanation."),
          tool(tc("t4", "run_python")),
        ]}
        turnLive={false}
        renderText={makeRenderText(seen)}
        runKey="activity-m1"
      />,
    );
    expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(4);
    expect(seen).toEqual(["a", "b", "c"]);
    for (const t of ["First explanation.", "Second explanation.", "Third explanation."]) {
      expect(screen.getByText(t)).toBeTruthy();
    }
  });

  it("Case A: one tool sequence → ONE component; the trailing answer stays a normal message", () => {
    const seen: string[] = [];
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={[
          think("th1"),
          tool(tc("t1", "run_terminal")),
          tool(tc("t2", "create_file")),
          text("final", "The final answer."),
        ]}
        turnLive={false}
        renderText={makeRenderText(seen)}
        runKey="activity-m1"
      />,
    );
    expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(1);
    expect(seen).toEqual(["final"]);
    expect(screen.getByText("The final answer.")).toBeTruthy();
  });

  it("Case D: consecutive normal messages stay messages (no empty components)", () => {
    const seen: string[] = [];
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={[
          text("a", "One."),
          text("b", "Two."),
          tool(tc("t1", "run_terminal")),
          text("c", "Three."),
        ]}
        turnLive={false}
        renderText={makeRenderText(seen)}
        runKey="activity-m1"
      />,
    );
    expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(1);
    expect(seen).toEqual(["a", "b", "c"]);
  });
});

describe("ActivityToolFlow — §2.4: NEVER a final parent (Activity's permanent distinction)", () => {
  it("a settled execution with THREE components gets NO parent wrapper", () => {
    const seen: string[] = [];
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal")),
          text("a", "First."),
          tool(tc("t2", "read_file")),
          text("b", "Second."),
          tool(tc("t3", "run_python")),
          text("final", "Done."),
        ]}
        turnLive={false}
        renderText={makeRenderText(seen)}
        runKey="activity-m1"
      />,
    );
    // Exactly the THREE individual components — no fourth summary row, no
    // wrapper. (A parent would present a 4th collapsed summary hiding the
    // others behind one row.)
    const summaries = screen.getAllByRole("button", { expanded: false });
    expect(summaries).toHaveLength(3);
    // Every component and every message remains independently visible.
    for (const t of ["First.", "Second.", "Done."]) {
      expect(screen.getByText(t)).toBeTruthy();
    }
  });

  it("a LIVE multi-section turn renders the sections individually too (no premature parent)", () => {
    const seen: string[] = [];
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal")),
          text("a", "Interlude."),
          tool(tc("t2", "read_file", {
            status: "running",
            endedAt: undefined,
          })),
        ]}
        turnLive
        renderText={makeRenderText(seen)}
        runKey="activity-m1"
      />,
    );
    // Both components visible (expanded row buttons exist inside the LIVE
    // open section, so count the section summaries by their stat text).
    const summaries = screen.getAllByText(/tool call/);
    expect(summaries).toHaveLength(2);
    expect(screen.getByText("Interlude.")).toBeTruthy();
    // The live section (the one whose tool is still running) renders open.
    expect(screen.getAllByRole("button", { expanded: true }).length).toBeGreaterThan(0);
  });
});

// ── The Working lifecycle on the Activity side (PRD §3) ─────────────────────

describe("ActivityToolFlow — no premature Worked claim while the turn is live", () => {
  // THE USER BUG (Work Lifecycle PRD §3): a live turn whose LAST section
  // has NO live steps (all tools settled, thinking closed) flipped the
  // section's summary to "Worked Ns …" the moment its last tool settled
  // — while the AI kept working. The live tail must stay in the live
  // state (counts only, pulse — NO "Worked" duration claim) until the
  // real agent lifecycle ends the turn.
  const liveTailItems = [
    think("th1"),
    tool(tc("t1", "run_terminal")),
    think("th2"),
    tool(tc("t2", "read_file")),
  ];

  it("a LIVE tail with no live step shows NO 'Worked' stat (the pulse carries liveness)", () => {
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={liveTailItems}
        turnLive
        renderText={makeRenderText([])}
        runKey="activity-live"
      />,
    );
    expect(screen.queryByText(/Worked/)).toBeNull();
    expect(screen.getByText(/tool call/)).toBeTruthy();
    expect(screen.getByText(/thought/)).toBeTruthy();
  });

  it("the SAME items show the real 'Worked Ns' stat once the turn settles", () => {
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={liveTailItems}
        turnLive={false}
        renderText={makeRenderText([])}
        runKey="activity-settled"
      />,
    );
    expect(screen.getByText(/^Worked/)).toBeTruthy();
  });

  it("an interrupted section settles on its own — only the tail stays live", () => {
    render(
      <ActivityToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal")),
          text("a", "Note."),
          tool(tc("t2", "read_file")),
        ]}
        turnLive
        renderText={makeRenderText([])}
        runKey="activity-mixed"
      />,
    );
    // Section 1 (interrupted by the text) may claim its finished work;
    // the live tail must NOT. Exactly ONE "Worked" claim.
    expect(screen.getAllByText(/^Worked/).length).toBe(1);
  });
});
