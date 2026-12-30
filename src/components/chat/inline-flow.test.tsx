// @vitest-environment jsdom
// DOM probe: the MESSAGE-LEVEL PROCESS DISCLOSURE — the round-3 contract
// (user directive 2026-12-19):
//
//   1. ONE "Worked Xm Xs, N actions" bar per message. COLLAPSED (the
//      settled default) ONLY the bar + the trailing ANSWER text render —
//      narration texts, thinking bars and tool groups ALL live inside
//      the fold ("not showing all the normal text thinking tool calls").
//   2. LIVE turns auto-open the fold (the process narrates itself while
//      the agent works); settling auto-collapses back to the summary.
//   3. A LONE tool call renders as ITSELF — the self-collapsible
//      ToolCallCard row (its own disclosure shows the ARGUMENTS), never
//      a "Ran …" group bar, never a duplicate second card.
//   4. Runs of ≥ 2 consecutive calls keep "Ran N …" ToolTimeline groups.
//   5. User rows always render their text (regression: the legacy content
//      gate once excluded user messages entirely — blank user bubbles).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { MessageItem } from "./message-item";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { useActivityBarStore } from "@/stores/activity-bar-store";
import { useActivityExpansionStore } from "@/stores/activity-expansion-store";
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
// visible — no fold may hide it.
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
// text arrives BETWEEN two tool RUNS. The narration is PROCESS (inside the
// fold); only the final answer renders outside.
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

// A settled message with a LONE tool call + answer (the single-call shape).
const singleToolMsg = {
  ...settledMsg,
  id: "m-single",
  content: "",
  parts: [
    toolPart("p-t1", "read_file", { path: "report.md" }, "completed", T + 100, T + 200),
    { id: "p-text", type: "text", content: "Done.", roundStartedAt: T + 300 },
  ],
} as unknown as ChatMessage;

// A plain USER row (no parts) — must render its text.
const userMsg = {
  id: "u1",
  role: "user",
  content: "Hello there",
  isStreaming: false,
  createdAt: new Date().toISOString(),
  conversationId: "c1",
} as unknown as ChatMessage;

const groups = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-tool-run-timeline]"));
const groupCount = (container: HTMLElement) => groups(container).length;
const toolCards = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-slot="tool-call"]'));

/** The ONE message-level "Worked Xm Xs, N actions" bar (user directive
 *  2026-12-19: a single Worked bar per message — never per process run). */
const workedHeaders = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-worked-process]"));

/** The bar's toggle row (role=button). */
const workedRow = (container: HTMLElement): HTMLElement | null =>
  workedHeaders(container)[0]?.querySelector<HTMLElement>("[role='button']") ?? null;

/** Expand the message-level WorkedProcess disclosure (the whole process). */
async function openWorked(container: HTMLElement): Promise<void> {
  const row = workedRow(container);
  if (row && row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);
  await waitFor(() => {
    expect(workedRow(container)?.getAttribute("aria-expanded")).toBe("true");
  });
}

