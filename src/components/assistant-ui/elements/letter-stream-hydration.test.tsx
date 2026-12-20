// @vitest-environment jsdom
/**
 * useWordTypewriter — the no-recap reattach rules (V2 continuation fix):
 *   · a settled message that GROWS (hydration replay reconstructing the
 *     original state) renders pass-through — the full text instantly, never
 *     a word-fade cascade over history;
 *   · the live-edge flip (settled → streaming, same identity) must NOT jump
 *     the reveal back — the hydrated base stays fully shown and only NEW
 *     words cascade;
 *   · the reveal never SHRINKS below what was already shown.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWordTypewriter } from "./letter-stream";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(initialText: string, identityKey: string) {
  return renderHook(
    ({ text, active }: { text: string; active: boolean }) =>
      useWordTypewriter(text, active, { identityKey }),
    { initialProps: { text: initialText, active: false } },
  );
}

describe("useWordTypewriter — hydration no-recap", () => {
  it("renders a settled mount pass-through (full text, no animation)", () => {
    const { result } = setup("one two three four", "k1");
    expect(result.current.text).toBe("one two three four");
    expect(result.current.animating).toBe(false);
  });

  it("a settled message that GROWS (the hydration replay) shows the full text INSTANTLY — no cascade over history", () => {
    const { result, rerender } = setup("one two", "k2");
    rerender({ text: "one two three four five six seven eight nine ten", active: false });
    expect(result.current.text).toBe(
      "one two three four five six seven eight nine ten",
    );
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    // Still full — a settled growth NEVER drains word-by-word (the recap).
    expect(result.current.text).toBe(
      "one two three four five six seven eight nine ten",
    );
  });

  it("the live-edge flip (settled → streaming) keeps the hydrated base fully shown — the reveal never jumps back to replay it", () => {
    const base = "one two three four five six seven eight nine ten eleven twelve";
    const { result, rerender } = setup("", "k3");
    // Hydration: reconstruct history while settled.
    rerender({ text: base, active: false });
    expect(result.current.text).toBe(base);
    // The live edge: the same identity flips to REAL streaming.
    rerender({ text: base, active: true });
    // The base must NOT shrink to a jump-ahead tail — that was the
    // timelapse: the whole history re-revealing from the mount-time seed.
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(result.current.text.length).toBeGreaterThanOrEqual(base.length);
    expect(result.current.text).toContain(base);
  });

  it("after the flip, only NEW words cascade — the reveal never shrinks", () => {
    const base = "one two three four five six seven eight";
    const { result, rerender } = setup("", "k4");
    rerender({ text: base, active: false });
    rerender({ text: base, active: true });
    expect(result.current.text).toContain(base); // the hydrated base holds
    // A new live word arrives.
    rerender({ text: `${base} nine`, active: true });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    // The base is NEVER lost (never shrinks below the hydrated base) and
    // the new word streams in behind it (the reveal advanced past the base).
    expect(result.current.text.startsWith(base)).toBe(true);
    expect(result.current.text.length).toBeGreaterThan(base.length);
  });
});
