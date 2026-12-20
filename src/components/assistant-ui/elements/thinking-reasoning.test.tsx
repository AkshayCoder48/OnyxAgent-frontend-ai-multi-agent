// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import React from "react";
import { ThinkingReasoning } from "./thinking-reasoning";

describe("ThinkingReasoning collapsed default", () => {
  beforeEach(() => {
    cleanup();
  });

  it("starts collapsed while streaming and expands/collapses on click", () => {
    render(
      React.createElement(ThinkingReasoning, {
        sentences: ["Checking workspace files first."],
        phase: "thinking",
        elapsedSeconds: 3,
      }),
    );

    const toggle = screen.getByRole("button", { name: "Toggle thought" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/Checking workspace files/)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("region", { name: "Thinking…" })).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "Thinking…" })).toBeNull();
  });

  it("starts collapsed when done and toggles open on click", () => {
    render(
      React.createElement(ThinkingReasoning, {
        sentences: ["Verified tool schema parity."],
        phase: "done",
        elapsedSeconds: 8,
      }),
    );

    const toggle = screen.getByRole("button", { name: "Toggle thought" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Thought for 8s");
    expect(screen.queryByRole("region", { name: "Thinking…" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("region", { name: "Thinking…" }).textContent).toContain(
      "Verified tool schema parity.",
    );
  });
});