/** Collapse the message-level disclosure again. */
async function closeWorked(container: HTMLElement): Promise<void> {
  const row = workedRow(container);
  if (row && row.getAttribute("aria-expanded") === "true") fireEvent.click(row);
  await waitFor(() => {
    expect(workedRow(container)?.getAttribute("aria-expanded")).toBe("false");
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
  // The ONE shared expansion machine (Critical PRD 2026-12-30 §5–§6) is
  // GLOBAL state — reset it between tests so fold intent never leaks
  // across cases (the same part ids are reused across fixtures).
  useActivityExpansionStore.getState().resetExpansion();
});

describe("SIMPLE Tool UI — the message-level process disclosure (2026-12-19 round 3)", () => {
  beforeEach(() => {
    useToolDisplayStore.getState().setMode("simple");
  });

  it("settled turn, COLLAPSED: only the Worked bar + the answer render — no narration, thinking or tools", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    // ONE message-level summary bar.
    expect(workedHeaders(container).length).toBe(1);
    const header = workedHeaders(container)[0]!;
    expect(header.textContent ?? "").toContain("Worked");
    expect(header.textContent ?? "").toContain("2 actions");
    // The final ANSWER is visible below the bar.
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Here is the answer.");
    });
    // THE FOLD: everything else is hidden until expanded — thinking text,
    // tool arguments, group labels, none of it renders.
    expect(container.textContent ?? "").not.toContain("Let me search.");
    expect(container.textContent ?? "").not.toContain("weather");
    expect(container.textContent ?? "").not.toContain("Ran");
    expect(groupCount(container)).toBe(0);
    expect(toolCards(container).length).toBe(0);
    // Expanding reveals the full chronological process (thinking bar +
    // tool group); collapsing hides it again.
    await openWorked(container);
    expect(container.querySelector("[data-thinking-bar]")).toBeTruthy();
    expect(groupCount(container)).toBe(1);
    await closeWorked(container);
    expect(groupCount(container)).toBe(0);
    expect(container.textContent ?? "").not.toContain("weather");
    // The answer stays visible either way.
    expect(container.textContent ?? "").toContain("Here is the answer.");
    cleanup();
  });

  it("expanded: the process renders in strict order — thinking bar → group → answer", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    await openWorked(container);
    const all = container.textContent ?? "";
    expect(all.indexOf("Worked")).toBeGreaterThanOrEqual(0);
    expect(all.indexOf("Thought for")).toBeGreaterThan(all.indexOf("Worked"));
    expect(all.indexOf("Ran 1 Web Search · Fetched 1 Page")).toBeGreaterThan(all.indexOf("Thought for"));
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(all.indexOf("Ran 1 Web Search · Fetched 1 Page"));
    cleanup();
  });

  it("groups carry 'Ran'-limited labels — 2 tools, 10 commands (never Working/Worked)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    await openWorked(container);
    expect(groupCount(container)).toBe(1);
    const group = groups(container)[0]!;
    expect(group.getAttribute("data-tool-run-count")).toBe("2");
    // web_search + web_fetch aggregate to REAL names (2026-12-19).
    expect(group.textContent ?? "").toContain("Ran 1 Web Search · Fetched 1 Page");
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
    await openWorked(ten.container);
    expect(groupCount(ten.container)).toBe(1);
    expect(
      ten.container.querySelector("[data-tool-run-timeline]")!.getAttribute("data-tool-run-count"),
    ).toBe("10");
    expect(ten.container.querySelector("[data-tool-run-timeline]")!.textContent ?? "").toContain(
      "Ran 10 Commands",
    );
    // All 10 executions are reachable on expand — no artificial cap (§7).
    await openGroup(ten.container);
    expect(
      ten.container.querySelectorAll("[data-tool-run-step]").length,
    ).toBe(10);
    cleanup();
  });

  it("a SINGLE tool call renders as ITSELF — one self-collapsible card, NO group bar, NO duplicate", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: singleToolMsg }),
    );
    // Collapsed: only the bar + the answer.
    expect(workedHeaders(container).length).toBe(1);
    expect(toolCards(container).length).toBe(0);
    expect(container.textContent ?? "").toContain("Done.");
    // Expand the process: the lone call renders as the ToolCallCard row
    // itself — marked single, WITHOUT any "Ran …" group bar.
    await openWorked(container);
    expect(groupCount(container)).toBe(1);
    const group = groups(container)[0]!;
    expect(group.getAttribute("data-tool-run-count")).toBe("1");
    expect(group.getAttribute("data-tool-run-single")).toBe("true");
    // THE DOUBLE-CARD FIX: exactly ONE presentation of the lone call.
    expect(toolCards(container).length).toBe(1);
    expect(group.textContent ?? "").not.toContain("Ran ");
    // The card itself is collapsible — expanding reveals the ARGUMENTS
    // (the user's directive: "make the tool call itself collapsible so we
    // can see the arguments").
    const cardRow = group.querySelector<HTMLElement>('[data-slot="tool-call"] [role="button"]');
    expect(cardRow).toBeTruthy();
    expect(group.textContent ?? "").not.toContain("Arguments");
    fireEvent.click(cardRow!);
    await waitFor(() => {
      expect(group.textContent ?? "").toContain("Arguments");
    });
    expect(group.textContent ?? "").toContain("report.md");
    cleanup();
  });

  it("tool → text → tool: ONE bar; the narration text lives INSIDE the fold (§6 Example B)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: interleavedMsg }),
    );
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Here is the answer.");
    });
    // ONE message-level bar summarizing ALL FOUR actions (not 2×2).
    expect(workedHeaders(container).length).toBe(1);
    expect(workedHeaders(container)[0]!.textContent ?? "").toContain("4 actions");
    // Collapsed: the narration is hidden with the rest of the process.
    expect(container.textContent ?? "").not.toContain("Let me also read");
    // Expanded: two groups with the narration BETWEEN them, then the
    // answer after everything (outside the fold).
    await openWorked(container);
    expect(groupCount(container)).toBe(2);
    const all = container.textContent ?? "";
    const iG1 = all.indexOf("Ran 2 Web Searches");
    const iMid = all.indexOf("Let me also read");
    const iG2 = all.indexOf("Fetched 1 Page · Ran 1 Command");
    expect(iG1).toBeGreaterThanOrEqual(0);
    expect(iMid).toBeGreaterThan(iG1);
    expect(iG2).toBeGreaterThan(iMid);
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(iG2);
    cleanup();
  });

  it("tool → thinking → tool: two inline groups with the collapsible thinking bar between them (§6 Example C)", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: thinkBetweenMsg }),
    );
    await openWorked(container);
    expect(container.querySelectorAll("[data-thinking-bar]").length).toBe(1);
    const reasoningBar = container.querySelector(
      "[data-thinking-variant='reasoning']",
    )!;
    expect(reasoningBar).toBeTruthy();
    // Thinking between tool runs SPLITS the groups — both inside the fold.
    expect(groupCount(container)).toBe(2);
    const all = container.textContent ?? "";
    expect(all.indexOf("Ran 2 Web Searches")).toBeGreaterThan(all.indexOf("3 actions"));
    expect(all.indexOf("Reasoned")).toBeGreaterThan(all.indexOf("Ran 2 Web Searches"));
    // The lone call AFTER the thinking is a self-collapsible single card.
    const second = groups(container)[1]!;
    expect(second.getAttribute("data-tool-run-single")).toBe("true");
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(all.indexOf("Reasoned"));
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
    // §5A AUTO-EXPANSION (Critical PRD 2026-12-30): a LIVE thinking run
    // AUTO-EXPANDS — the growing reasoning stream IS visible while it
    // streams. (The reveal is letter-paced, so wait for the text.)
    await waitFor(
      () => {
        expect(bar.textContent ?? "").toContain("Planning the implementation");
      },
      { timeout: 5000 },
    );
    // Manual collapse is honored (§5C) and the collapsed bar NEVER
    // previews raw thinking text in its label.
    const trigger = bar.querySelector("button")!;
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    });
    expect(bar.textContent ?? "").toContain("Thinking");
    expect(bar.textContent ?? "").not.toContain("Planning the implementation");
    cleanup();

    // Settled: the state CHANGES to past tense with the honest duration.
    const settled = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    await openWorked(settled.container);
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
    // LIVE: the disclosure auto-opens — the group shows both calls.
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
    // Settling auto-collapses the fold (round-3 contract)…
    await waitFor(() => {
      expect(groupCount(container)).toBe(0);
    });
    // …and expanding again shows the SAME two executions — never four.
    await openWorked(container);
    expect(groupCount(container)).toBe(1);
    expect(
      container.querySelector("[data-tool-run-timeline]")!.getAttribute("data-tool-run-count"),
    ).toBe("2");
    cleanup();
  });

  it("LIVE turns render the process expanded with NO 'Working' orb bar (2026-12-30)", () => {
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
    // Auto-open: the process is visible WITHOUT any click.
    expect(groupCount(container)).toBe(1);
    // The group NEVER says Working/Worked — real aggregated names.
    const group = container.querySelector("[data-tool-run-timeline]")!;
    expect(group.textContent ?? "").toContain("Running 2 Web Searches");
    expect(group.textContent ?? "").not.toContain("Worked");
    // 2026-12-30 (user directive: "remove that orb and working bar"): a
    // LIVE turn renders NO "Working…" header row at all — the body
    // streams expanded; the "Worked Xm Xs" summary row appears only
    // once the turn SETTLES. The wrapper keeps its data-worked-live flag.
    const header = container.querySelector("[data-worked-process]")!;
    expect(header.getAttribute("data-worked-live")).toBe("true");
    expect(container.querySelector('[data-worked-process] > [role="button"]')).toBeNull();
    expect(container.querySelector("[role='status']")).toBeNull();
    cleanup();
  });

  it("settling auto-collapses the fold back to the summary row", async () => {
    const live = {
      ...settledMsg,
      id: "m-settle",
      isStreaming: true,
      content: "",
      parts: [
        toolPart("p-t1", "web_search", { query: "weather" }, "completed", T + 100, T + 200),
        { id: "p-text", type: "text", content: "Answering now", roundStartedAt: T + 300 },
      ],
    } as unknown as ChatMessage;
    const { container, rerender } = render(
      React.createElement(MessageItem, { message: live }),
    );
    // Live: process + streaming answer visible. The answer reveals
    // LETTER BY LETTER (user PRD 2026-12-20 §10 — ANSWER_LETTER_PACING:
    // ~100ms/char base, ~1s worst-case lag) — the text assertions wait
    // for the paced reveal instead of expecting an instant dump.
    expect(groupCount(container)).toBe(1);
    await waitFor(
      () => expect(container.textContent ?? "").toContain("Answering now"),
      { timeout: 3000 },
    );
    // The turn settles: the fold collapses to the summary row, the answer
    // stays (the finish pace drains the reveal — never a dump).
    const settled = { ...live, isStreaming: false } as unknown as ChatMessage;
    rerender(React.createElement(MessageItem, { message: settled }));
    await waitFor(() => {
      expect(groupCount(container)).toBe(0);
    });
    await waitFor(
      () => expect(container.textContent ?? "").toContain("Answering now"),
      { timeout: 3000 },
    );
    expect(workedHeaders(container)[0]!.textContent ?? "").toContain("Worked");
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
    // The failed count rides the group bar; the step trace is the
    // inspectable detail layer on expand (2026-12-19).
    await openWorked(container);
    const group = container.querySelector("[data-tool-run-timeline]")!;
    expect(group.textContent ?? "").toContain("1 failed");
    await openGroup(container);
    expect(container.querySelectorAll("[data-tool-run-step]").length).toBeGreaterThan(0);
    cleanup();
  });

  it("approval gate PINS the fold open — the card is visible with no clicks", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: approvalMsg }),
    );
    // The disclosure is force-open while the interactive approval card
    // is up — the card must never hide behind the fold. (2026-12-30: a
    // live turn renders the process body DIRECTLY — the approval card is
    // visible with no header row, no clicks.)
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBeGreaterThan(0);
    // The LIVE branch renders NO "Worked …" summary header — the header
    // would be a DIRECT child of the worked-process wrapper. (Tool-card
    // rows inside the body also have role=button — the direct-child
    // selector excludes them.)
    expect(
      container.querySelector('[data-worked-process] > [role="button"]'),
    ).toBeNull();
    const wrap = container.querySelector("[data-worked-process]")!;
    expect(wrap.getAttribute("data-worked-live")).toBe("true");
    cleanup();
  });

  it("zero-generation window: no timeline, no 'Thinking', no 'Working' pill — the turn is quiet (2026-12-30)", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: emptyStreamingMsg }),
    );
    expect(groupCount(container)).toBe(0);
    expect(workedHeaders(container).length).toBe(0);
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(0);
    expect(container.textContent ?? "").not.toContain("Thinking");
    // 2026-12-30 (user directive: "remove that orb and working bar"):
    // the live "Working…" pill is REMOVED from the Modern/Activity tool
    // UIs — nothing renders until the first real content arrives.
    expect(container.querySelector('[role="status"]')).toBeNull();
    cleanup();
  });
});

