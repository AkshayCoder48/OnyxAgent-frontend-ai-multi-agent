/**
 * createStallDetector — the sustained-stall detector behind the adoption
 * loop's honest stuck-run landing (V2 continuation fix). A hung runner
 * keeps its heartbeat fresh forever; only its last_progress_at freezing
 * across polls is stall evidence. PROGRESS-UNKNOWN never counts.
 *
 * Clock semantics: the frozen window opens at the SECOND sighting of the
 * same progress value (the first is just the initial sample), so with a
 * 400ms tick and 1000ms grace the FIFTH consecutive frozen poll trips.
 */
import { describe, expect, it } from "vitest";
import { createStallDetector } from "@/lib/agent/detached-run";

const GRACE = 1000;

describe("createStallDetector", () => {
  it("a run whose progress keeps advancing NEVER stalls", () => {
    const stalled = createStallDetector(GRACE);
    let t = 0;
    const tick = (p: number | null) => stalled(p, (t += 400));
    for (let i = 0; i < 12; i++) expect(tick(100 + i)).toBe(false);
  });

  it("progress frozen across polls past the grace window stalls", () => {
    const stalled = createStallDetector(GRACE);
    let t = 0;
    const tick = (p: number | null) => stalled(p, (t += 400));
    expect(tick(500)).toBe(false); // first sample — not evidence
    expect(tick(500)).toBe(false); // frozen window opens here (t=800)
    expect(tick(500)).toBe(false); // 400ms frozen
    expect(tick(500)).toBe(false); // 800ms frozen
    expect(tick(500)).toBe(true); // 1200ms frozen — PAST grace: honest stall
  });

  it("stall evidence RESETS the moment progress advances again", () => {
    const stalled = createStallDetector(GRACE);
    let t = 0;
    const tick = (p: number | null) => stalled(p, (t += 400));
    tick(500);
    tick(500);
    tick(500); // frozen 400ms — under grace
    expect(tick(501)).toBe(false); // the run resumed — window resets
    expect(tick(501)).toBe(false); // frozen window re-opens
    expect(tick(501)).toBe(false); // 400ms
    expect(tick(501)).toBe(false); // 800ms
    expect(tick(501)).toBe(true); // a SECOND frozen window also trips
  });

  it("PROGRESS-UNKNOWN (null / undefined / legacy lane) never accumulates evidence", () => {
    const stalled = createStallDetector(GRACE);
    let t = 0;
    const tick = (p: number | null | undefined) => stalled(p, (t += 400));
    for (let i = 0; i < 10; i++) expect(tick(null)).toBe(false);
    for (let i = 0; i < 10; i++) expect(tick(undefined)).toBe(false);
    // A paused-sandbox sequence: progress seen, then unknown (mid-resume),
    // then progress seen again — never a stall.
    expect(tick(900)).toBe(false);
    expect(tick(null)).toBe(false);
    expect(tick(901)).toBe(false);
  });

  it("the FIRST poll after adoption (no prior sample) is never stall evidence", () => {
    const stalled = createStallDetector(GRACE);
    expect(stalled(500, 12345)).toBe(false);
  });
});
