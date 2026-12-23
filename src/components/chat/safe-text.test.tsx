// @vitest-environment jsdom
/**
 * Safe tool-result rendering (React error #31 fix, PRD 2026-12-23 §1).
 *
 * The crash: a structured tool error `{ error: { code, type, tool, message,
 * executed } }` reached a `{r.error}` render site → "Minified React error
 * #31" → the whole message section died ("This section failed to load").
 *
 * The fix has three layers, all tested here:
 *   1. toSafeText — ANY value normalizes into a string React child.
 *   2. <SafeText> — the same normalization as a component.
 *   3. <ToolResultBoundary> — one crashed renderer degrades to a clean
 *      fallback; the rest of the section survives.
 */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import * as React from "react";

import { toSafeText, SafeText, ToolResultBoundary } from "./safe-text";

// The exact payload from the production crash report.
const CRASH_PAYLOAD = {
  error: {
    code: "INVALID_TOOL_NAME",
    type: "tool_error",
    tool: "run_python",
    message: "Tool call is missing a valid tool name. The call was NOT executed.",
    executed: false,
  },
};

describe("toSafeText", () => {
  it("renders the #31 crash payload as readable JSON, never an object", () => {
    const text = toSafeText(CRASH_PAYLOAD.error);
    expect(typeof text).toBe("string");
    expect(text).toContain("INVALID_TOOL_NAME");
    expect(text).toContain("executed");
    expect(text).toContain("NOT executed");
  });

  it("passes strings through; empty string falls back", () => {
    expect(toSafeText("stdout: ok")).toBe("stdout: ok");
    expect(toSafeText("", "fallback")).toBe("fallback");
  });

  it("null / undefined / null-ish objects fall back", () => {
    expect(toSafeText(null, "No output")).toBe("No output");
    expect(toSafeText(undefined, "No output")).toBe("No output");
    expect(toSafeText({}, "empty")).toBe("empty");
    expect(toSafeText([], "empty")).toBe("empty");
  });

  it("nested objects + arrays stringify without throwing", () => {
    const nested = { a: { b: [1, 2, { c: null }] }, d: [{ e: "x" }] };
    const text = toSafeText(nested);
    expect(typeof text).toBe("string");
    expect(text).toContain('"c": null');
  });

  it("Errors surface their message", () => {
    expect(toSafeText(new Error("KV_READ_FAILED: network"))).toContain("KV_READ_FAILED");
  });

  it("numbers / booleans / bigint / symbols become strings", () => {
    expect(toSafeText(42)).toBe("42");
    expect(toSafeText(false)).toBe("false");
    expect(toSafeText(10n)).toBe("10");
    expect(toSafeText(Symbol("x"))).toContain("x");
  });

  it("circular references never throw", () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => toSafeText(a)).not.toThrow();
    expect(toSafeText(a)).toContain("[Circular]");
  });
});

describe("<SafeText>", () => {
  it("renders a structured error object as text", () => {
    render(<SafeText value={CRASH_PAYLOAD.error} />);
    expect(screen.getByText(/INVALID_TOOL_NAME/)).toBeTruthy();
  });

  it("renders the fallback for nullish values", () => {
    const { container } = render(<SafeText value={null} fallback="Failed" />);
    expect(container.textContent).toBe("Failed");
  });
});

describe("<ToolResultBoundary>", () => {
  it("keeps the section alive when a renderer throws (the #31 guarantee)", () => {
    function ThrowingResult(): React.ReactElement {
      // Exactly the original crash: a raw object as a React child.
      return <div>{CRASH_PAYLOAD.error as unknown as React.ReactElement & object}</div>;
    }
    render(
      <ToolResultBoundary label="This tool result" detail={JSON.stringify(CRASH_PAYLOAD)}>
        <ThrowingResult />
      </ToolResultBoundary>,
    );
    // The fallback renders — the section did NOT die.
    expect(screen.getByText(/could not be displayed/i)).toBeTruthy();
    expect(screen.getByText(/INVALID_TOOL_NAME/)).toBeTruthy(); // raw payload preserved
  });

  it("renders children untouched when nothing throws", () => {
    render(
      <ToolResultBoundary label="This tool result" detail="x">
        <p>healthy renderer</p>
      </ToolResultBoundary>,
    );
    expect(screen.getByText("healthy renderer")).toBeTruthy();
  });

  it("recovers when the payload changes (streaming tool results swap)", async () => {
    const { rerender } = render(
      <ToolResultBoundary label="This tool result" detail="a">
        <ThrowingChild />
      </ToolResultBoundary>,
    );
    expect(screen.getByText(/could not be displayed/i)).toBeTruthy();
    // New payload → boundary resets → healthy content renders again.
    rerender(
      <ToolResultBoundary label="This tool result" detail="b">
        <p>recovered</p>
      </ToolResultBoundary>,
    );
    expect(await screen.findByText("recovered")).toBeTruthy();
  });
});

function ThrowingChild(): React.ReactElement {
  return <div>{CRASH_PAYLOAD.error as unknown as React.ReactElement & object}</div>;
}