describe("USER rows — the flat-content regression (2026-12-19 round 3)", () => {
  it("a plain user message renders its text (never a blank bubble)", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: userMsg }),
    );
    expect(container.textContent ?? "").toContain("Hello there");
    // No assistant chrome on a user row.
    expect(workedHeaders(container).length).toBe(0);
    expect(groupCount(container)).toBe(0);
    cleanup();
  });
});

describe("TECHNICAL Tool UI — cards inside the ONE fold (PRD1 Part H)", () => {
  beforeEach(() => {
    useToolDisplayStore.getState().setMode("technical");
  });

  it("collapsed: nothing but the bar + answer; expanded: individual cards inline, in order", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: interleavedMsg }),
    );
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Here is the answer.");
    });
    // Collapsed: zero cards render — everything is inside the fold.
    expect(toolCards(container).length).toBe(0);
    expect(container.textContent ?? "").not.toContain("Let me also read");
    // No grouped timeline in technical mode — individual cards.
    expect(groupCount(container)).toBe(0);
    // Expand the process: every execution keeps its detailed individual
    // card, in order, with the narration BETWEEN the cards at its exact
    // position.
    await openWorked(container);
    const cards = toolCards(container);
    expect(cards.length).toBe(4);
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
    await openWorked(container);
    const cards = toolCards(container);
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

