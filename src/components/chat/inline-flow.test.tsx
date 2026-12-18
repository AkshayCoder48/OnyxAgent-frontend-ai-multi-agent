// @vitest-environment jsdom
// DOM probe: the Unified Activity Bar (PRD Part A) — ONE collapsible
// container per assistant response. Covers the user directives of
// 2026-11-23/24 on top of the PRD contract:
//
//   1. "remove the dot thinking … when ai haven't generated anything" —
//      a streaming turn with ZERO generated parts renders NOTHING (no
//      pulsing dot, no "Thinking" label); the UI appears with the first
//      real part.
//   2. "collapsing that thing while ai writing something is not working —
//      fix it" — the summary row toggles the fold AT ANY TIME, including
//      MID-STREAM; only the approval gate overrides the user's click.
//
// …and the 2026-11-27 directives:
//
//   3. the activity timeline starts COLLAPSED — the user enlarges to see
//      the process; no auto-open while live.
//   4. NO "Used N tools" while the turn is running — the count only joins
//      the settled "Worked …" summary.
//   5. the assistant footer carries the frozen total-time chip next to
//      copy/like/dislike — and the whole action row appears ONLY once the
//      turn settles (done or stopped; the 2026-11-27 follow-up directive
//      reversed the earlier same-day "pressable mid-stream" one).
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

// Settled multi-tool turn (the PRD's own worked example shape): thinking
// run → two completed tools → answer text. Stamps are EPOCH-MS (the
// summary's stamp normalizer treats sub-1e11 values as runner clock
// SECONDS and scales them — epoch-ms pass through untouched): first
// T+1000 → last T+4100 = 3.1s → "Worked 3s".
const T = 1_710_000_000_000;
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

// LIVE turn mid-write: one settled tool + the answer text streaming at
// the tail (caption "Writing · Used 1 tool").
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
  parts: [toolPart("p-t1", "run_terminal", { command: "rm -rf /tmp/probe" }, "awaiting_approval", T + 2600)],
} as unknown as ChatMessage;

