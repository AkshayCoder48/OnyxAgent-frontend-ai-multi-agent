// @vitest-environment jsdom
// ThinkingBar — the thin collapsible thinking/reasoning bar (MASTER PRD
// Part 4): collapsed summary, expand/collapse, live "Thinking · Working"
// shimmer vs. fully static settled bar, independent bars per event, and
// in-place updates for a growing run.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { ThinkingBar } from "./thinking-bar";

describe("ThinkingBar (MASTER PRD Part 4)", () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
  afterEach(() => cleanup());

  it("collapsed (settled): shows 'Thinking · <first-sentence summary>' with duration", () => {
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
    expect(text).toContain("Thinking");
    expect(text).toContain("Planning the implementation carefully");
    expect(text).toContain("12s");
    // Collapsed by default; no expanded content mounted.
    expect(bar.textContent ?? "").not.toContain("Then I will verify");
    expect(bar.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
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

  it("live bar shows 'Thinking · Working' (shimmer label); settles into the static summary", () => {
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
    expect(live).toContain("Working");
    // No duration noise while live, no fabricated summary.
    expect(live).not.toContain("Analyzing the results");
    // The shimmer class marks the active label (native tw-shimmer).
    expect(container.querySelector(".shimmer")).toBeTruthy();
    // Settle: the shimmer disappears and the real summary appears.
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
    expect(settled).toContain("Analyzing the results so far");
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
          variant: "thinking",
          isStreaming: false,
          startedAt: 3,
          endedAt: 4,
        }),
      ]),
    );
    const bars = container.querySelectorAll("[data-thinking-bar]");
    expect(bars.length).toBe(2);
    const a = bars[0]!.textContent ?? "";
    const b = bars[1]!.textContent ?? "";
    expect(a).toContain("Planning the change");
    expect(a).not.toContain("Verifying");
    expect(b).toContain("Verifying the implementation");
    expect(b).not.toContain("Planning");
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

  it("truncates very long summaries with an ellipsis", () => {
    const long = "This is an extremely long thinking sentence that goes on and on and should be summarized much shorter in the collapsed bar header label.";
    const { container } = render(
      React.createElement(ThinkingBar, {
        partId: "pe",
        text: long,
        variant: "thinking",
        isStreaming: false,
        startedAt: 1,
        endedAt: 3,
      }),
    );
    const label = (container.querySelector("button")!.textContent ?? "").trim();
    expect(label.length).toBeLessThan(long.length);
    expect(label).toContain("…");
  });
});