// ── STATUS PILL — top placement while streaming (user bug 2026-12-19) ───
// The live "Working…" status pill was REMOVED from the Modern/Activity
// tool UIs (user directive 2026-12-30, screenshot IMG_20261230_103620:
// "remove that orb and working bar … make it visible in other tool but
// not in modern and activity tool ui") — liveness is narrated by the
// actual activity rows (the ThinkingBar's shimmer, the tool rows).
describe("STATUS PILL — removed from the chat tool flow (user directive 2026-12-30)", () => {
  it("text-only live turn: NO status pill renders — the streamed text itself is the signal", async () => {
    const textOnlyStreamingMsg = {
      id: "m-pill",
      role: "assistant",
      content: "",
      isStreaming: true,
      createdAt: new Date().toISOString(),
      conversationId: "c1",
      parts: [
        { id: "p-text", type: "text", content: "Streaming answer body", roundStartedAt: T + 500 },
      ],
    } as unknown as ChatMessage;
    const { container } = render(
      React.createElement(MessageItem, { message: textOnlyStreamingMsg }),
    );
    // The orb pill is GONE — no [role=status] element at all.
    expect(container.querySelector('[role="status"]')).toBeNull();
    // The answer reveals LETTER BY LETTER (user PRD 2026-12-20 §10 — the
    // single-letter streaming engine paces the reveal), so the exact-text
    // element appears once the reveal completes — never an instant dump.
    await waitFor(
      () => {
        const textEl = Array.from(
          container.querySelectorAll<HTMLElement>("div,span,p"),
        ).find((el) => el.textContent === "Streaming answer body");
        expect(textEl).toBeTruthy();
      },
      { timeout: 3000 },
    );
    cleanup();
  });

  it("settled pure-text turn: no pill lingers (nothing ran, nothing converts)", () => {
    const textOnlySettledMsg = {
      id: "m-pill-2",
      role: "assistant",
      content: "All done here.",
      isStreaming: false,
      createdAt: new Date().toISOString(),
      conversationId: "c1",
      parts: [
        { id: "p-text", type: "text", content: "All done here.", roundStartedAt: T + 500, roundEndedAt: T + 900 },
      ],
    } as unknown as ChatMessage;
    const { container } = render(
      React.createElement(MessageItem, { message: textOnlySettledMsg }),
    );
    expect(container.querySelector('[role="status"]')).toBeNull();
    cleanup();
  });
});
