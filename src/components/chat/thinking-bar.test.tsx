// @vitest-environment jsdom
// ThinkingBar — the thin collapsible thinking/reasoning bar (MASTER PRD
// Part 4 + user directive 2026-12-19): live "Thinking…" shimmer vs.
// settled "Thought for Ns" state change (never a raw text preview, never
// a "· Ns" tail), expand/collapse, independent bars per event, and
// in-place updates for a growing run.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { ThinkingBar } from "./thinking-bar";

describe("ThinkingBar (MASTER PRD Part 4 + 2026-12-19)", () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
  afterEach(() => cleanup());

  it("settled: the state CHANGES to 'Thought for Ns' — no raw text preview (2026-12-19)", () => {
    const { container } = render(
      React.createElement(ThinkingBar, {
        partId: "p1",
        text: "Planning the implementation carefully. Then I will verify the files.",
        variant: "thinking",
        isStreaming: false,
        startedAt: 1000,
        endedAt: 1012,
      }),
    );
    const bar = container.querySelector("[data-thinking-bar='p1']")!;
    expect(bar).toBeTruthy();
    const text = bar.textContent ?? "";
    // Past-tense state + honest duration — the state change the user asked for.
    expect(text).toContain("Thought for 12s");
    // NEVER the raw thinking text preview in the collapsed bar.
    expect(text).not.toContain("Planning the implementation carefully");
    // And never the old "Thinking · … · 12s" shape.
    expect(text).not.toMatch(/Thinking ·/);
    expect(text).not.toMatch(/· 12s/);
    // Collapsed by default; no expanded content mounted.
    expect(bar.textContent ?? "").not.toContain("Then I will verify");
    expect(bar.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("settled under 1s → 'Thought for a second' (user directive 2026-12-20 — never a bare 'Thought')", () => {
    const renderBar = (startedAt?: number, endedAt?: number) => {
      const { container } = render(
        React.createElement(ThinkingBar, {
          partId: "p-quick",
          text: "Brief pause. Checking one thing.",
          variant: "thinking",
          isStreaming: false,
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
        }),
      );
      return container.querySelector("[data-thinking-bar='p-quick']")!.textContent ?? "";
    };
    // 400ms — sub-second reads "for a second" (used to show bare "Thought").
    expect(renderBar(1000, 1000.4)).toBe("Thought for a second");
    // 999ms — still "for a second", not "for 1s".
    expect(renderBar(2000, 2000.999)).toBe("Thought for a second");
    // Missing stamps — honest bare past tense (no duration to claim).
    expect(renderBar()).toBe("Thought");
    // 1s exactly → the numeric form resumes (stamps are runner SECONDS:
    // 3.0 → 4.0 is one second of wall clock).
    expect(renderBar(3000, 3001)).toBe("Thought for 1s");
    // The reasoning variant gets the same treatment.
    const { container } = render(
      React.createElement(ThinkingBar, {
        partId: "p-quick-r",
        text: "Short reasoning burst.",
        variant: "reasoning",
        isStreaming: false,
        startedAt: 5000,
        endedAt: 5000.2,
      }),
    );
    expect(container.querySelector("[data-thinking-bar='p-quick-r']")!.textContent ?? "").toBe(
      "Reasoned for a second",
    );
  });

  it("expands on click to reveal the actual content; collapses again", async () => {
    const { container } = render(
      React.createElement(ThinkingBar, {
        partId: "p1",
        text: "Reviewing the available files. Determining which components need modification.",
        variant: "reasoning",
        isStreaming: false,
        startedAt: 1000,
        endedAt: 1005,
      }),
    );
    const header = container.querySelector("button")!;
    fireEvent.click(header);
    await waitFor(() => {
      expect(header.getAttribute("aria-expanded")).toBe("true");
    });
    await waitFor(() => {
      expect((container.textContent ?? "")).toContain("Determining which components");
    });
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    // The content unmounts when collapsed (lazy panel).
    await waitFor(() => {
      expect(container.textContent ?? "").not.toContain("Determining which components");
    });
  });

  it("live bar shows 'Thinking…' (shimmer); settles into 'Thought for Ns'", () => {
    const { container, rerender } = render(
      React.createElement(ThinkingBar, {
        partId: "p2",
        text: "Analyzing the results so far.",
        variant: "thinking",
        isStreaming: true,
        startedAt: 2000,
      }),
    );
    const live = container.textContent ?? "";
    expect(live).toContain("Thinking");
    // No duration noise while live, no fabricated summary.
    expect(live).not.toContain("Analyzing the results");
    expect(live).not.toContain("Thought");
    // The shimmer class marks the active label (native tw-shimmer).
    expect(container.querySelector(".shimmer")).toBeTruthy();
    // Settle: the shimmer disappears and the past-tense state appears.
    rerender(
      React.createElement(ThinkingBar, {
        partId: "p2",
        text: "Analyzing the results so far.",
        variant: "thinking",
        isStreaming: false,
        startedAt: 2000,
        endedAt: 2009,
      }),
    );
    const settled = container.textContent ?? "";
    expect(settled).toContain("Thought for 9s");
    expect(container.querySelector(".shimmer")).toBeNull();
  });

  it("multiple thinking events stay independent — one bar per part, no merging", () => {
    const { container } = render(
      React.createElement(React.Fragment, null, [
        React.createElement(ThinkingBar, {
          key: "a",
          partId: "pa",
          text: "Planning the change.",
          variant: "thinking",
          isStreaming: false,
          startedAt: 1,
          endedAt: 2,
        }),
        React.createElement(ThinkingBar, {
          key: "b",
          partId: "pb",
          text: "Verifying the implementation.",
          variant: "reasoning",
          isStreaming: false,
          startedAt: 3,
          endedAt: 8,
        }),
      ]),
    );
    const bars = container.querySelectorAll("[data-thinking-bar]");
    expect(bars.length).toBe(2);
    const a = bars[0]!.textContent ?? "";
    const b = bars[1]!.textContent ?? "";
    // Independent bars — each with its own past-tense state and duration.
    expect(a).toContain("Thought for 1s");
    expect(b).toContain("Reasoned for 5s");
    expect(a).not.toContain("Reasoned");
    expect(b).not.toContain("Thought for 1s");
  });

  it("an update to a growing run updates the SAME bar (no second bar)", () => {
    const { container, rerender } = render(
      React.createElement(ThinkingBar, {
        partId: "pc",
        text: "First sentence.",
        variant: "thinking",
        isStreaming: true,
      }),
    );
    rerender(
      React.createElement(ThinkingBar, {
        partId: "pc",
        text: "First sentence. Second sentence arrives live.",
        variant: "thinking",
        isStreaming: true,
      }),
    );
    expect(container.querySelectorAll("[data-thinking-bar]").length).toBe(1);
  });

  it("renders nothing for empty content (never fabricates thinking)", () => {
    const { container } = render(
      React.createElement(ThinkingBar, {
        partId: "pd",
        text: "   ",
        variant: "thinking",
        isStreaming: true,
      }),
    );
    expect(container.querySelector("[data-thinking-bar]")).toBeNull();
  });

  it("long durations format compactly (1m 04s style, tabular)", () => {
    const { container } = render(
      React.createElement(ThinkingBar, {
        partId: "pf",
        text: "A long thinking run that took over a minute of wall time.",
        variant: "thinking",
        isStreaming: false,
        startedAt: 0,
        endedAt: 64,
      }),
    );
    const bar = container.querySelector("[data-thinking-bar='pf']")!;
    expect(bar.textContent ?? "").toContain("Thought for 1m 04s");
  });
});
