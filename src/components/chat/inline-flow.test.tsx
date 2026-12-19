// @vitest-environment jsdom
// DOM probe: the UNIFIED CHRONOLOGICAL FLOW (MASTER PRD Parts 1–6) — ONE
// flat renderer walks the message's ordered event stream: consecutive tool
// calls fold into official assistant-ui ToolTimeline groups, thinking runs
// render as thin collapsible bars, and every assistant text renders at its
// exact generated position.
//
// USER DIRECTIVE 2026-12-19 (this suite's current contract):
//   1. ONE message-level "Worked Xm Xs, N actions" bar per message — at
//      the TOP, expanding to the flat process trace (thinking rows + tool
//      steps). NEVER one per process run.
//   2. Tool groups stay INLINE at their exact chronological positions with
//      "Ran …"-limited labels ("Ran 2 commands", "Ran cd /tmp && …",
//      "Ran Read File tool") — never "Working"/"Worked" per group.
//   3. A LONE tool call renders as the SAME collapsible "Ran …" timeline
//      (never a second duplicate card below its own step row).
//   4. Zero-generation window — a streaming turn with NO parts renders
//      nothing but the quiet Working status line.
//   5. The assistant footer appears ONLY once the turn settles.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { MessageItem } from "./message-item";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { useActivityBarStore } from "@/stores/activity-bar-store";
import type { ChatMessage } from "@/types";

vi.mock("@/hooks/use-data", () => ({
  useProviders: () => ({ providers: [] }),
}));

// The local-first rating service (Dexie) doesn't run in jsdom — mock it so
// the dislike-persist flow is testable end-to-end (dialog → submit → the
// write resolves → the thumb presses).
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
  id: string,
  name: string,
  args: Record<string, unknown>,
  status: string,
  startedAt?: number,
  endedAt?: number,
) => ({
  id,
  type: "tool",
  toolCall: { id: `tc-${id}`, name, args, status, result: "{}", startedAt, endedAt },
});

// Stamps are EPOCH-MS (the summary's stamp normalizer passes epoch-ms
// through untouched): first T+1000 → last T+4100 = 3.1s → "Worked 3s".
const T = 1_710_000_000_000;

// Settled multi-tool turn (the PRD's own worked example shape): thinking
// run → two CONSECUTIVE tools → answer text.
const settledMsg = {
  id: "m1",
  role: "assistant",
  content: "Here is the answer.",
  isStreaming: false,
  createdAt: new Date().toISOString(),
  conversationId: "c1",
  parts: [
    { id: "p-think", type: "thinking", content: "Let me search.", roundStartedAt: T + 1000, reasoningEndedAt: T + 2500 },
    toolPart("p-t1", "web_search", { query: "weather" }, "completed", T + 2600, T + 3200),
    toolPart("p-t2", "web_fetch", { url: "https://example.com" }, "completed", T + 3300, T + 4100),
    { id: "p-text", type: "text", content: "Here is the answer.", roundStartedAt: T + 4200, roundEndedAt: T + 5000 },
  ],
} as unknown as ChatMessage;

// LIVE turn mid-write: one settled tool group + the answer text streaming
// at the tail.
const streamingMsg = {
  ...settledMsg,
  id: "m2",
  isStreaming: true,
  parts: [
    toolPart("p-t1", "web_search", { query: "weather" }, "completed", T + 2600, T + 3200),
    { id: "p-text", type: "text", content: "Answering now", roundStartedAt: T + 4200 },
  ],
} as unknown as ChatMessage;

// The ZERO-GENERATION window: streaming has started, not one part exists.
const emptyStreamingMsg = {
  id: "m3",
  role: "assistant",
  content: "",
  isStreaming: true,
  createdAt: new Date().toISOString(),
  conversationId: "c1",
  parts: [],
} as unknown as ChatMessage;

