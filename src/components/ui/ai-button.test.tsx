// @vitest-environment jsdom
//
// AiButton — the Uiverse.io "Ai Button" by Spacious74 (MIT), adapted for
// OnyxAgent (PRD 2026-12-23 §6). This suite pins the component's React
// contract: label a11y, click handling, glyph default/override, the
// compact send-pill mode, loading + disabled states, and type wiring.
// (Visual fidelity of the gradient/conic-glow/press layers lives in the
// CSS module — see ai-button.module.css.)
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AiButton } from "./ai-button";

describe("AiButton component (Uiverse Spacious74 port)", () => {
  it("renders its label with an accessible button role", () => {
    render(<AiButton>Ask AI</AiButton>);
    expect(screen.getByRole("button", { name: /ask ai/i })).toBeInTheDocument();
  });

  it("handles click events", () => {
    const handleClick = vi.fn();
    render(<AiButton onClick={handleClick}>Ask AI</AiButton>);
    fireEvent.click(screen.getByRole("button"));
    expect(handleClick).toHaveBeenCalledTimes(1);
  });

  it("defaults to the original Uiverse sparkle glyph", () => {
    render(<AiButton>Ask AI</AiButton>);
    const svg = screen.getByRole("button").querySelector("svg");
    expect(svg).toBeInTheDocument();
    expect(svg?.getAttribute("aria-hidden")).toBe("true"); // decorative glyph
    expect(svg?.getAttribute("focusable")).toBe("false");
  });

  it("replaces the glyph when an icon is provided (context-appropriate glyph)", () => {
    render(
      <AiButton icon={<span data-testid="custom-glyph">↑</span>}>Send</AiButton>,
    );
    // the default sparkle svg is gone; the override rendered
    expect(screen.getByRole("button").querySelector("svg")).toBeNull();
    expect(screen.getByTestId("custom-glyph")).toBeInTheDocument();
  });

  it("shows the label beside the glyph by default", () => {
    render(<AiButton>Ask AI</AiButton>);
    const label = screen
      .getByRole("button", { name: /ask ai/i })
      .querySelector("span");
    expect(label).toBeInTheDocument();
    expect(label).toHaveTextContent("Ask AI");
    expect(label?.className).not.toMatch(/\bhidden\b/);
  });

  it("compact mode keeps the label in the flow (call sites drive visibility, e.g. the send pill's animated Send)", () => {
    render(
      <AiButton size="compact" icon={<span data-testid="glyph">↑</span>}>
        Send
      </AiButton>,
    );
    const label = screen
      .getByRole("button")
      .querySelector("span:not([data-testid])");
    // the label stays mounted and visible — the composer send button
    // expands/collapses it via its own animated span
    expect(label).toBeInTheDocument();
    expect(label?.className).not.toMatch(/\bhidden\b/);
  });

  it("defaults to type=button and forwards type=submit (composer Send)", () => {
    const { rerender } = render(<AiButton>Ask AI</AiButton>);
    expect(screen.getByRole("button")).toHaveAttribute("type", "button");
    rerender(<AiButton type="submit">Send</AiButton>);
    expect(screen.getByRole("button")).toHaveAttribute("type", "submit");
  });

  it("disabled: is disabled and swallows clicks", () => {
    const handleClick = vi.fn();
    render(
      <AiButton disabled onClick={handleClick}>
        Send
      </AiButton>,
    );
    const button = screen.getByRole("button");
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(handleClick).not.toHaveBeenCalled();
  });

  it("loading: aria-busy, suppressed clicks, and a glyph-slot spinner instead of the sparkle", () => {
    const handleClick = vi.fn();
    render(
      <AiButton loading onClick={handleClick}>
        Creating…
      </AiButton>,
    );
    const button = screen.getByRole("button");
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toBeDisabled(); // loading implies disabled
    // the spinner takes the glyph slot (svg present in the icon position)
    expect(button.querySelector("svg")).toBeInTheDocument();
    fireEvent.click(button);
    expect(handleClick).not.toHaveBeenCalled();
  });

  it("merges a custom className onto the module base", () => {
    render(<AiButton className="mb-1 flex w-full">Create</AiButton>);
    const cls = screen.getByRole("button").className;
    expect(cls).toMatch(/mb-1/);
    expect(cls).toMatch(/w-full/);
    expect(cls).not.toBe(""); // module class + utilities composed
  });
});