// THE INTERLEAVE (user directive 2026-11-24): narration text arrives
// BETWEEN two tool calls — it must render INSIDE the bar, between the
// tool cards (its chronological position), NOT dumped after the bar at
// the message's total bottom.
const interleavedMsg = {
  ...settledMsg,
  id: "m5",
  content: "",
  parts: [
    toolPart("p-t1", "web_search", { query: "weather" }, "completed", T + 2600, T + 3200),
    { id: "p-mid", type: "text", content: "Let me also read a page about it.", roundStartedAt: T + 3300 },
    toolPart("p-t2", "web_fetch", { url: "https://example.com" }, "completed", T + 3400, T + 4100),
    { id: "p-text", type: "text", content: "Here is the answer.", roundStartedAt: T + 4200, roundEndedAt: T + 5000 },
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

const header = (container: HTMLElement) =>
  container.querySelector('[aria-label^="Activity —"]');
const _panel = (container: HTMLElement) =>
  container.querySelector(".activity-bar .mb-collapse");

// TECHNICAL MODE (PRD §18): the ActivityBar is the TECHNICAL Tool UI's
// presentation adapter — every test in this file pins the mode so the
// assertions target the detailed presentation (the Simple UI's minimal
// disclosure has its own suite in simple-activity.test.tsx).
beforeEach(() => {
  cleanup();
  useToolDisplayStore.getState().setMode("technical");
  useActivityBarStore.getState().closeAll();
});

describe("Unified Activity Bar (PRD Part A)", () => {
  it("settled tool turn: rests FOLDED on the Worked summary; one click expands the timeline", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    const text = container.textContent ?? "";
    // The dynamic settled summary (stamps → duration + tool units).
    expect(text).toContain("Worked 3s");
    expect(text).toContain("Used 2 tools");
    const h = header(container)!;
    expect(h).toBeTruthy();
    expect(h.getAttribute("aria-expanded")).toBe("false"); // auto-folded on settle
    // PERF: collapsed timeline rows are lazy-mounted (the instant panel
    // mounts ZERO hidden tool cards until expanded).
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(0);
    fireEvent.click(h);
    expect(h.getAttribute("aria-expanded")).toBe("true");
    // Expanding mounts the chronological timeline rows synchronously.
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(2);
    cleanup();
  });

  it("live turn: starts COLLAPSED; user expands manually; no tool count while live (user directive 2026-11-27)", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: streamingMsg }),
    );
    const h = header(container)!;
    expect(h).toBeTruthy();
    // Live caption narrates the tail (text streaming) — NO tool count
    // while the turn is live (the count only joins the settled summary).
    expect(h.getAttribute("aria-label")).toMatch(/Activity — Writing/);
    expect(h.getAttribute("aria-label")).not.toContain("Used 1 tool");
    // Starts FOLDED — the user enlarges to see the process…
    expect(h.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(0);
    // …the user's click expands it MID-STREAM…
    fireEvent.click(h);
    expect(h.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(1);
    // …and folds it again on the next click.
    fireEvent.click(h);
    expect(h.getAttribute("aria-expanded")).toBe("false");
    cleanup();
  });

  it("zero-generation window: no activity bar and no 'Thinking' — only the quiet Working status line (instant-feedback rule)", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: emptyStreamingMsg }),
    );
    // No activity bar, no "Thinking" reasoning UI, no tool rows — a turn
    // that has generated nothing yet shows only the quiet "Working" status
    // line (deriveAgentPhase's instant-feedback rule) until real content
    // arrives.
    expect(header(container)).toBeNull();
    expect(container.querySelector(".activity-bar")).toBeNull();
    expect(container.querySelectorAll('[data-slot="tool-call"]').length).toBe(0);
    expect(container.textContent ?? "").not.toContain("Thinking");
    const status = container.querySelector('[role="status"]');
    expect(status).toBeTruthy();
    expect(status!.textContent).toContain("Working");
    cleanup();
  });

  it("approval gate: an awaiting_approval tool PINS the timeline open — the fold click cannot hide it", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: approvalMsg }),
    );
    const h = header(container)!;
    expect(h).toBeTruthy();
    expect(h.getAttribute("aria-expanded")).toBe("true");
    // The approval surface (card, or its wait state before the gate
    // publishes) stays mounted — never folded behind the summary row.
    const approvalSurface = container.querySelector(
      '.activity-bar [data-slot="approval-card"], .activity-bar [role="status"]',
    );
    expect(approvalSurface).toBeTruthy();
    fireEvent.click(h); // pinned: the interactive card must not fold away
    expect(h.getAttribute("aria-expanded")).toBe("true");
    const after = container.querySelector(
      '.activity-bar [data-slot="approval-card"], .activity-bar [role="status"]',
    );
    expect(after).toBeTruthy();
    cleanup();
  });

  it("INTERLEAVE (user directive 2026-11-24): text between two tools renders INSIDE the bar, between the tool cards — never at the total bottom", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: interleavedMsg }),
    );
    // Expand the lazy-mounted activity bar to inspect its chronological rows.
    const h = header(container)!;
    expect(h).toBeTruthy();
    fireEvent.click(h);
    // MarkdownContent is next/dynamic (ssr:false) — wait for the chunk.
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Let me also read a page about it.");
    });
    // The bar exists and carries the narration text in its timeline.
    const bar = container.querySelector(".activity-bar")!;
    expect(bar).toBeTruthy();
    const barText = bar.textContent ?? "";
    expect(barText).toContain("Let me also read a page about it.");
    // Chronology INSIDE the bar: tool1 → interleaved text → tool2.
    // (TECHNICAL mode labels: the tool rows show their technical names.)
    const iSearch = barText.indexOf("Web Search");
    const iMid = barText.indexOf("Let me also read");
    const iFetch = barText.indexOf("Web Page");
    expect(iSearch).toBeGreaterThanOrEqual(0);
    expect(iMid).toBeGreaterThan(iSearch);
    expect(iFetch).toBeGreaterThan(iMid);
    // The interleaved text row is a SIBLING timeline row inside the bar
    // (a direct child of the stagger container), not nested in a card.
    const rows = bar.querySelectorAll(":scope > div");
    expect(Array.from(rows).length).toBeGreaterThan(1);
    // The terminal ANSWER ("Here is the answer.") renders AFTER the bar —
    // it is the answer, not tooling narration.
    const all = container.textContent ?? "";
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(all.indexOf("Web Page"));
    // And the interleaved text is NOT after the whole bar (the old bug:
    // dumped below the last tool at the message bottom).
    expect(all.indexOf("Let me also read")).toBeLessThan(all.indexOf("Web Page"));
    cleanup();
  });

  it("SIMPLE mode interleave (PRD Part B): the narration text renders in the NORMAL conversation flow — never inside the activity disclosure", async () => {
    useToolDisplayStore.getState().setMode("simple");
    const { container } = render(
      React.createElement(MessageItem, { message: interleavedMsg }),
    );
    // MarkdownContent is next/dynamic (ssr:false) — wait for the chunk.
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Let me also read a page about it.");
    });
    // Part B: the disclosure holds ONLY tool executions — the narration
    // text lives outside it, in the normal assistant flow.
    const disclosure = container.querySelector(".tool-activity-disclosure")!;
    expect(disclosure).toBeTruthy();
    expect(disclosure.textContent ?? "").not.toContain("Let me also read a page about it.");
    const all = container.textContent ?? "";
    // Narration order preserved: tool activity → narration → final answer.
    expect(all.indexOf("Let me also read")).toBeGreaterThan(0);
    expect(all.indexOf("Here is the answer.")).toBeGreaterThan(all.indexOf("Let me also read"));
    cleanup();
  });

  it("all-text turn (no activity): every text renders — no vanishing rows", async () => {
    const { container } = render(
      React.createElement(MessageItem, { message: pureTextMsg }),
    );
    await waitFor(() => {
      expect(container.textContent ?? "").toContain("Just an answer.");
    });
    expect(container.querySelector(".activity-bar")).toBeNull();
    cleanup();
  });
});