// A turn paused at the approval gate: the interactive card must stay
// visible — the fold click cannot hide it.
const approvalMsg = {
  ...settledMsg,
  id: "m4",
  isStreaming: true,
  content: "",
  parts: [
    toolPart("p-t1", "run_terminal", { command: "echo hi" }, "awaiting_approval", T + 2600),
    toolPart("p-t2", "web_search", { query: "check" }, "completed", T + 3000, T + 3200),
  ],
} as unknown as ChatMessage;

// THE INTERLEAVE (user directive 2026-11-24 + MASTER PRD §11.3): narration
// text arrives BETWEEN two tool RUNS — each run keeps its own position,
// the narration renders in the NORMAL conversation flow at its exact
// chronological spot (never moved to the bottom, never hidden).
const interleavedMsg = {
  ...settledMsg,
  id: "m5",
  content: "",
  parts: [
    toolPart("p-t1", "web_search", { query: "weather" }, "completed", T + 2600, T + 3200),
    toolPart("p-t1b", "web_search", { query: "climate" }, "completed", T + 3250, T + 3300),
    { id: "p-mid", type: "text", content: "Let me also read a page about it.", roundStartedAt: T + 3300 },
    toolPart("p-t2", "web_fetch", { url: "https://example.com" }, "completed", T + 3400, T + 4100),
    toolPart("p-t2b", "run_terminal", { command: "ls -la" }, "completed", T + 4150, T + 4200),
    { id: "p-text", type: "text", content: "Here is the answer.", roundStartedAt: T + 4300, roundEndedAt: T + 5000 },
  ],
} as unknown as ChatMessage;

// All-text turn (no activity at all): every text renders, nothing vanishes.
const pureTextMsg = {
  id: "m6",
  role: "assistant",
  content: "Just an answer.",
  isStreaming: false,
  createdAt: new Date().toISOString(),
  conversationId: "c1",
  parts: [{ id: "p-only", type: "text", content: "Just an answer." }],
} as unknown as ChatMessage;

// TEN consecutive tool calls — one group, no artificial cap (§7).
const tenCallMsg = {
  ...settledMsg,
  id: "m7",
  content: "",
  parts: [
    ...Array.from({ length: 10 }, (_, i) =>
      toolPart(`p-c${i}`, "run_terminal", { command: `cmd-${i}` }, "completed", T + 100 * i, T + 100 * i + 50),
    ),
    { id: "p-text", type: "text", content: "All done.", roundStartedAt: T + 2000 },
  ],
} as unknown as ChatMessage;

// Thinking between two tool runs — two separate groups (§6 Example C).
// The run BEFORE the thinking has two calls (a timeline); the run AFTER
// is a single isolated call — also a "Ran …" timeline (unified).
const thinkBetweenMsg = {
  ...settledMsg,
  id: "m8",
  content: "",
  parts: [
    toolPart("p-t1", "web_search", { query: "weather" }, "completed", T + 2600, T + 3200),
    toolPart("p-t1b", "web_search", { query: "climate" }, "completed", T + 3250, T + 3300),
    { id: "p-think2", type: "reasoning", content: "Reviewing the results before the next step.", roundStartedAt: T + 3300, reasoningEndedAt: T + 3400 },
    toolPart("p-t2", "web_fetch", { url: "https://example.com" }, "completed", T + 3500, T + 4100),
    { id: "p-text", type: "text", content: "Here is the answer.", roundStartedAt: T + 4200 },
  ],
} as unknown as ChatMessage;

// A failed execution + a completed one in the same group.
const failedToolMsg = {
  ...settledMsg,
  id: "m9",
  content: "",
  isStreaming: false,
  parts: [
    toolPart("p-f1", "run_terminal", { command: "boom" }, "error", T + 100, T + 200),
    toolPart("p-f2", "web_search", { query: "retry" }, "completed", T + 300, T + 400),
  ],
} as unknown as ChatMessage;

const groups = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-tool-run-timeline]"));
const groupCount = (container: HTMLElement) => groups(container).length;

/** The ONE message-level "Worked Xm Xs, N actions" bar (user directive
 *  2026-12-19: a single Worked bar per message — never per process run). */
