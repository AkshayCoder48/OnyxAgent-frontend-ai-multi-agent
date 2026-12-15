import { describe, it, expect } from "vitest";
import { computeKeyboardMetrics } from "./use-mobile-keyboard";

describe("computeKeyboardMetrics", () => {
  it("ignores small chrome/address-bar changes (<= 100px)", () => {
    expect(
      computeKeyboardMetrics({ innerHeight: 844, viewportHeight: 790, viewportOffsetTop: 0 }),
    ).toEqual({ keyboardOffset: 0, viewportShrunk: false });
  });

  it("returns keyboard offset when visual viewport shrinks for mobile keyboard", () => {
    expect(
      computeKeyboardMetrics({ innerHeight: 844, viewportHeight: 520, viewportOffsetTop: 0 }),
    ).toEqual({ keyboardOffset: 324, viewportShrunk: true });
  });

  it("accounts for visualViewport.offsetTop on iOS scroll", () => {
    expect(
      computeKeyboardMetrics({ innerHeight: 844, viewportHeight: 500, viewportOffsetTop: 24 }),
    ).toEqual({ keyboardOffset: 320, viewportShrunk: true });
  });
});
