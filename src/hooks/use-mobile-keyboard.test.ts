import { describe, it, expect } from "vitest";
import {
  computeKeyboardMetrics,
  shouldClearFocusOnViewportRestore,
  FOCUS_OPEN_GRACE_MS,
} from "./use-mobile-keyboard";

describe("computeKeyboardMetrics", () => {
  it("ignores small chrome/address-bar changes (<= 100px)", () => {
    expect(
      computeKeyboardMetrics({ innerHeight: 844, viewportHeight: 790, viewportOffsetTop: 0 }),
    ).toEqual({ keyboardOffset: 0, viewportShrunk: false });
  });

  it("returns keyboard offset when visual viewport shrinks for overlay mobile keyboard", () => {
    expect(
      computeKeyboardMetrics({ innerHeight: 844, viewportHeight: 520, viewportOffsetTop: 0 }),
    ).toEqual({ keyboardOffset: 324, viewportShrunk: true });
  });

  it("accounts for visualViewport.offsetTop on iOS scroll", () => {
    expect(
      computeKeyboardMetrics({ innerHeight: 844, viewportHeight: 500, viewportOffsetTop: 24 }),
    ).toEqual({ keyboardOffset: 320, viewportShrunk: true });
  });

  it("detects Android adjustResize keyboard without double-lifting when innerHeight shrinks with visualViewport", () => {
    // Frame 1 on Android tap: visualViewport shrinks before innerHeight
    expect(
      computeKeyboardMetrics({
        innerHeight: 844,
        viewportHeight: 500,
        viewportOffsetTop: 0,
        baselineHeight: 844,
      }),
    ).toEqual({ keyboardOffset: 344, viewportShrunk: true });

    // Frame 2 on Android adjustResize: innerHeight catches up to 500px!
    // Previously viewportShrunk flipped to false and triggered active.blur() -> auto-close!
    expect(
      computeKeyboardMetrics({
        innerHeight: 500,
        viewportHeight: 500,
        viewportOffsetTop: 0,
        baselineHeight: 844,
      }),
    ).toEqual({ keyboardOffset: 0, viewportShrunk: true });
  });

  it("recognizes genuine keyboard dismissal once viewport returns to baseline height", () => {
    expect(
      computeKeyboardMetrics({
        innerHeight: 844,
        viewportHeight: 844,
        viewportOffsetTop: 0,
        baselineHeight: 844,
      }),
    ).toEqual({ keyboardOffset: 0, viewportShrunk: false });
  });
});

describe("shouldClearFocusOnViewportRestore (mobile prompt auto-close regression)", () => {
  it("never clears focus during the focus-opening grace window (floating-window / Android tap bounce)", () => {
    expect(
      shouldClearFocusOnViewportRestore({
        wasShrunk: true,
        nowShrunk: false,
        msSinceFocusIn: 120,
        activeElementInsideComposer: false,
      }),
    ).toBe(false);
    expect(
      shouldClearFocusOnViewportRestore({
        wasShrunk: true,
        nowShrunk: false,
        msSinceFocusIn: FOCUS_OPEN_GRACE_MS - 1,
        activeElementInsideComposer: false,
      }),
    ).toBe(false);
  });

  it("never clears focus while activeElement is still inside the prompt composer", () => {
    expect(
      shouldClearFocusOnViewportRestore({
        wasShrunk: true,
        nowShrunk: false,
        msSinceFocusIn: 5000,
        activeElementInsideComposer: true,
      }),
    ).toBe(false);
  });

  it("clears expanded keyboard state cleanly only after grace window when focus has genuinely left", () => {
    expect(
      shouldClearFocusOnViewportRestore({
        wasShrunk: true,
        nowShrunk: false,
        msSinceFocusIn: FOCUS_OPEN_GRACE_MS + 100,
        activeElementInsideComposer: false,
      }),
    ).toBe(true);
  });
});