const workedHeaders = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-worked-process]"));

/** Expand the message-level WorkedProcess disclosure (the flat trace). */
async function openWorked(container: HTMLElement): Promise<void> {
  const h = workedHeaders(container)[0];
  const row = h?.querySelector<HTMLElement>("[role='button']");
  if (row && row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);
  await waitFor(() => {
    expect(
      workedHeaders(container)[0]?.querySelector("[role='button']")!.getAttribute("aria-expanded"),
    ).toBe("true");
  });
}

/** Expand ONE tool group's own disclosure (clicks its "Ran …" trigger). */
async function openGroup(container: HTMLElement, index = 0): Promise<void> {
  const g = groups(container)[index]!;
  const trigger = g.querySelector<HTMLElement>("[data-slot='collapsible-trigger']");
  if (trigger) fireEvent.click(trigger);
  await waitFor(() => {
    expect(
      groups(container)[index]
        ?.querySelector("[data-slot='collapsible-trigger']")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
  });
}

beforeEach(() => {
  cleanup();
  useActivityBarStore.getState().closeAll();
});

describe("SIMPLE Tool UI — ONE Worked bar per message + inline 'Ran …' groups (2026-12-19)", () => {
  beforeEach(() => {
    useToolDisplayStore.getState().setMode("simple");
  });

  it("settled turn: ONE 'Worked Xm Xs, N actions' bar at the TOP; groups stay inline", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    // ONE message-level summary bar — not one per process run.
    const headers = workedHeaders(container);
    expect(headers.length).toBe(1);
    expect(headers[0]!.textContent ?? "").toContain("Worked");
    expect(headers[0]!.textContent ?? "").toContain("2 actions");
    // The tool group renders INLINE — always visible, never hidden behind
    // the Worked bar's fold.
    expect(groupCount(container)).toBe(1);
    // Expanding the Worked bar reveals the flat process trace (thinking
    // rows + tool steps), then collapses back.
    await openWorked(container);
    expect((container.textContent ?? "")).toContain("weather");
    fireEvent.click(headers[0]!.querySelector("[role='button']")!);
    await waitFor(() => {
      expect(
        headers[0]!.querySelector("[role='button']")!.getAttribute("aria-expanded"),
      ).toBe("false");
    });
    // The inline group survives the collapse — the process never hides.
    expect(groupCount(container)).toBe(1);
    cleanup();
  });

  it("groups carry 'Ran'-limited labels — 2 tools, 10 commands (never Working/Worked)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    expect(groupCount(container)).toBe(1);
    const group = groups(container)[0]!;
    expect(group.getAttribute("data-tool-run-count")).toBe("2");
    // web_search + web_fetch are both tools → "Ran 2 tools".
    expect(group.textContent ?? "").toContain("Ran 2 tools");
    expect(group.textContent ?? "").not.toContain("Worked");
    expect(group.textContent ?? "").not.toContain("Working");
    // NO file-change statistics UI — stats are disabled (§4).
    expect(group.textContent ?? "").not.toContain("files changed");
    // Expanding the group shows the official step trace (verb + chip).
    await openGroup(container);
    const text = group.textContent ?? "";
    expect(text).toContain("Searched");
    expect(text).toContain("Fetched");
    cleanup();

    const ten = render(React.createElement(MessageItem, { message: tenCallMsg }));
    expect(groupCount(ten.container)).toBe(1);
    expect(
      ten.container.querySelector("[data-tool-run-timeline]")!.getAttribute("data-tool-run-count"),
    ).toBe("10");
    expect(ten.container.querySelector("[data-tool-run-timeline]")!.textContent ?? "").toContain(
      "Ran 10 commands",
    );
    // All 10 executions are reachable on expand — no artificial cap (§7).
    await openGroup(ten.container);
    expect(
      ten.container.querySelectorAll("[data-tool-run-execution]").length,
    ).toBe(10);
    cleanup();
  });

  it("a SINGLE tool call: ONE collapsible 'Ran …' bar — NO duplicated bottom card", async () => {
    const single = {
      ...settledMsg,
      id: "m-single",
      content: "",
      parts: [
        toolPart("p-t1", "read_file", { path: "report.md" }, "completed", T + 100, T + 200),
        { id: "p-text", type: "text", content: "Done.", roundStartedAt: T + 300 },
      ],
    } as unknown as ChatMessage;
    const { container } = render(
      React.createElement(MessageItem, { message: single }),
    );
    // The SAME official ToolTimeline presentation — one collapsible bar.
    expect(groupCount(container)).toBe(1);
    const group = groups(container)[0]!;
    expect(group.getAttribute("data-tool-run-count")).toBe("1");
    // The lone-call label names the tool (user directive: "Ran __ tool").
    expect(group.textContent ?? "").toContain("Ran Read File tool");
    // THE DOUBLE-CARD FIX: a plain lone call never renders a second copy
    // of itself as a ToolCallCard below its own step row.
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(0);
    // Expanding shows the step row (verb + chip) — collapsible works.
    await openGroup(container);
    expect(group.textContent ?? "").toContain("Read");
    expect(group.textContent ?? "").toContain("report.md");
    cleanup();
  });

  it("a lone COMMAND call shows its command preview in the label", () => {
    const single = {
      ...settledMsg,
      id: "m-single-cmd",
      content: "",
      parts: [
        toolPart("p-t1", "run_terminal", { command: "cd /tmp && timeout 60 python3 -c 'import os'" }, "completed", T + 100, T + 200),
        { id: "p-text", type: "text", content: "Done.", roundStartedAt: T + 300 },
      ],
    } as unknown as ChatMessage;
    const { container } = render(
      React.createElement(MessageItem, { message: single }),
    );
    const group = container.querySelector("[data-tool-run-timeline]")!;
    expect(group.textContent ?? "").toContain("Ran cd /tmp && timeout 60");
    cleanup();
  });

  it("tool → text → tool: ONE Worked bar + TWO inline groups, text between them (§6 Example B)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: interleavedMsg }),
    );
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Let me also read a page about it.");
    });
    // ONE message-level bar summarizing ALL FOUR actions (not 2×2).
    expect(workedHeaders(container).length).toBe(1);
    expect(workedHeaders(container)[0]!.textContent ?? "").toContain("4 actions");
    expect(groupCount(container)).toBe(2);
    // The narration renders OUTSIDE the groups, between them (Part 5).
    const [g1, g2] = groups(container);
    expect(g1!.textContent ?? "").not.toContain("Let me also read");
    expect(g2!.textContent ?? "").not.toContain("Let me also read");
    // Strict order: Worked bar → group 1 → narration → group 2 → answer.
    const all = container.textContent ?? "";
    const iHeader = all.indexOf("4 actions");
    const iG1 = all.indexOf("Ran 2 tools");
    const iMid = all.indexOf("Let me also read");
    const iG2 = all.indexOf("Ran 1 command · 1 tool");
    expect(iHeader).toBeGreaterThanOrEqual(0);
    expect(iHeader).toBeLessThan(iG1);
    expect(iMid).toBeGreaterThan(iG1);
    expect(iG2).toBeGreaterThan(iMid);
    // The final answer renders after everything, at its own position.
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(iG2);
    cleanup();
  });

  it("tool → thinking → tool: inline groups with the collapsible thinking bar between them (§6 Example C)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: thinkBetweenMsg }),
    );
    await waitFor(() => {
      expect(container.querySelector("[data-thinking-bar]")).toBeTruthy();
    });
    // Thinking between tool runs SPLITS the groups — both stay inline.
    expect(groupCount(container)).toBe(2);
    expect(container.querySelectorAll("[data-thinking-bar]").length).toBe(1);
    const reasoningBar = container.querySelector(
      "[data-thinking-variant='reasoning']",
    )!;
    expect(reasoningBar).toBeTruthy();
    // Strict order: Worked bar → group → thinking bar → group → answer.
    const all = container.textContent ?? "";
    expect(all.indexOf("3 actions")).toBeGreaterThanOrEqual(0);
    expect(all.indexOf("Ran 2 tools")).toBeGreaterThan(all.indexOf("3 actions"));
    expect(all.indexOf("Reasoned")).toBeGreaterThan(all.indexOf("Ran 2 tools"));
    expect(all.indexOf("Ran Web Fetch tool")).toBeGreaterThan(all.indexOf("Reasoned"));
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(all.indexOf("Ran Web Fetch tool"));
    cleanup();
  });

  it("thinking bars: live shows 'Thinking…', settled shows 'Thought for Ns' — no raw text preview (2026-12-19)", async () => {
    const live = {
      ...settledMsg,
      id: "m-think-live",
      isStreaming: true,
      content: "",
      parts: [
        { id: "p-think", type: "thinking", content: "Planning the implementation carefully.", roundStartedAt: (T + 1000) / 1000 },
      ],
    } as unknown as ChatMessage;
    const { container } = render(
      React.createElement(MessageItem, { message: live }),
    );
    const bar = container.querySelector("[data-thinking-bar]")!;
    expect(bar).toBeTruthy();
    expect(bar.textContent ?? "").toContain("Thinking");
    expect(bar.textContent ?? "").not.toContain("Planning the implementation");
    cleanup();

    // Settled: the state CHANGES to past tense with the honest duration.
    const settled = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    const bars = settled.container.querySelectorAll("[data-thinking-bar]");
    expect(bars.length).toBe(1);
    const label = bars[0]!.textContent ?? "";
    expect(label).toContain("Thought for ");
    expect(label).not.toMatch(/Thinking ·/);
    expect(label).not.toContain("Let me search.");
    expect(label).not.toMatch(/· \d+s/);
    cleanup();
  });

  it("a tool RESULT UPDATE updates the existing execution — never a new call (§6 Example D)", async () => {
    const before = {
      ...settledMsg,
      id: "m-d",
      content: "",
      parts: [
        toolPart("p-t1", "run_terminal", { command: "ls" }, "running", T + 100),
        toolPart("p-t2", "web_search", { query: "x" }, "running", T + 120),
      ],
    } as unknown as ChatMessage;
    const { container, rerender } = render(
      React.createElement(MessageItem, { message: before }),
    );
    // LIVE: the inline group shows both calls.
    expect(groupCount(container)).toBe(1);
    expect(
      container.querySelector("[data-tool-run-timeline]")!.getAttribute("data-tool-run-count"),
    ).toBe("2");
    // The SAME tool_call_ids settle with results — the count never grows.
    const after = {
      ...before,
      parts: [
        { ...before.parts[0]!, toolCall: { ...((before.parts[0] as { toolCall: object }).toolCall), status: "completed", result: '{"ok":true}', endedAt: T + 200 } },
        { ...before.parts[1]!, toolCall: { ...((before.parts[1] as { toolCall: object }).toolCall), status: "completed", result: '{"ok":true}', endedAt: T + 220 } },
      ],
    } as unknown as ChatMessage;
    rerender(React.createElement(MessageItem, { message: after }));
    expect(groupCount(container)).toBe(1);
    expect(
      container.querySelector("[data-tool-run-timeline]")!.getAttribute("data-tool-run-count"),
    ).toBe("2");
    cleanup();
  });

  it("failed executions surface the honest error state + failed counts (§13 'Failed tool')", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: failedToolMsg }),
    );
    // The ONE Worked bar is the honest summary — failures surface there.
    const header = container.querySelector("[data-worked-process]")!;
    expect(header).toBeTruthy();
    expect(header.textContent ?? "").toContain("2 actions");
    expect(header.textContent ?? "").toContain("1 failed");
    // The failed execution ALSO keeps its card behind the group's own fold
    // (honest failure inspection on expand).
    await openGroup(container);
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBeGreaterThan(0);
    cleanup();
  });

  it("live groups keep 'Ran …' labels — the Working caption lives on the ONE top bar (2026-12-19)", () => {
    const liveTurn = {
      ...settledMsg,
      id: "m-live",
      isStreaming: true,
      content: "",
      parts: [
        toolPart("p-t1", "web_search", { query: "weather" }, "running", T + 100),
        toolPart("p-t2", "web_search", { query: "climate" }, "completed", T + 200, T + 300),
      ],
    } as unknown as ChatMessage;
    const { container } = render(
      React.createElement(MessageItem, { message: liveTurn }),
    );
    // The group NEVER says Working/Worked — its label stays "Ran …".
    const group = container.querySelector("[data-tool-run-timeline]")!;
    expect(group).toBeTruthy();
    expect(group.textContent ?? "").toContain("Ran 2 tools");
    expect(group.textContent ?? "").not.toContain("Working");
    // The message-level bar carries the live narration instead.
    const header = container.querySelector("[data-worked-process]")!;
    expect(header.getAttribute("data-worked-live")).toBe("true");
    cleanup();
  });

  it("approval gate PINS the group open — the fold click cannot hide the card", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: approvalMsg }),
    );
    const group = container.querySelector("[data-tool-run-timeline]")!;
    expect(group).toBeTruthy();
    // The group is force-open while the interactive approval card is up.
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBeGreaterThan(0);
    cleanup();
  });

  it("zero-generation window: no timeline, no 'Thinking' — only the quiet Working status line", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: emptyStreamingMsg }),
    );
    expect(groupCount(container)).toBe(0);
    expect(workedHeaders(container).length).toBe(0);
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(0);
    expect(container.textContent ?? "").not.toContain("Thinking");
    const status = container.querySelector('[role="status"]');
    expect(status).toBeTruthy();
    expect(status!.textContent).toContain("Working");
    cleanup();
  });

  it("thinking bar renders BEFORE the group at its generated position and stays independent", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    await waitFor(() => {
      expect(container.querySelector("[data-thinking-bar]")).toBeTruthy();
    });
    const all = container.textContent ?? "";
    // Worked bar → thinking bar → inline group → answer, in order (the
    // settled bar reads in past tense — "Thought for Ns").
    expect(all.indexOf("Worked")).toBeGreaterThanOrEqual(0);
    expect(all.indexOf("Thought for")).toBeGreaterThan(all.indexOf("Worked"));
    expect(all.indexOf("Ran 2 tools")).toBeGreaterThan(all.indexOf("Thought for"));
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(all.indexOf("Ran 2 tools"));
    cleanup();
  });
});