describe("Assistant footer — timer + pressable mid-stream (user directive 2026-11-27)", () => {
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

  it("live turn: the footer row is HIDDEN — nothing renders until the AI is done or stopped (follow-up directive)", () => {
    const { container } = render(
      React.createElement(MessageItem, { message: streamingMsg }),
    );
    // No action row, no buttons, no timer chip while the turn streams.
    expect(actionRow(container)).toBeNull();
    expect(container.querySelector('[aria-label="Copy response"]')).toBeNull();
    expect(container.querySelector('[aria-label="Mark response helpful"]')).toBeNull();
    expect(container.querySelector('[aria-label="More response actions"]')).toBeNull();
    expect(container.querySelector('[data-slot="message-duration"]')).toBeNull();
    cleanup();
  });

  it("stopped turn (settled, not streaming): the footer row renders with all five actions", () => {
    // A stopped/failed generation also un-hides the footer — "done OR
    // stopped" — settled simply means isStreaming flipped off.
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
    // Escape closes (keyboard discipline).
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    cleanup();
  });

  it("dislike opens the optional comment dialog; submit persists the rating", async () => {
    // A signed-in user: the local-first rating write needs one.
    const { useAuthStore } = await import("@/stores");
    useAuthStore.setState({ user: { id: "test-user" } as never });
    const { container } = render(
      React.createElement(MessageItem, { message: settledMsg }),
    );
    const down = container.querySelector('[aria-label="Mark response unhelpful"]')!;
    expect(down).toBeTruthy();
    fireEvent.click(down);
    // The dialog portals to document.body (Radix) — query the document,
    // not the render container.
    const dialog = await waitFor(() => {
      const el = document.querySelector('[role="dialog"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(dialog.textContent).toContain("What went wrong?");
    // Submit closes the dialog and presses the thumb.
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