describe("TECHNICAL Tool UI — flat chronological cards (PRD1 Part H)", () => {
  beforeEach(() => {
    useToolDisplayStore.getState().setMode("technical");
  });

  it("every execution keeps its detailed individual card inline, in order — ONE Worked bar", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: interleavedMsg }),
    );
    // No grouped timeline in technical mode — individual cards, INLINE.
    expect(groupCount(container)).toBe(0);
    const cards = container.querySelectorAll('[data-slot="tool-call"]');
    expect(cards.length).toBe(4);
    // Chronology: card, card, narration, card, card, answer — the
    // narration renders BETWEEN the cards at its exact position.
    const all = container.textContent ?? "";
    const iSearch = all.indexOf("weather");
    const iMid = all.indexOf("Let me also read");
    const iFetch = all.indexOf("example.com");
    expect(iSearch).toBeGreaterThanOrEqual(0);
    expect(iMid).toBeGreaterThan(iSearch);
    expect(iFetch).toBeGreaterThan(iMid);
    // ONE message-level Worked bar (never per-run in technical either).
    expect(workedHeaders(container).length).toBe(1);
    expect(workedHeaders(container)[0]!.textContent ?? "").toContain("4 actions");
    cleanup();
  });

  it("the thinking bar + cards + answer render in strict generation order", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: thinkBetweenMsg }),
    );
    await waitFor(() => {
      expect(container.querySelector("[data-thinking-bar]")).toBeTruthy();
    });
    const cards = container.querySelectorAll('[data-slot="tool-call"]');
    expect(cards.length).toBe(3);
    const all = container.textContent ?? "";
    expect(all.indexOf("Reasoned")).toBeGreaterThan(all.indexOf("weather"));
    expect(all.indexOf("example.com")).toBeGreaterThan(all.indexOf("Reasoned"));
    cleanup();
  });
});

describe("all-text turn (no activity): every text renders — no vanishing rows", () => {
  beforeEach(() => {
    useToolDisplayStore.getState().setMode("simple");
  });

  it("renders the single text — no timeline, no Worked bar", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: pureTextMsg }),
    );
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Just an answer.");
    });
    expect(groupCount(container)).toBe(0);
    expect(workedHeaders(container).length).toBe(0);
    cleanup();
  });
});

describe("Assistant footer — timer + actions (user directive 2026-11-27)", () => {
  const actionRow = (container: HTMLElement) =>
    container.querySelector('[data-slot="message-actions"]');

  beforeEach(() => {
    cleanup();
    useToolDisplayStore.getState().setMode("technical");
    useActivityBarStore.getState().closeAll();
  });

  it("settled turn: the footer shows the timer chip + all five actions", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    const row = actionRow(container)!;
    expect(row).toBeTruthy();
    // The timer chip renders the turn's duration (stamps → 3s).
    const chip = row.querySelector('[data-slot="message-duration"]')!;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toContain("3s");
    // All five actions present on a settled reply.
    expect(row.querySelector('[aria-label="Copy response"]')).toBeTruthy();
    expect(row.querySelector('[aria-label="Mark response helpful"]')).toBeTruthy();
    expect(row.querySelector('[aria-label="Mark response unhelpful"]')).toBeTruthy();
    expect(row.querySelector('[aria-label="Regenerate response"]')).toBeTruthy();
    expect(row.querySelector('[aria-label="More response actions"]')).toBeTruthy();
    cleanup();
  });

  it("live turn: the footer row is HIDDEN — nothing renders until the AI is done or stopped", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: streamingMsg }),
    );
    expect(actionRow(container)).toBeNull();
    expect(container.querySelector('[aria-label="Copy response"]')).toBeNull();
    expect(container.querySelector('[aria-label="Mark response helpful"]')).toBeNull();
    expect(container.querySelector('[aria-label="More response actions"]')).toBeNull();
    expect(container.querySelector('[data-slot="message-duration"]')).toBeNull();
    cleanup();
  });

  it("stopped turn (settled, not streaming): the footer row renders with all five actions", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    const row = actionRow(container)!;
    expect(row).toBeTruthy();
    expect(row.querySelector('[aria-label="Regenerate response"]')).toBeTruthy();
    cleanup();
  });

  it("three-dots menu: opens on click and closes on Escape", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    const more = container.querySelector('[aria-label="More response actions"]')!;
    expect(more).toBeTruthy();
    fireEvent.click(more);
    const menu = container.querySelector('[role="menu"]')!;
    expect(menu).toBeTruthy();
    expect(menu.textContent).toContain("Quote reply");
    expect(menu.textContent).toContain("Copy as Markdown");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    cleanup();
  });

  it("dislike opens the optional comment dialog; submit persists the rating", async () => {
    const { useAuthStore } = await import("@/stores");
    useAuthStore.setState({ user: { id: "test-user" } as never });
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    const down = container.querySelector('[aria-label="Mark response unhelpful"]')!;
    expect(down).toBeTruthy();
    fireEvent.click(down);
    const dialog = await waitFor(() => {
      const el = document.querySelector('[role="dialog"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(dialog.textContent).toContain("What went wrong?");
    const submit = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Submit",
    )!;
    expect(submit).toBeTruthy();
    fireEvent.click(submit);
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
    const downAfter = container.querySelector('[aria-label="Mark response unhelpful"]')!;
    expect(downAfter.getAttribute("aria-pressed")).toBe("true");
    cleanup();
  });
});
