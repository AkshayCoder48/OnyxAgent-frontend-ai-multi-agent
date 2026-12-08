// @vitest-environment jsdom
/**
 * TurnPerf — the real-time latency instrumentation (PRD §9):
 *   • OFF by default: the emit wrapper is a pure passthrough and nothing
 *     ever logs.
 *   • ON via localStorage "onyx:perf": prep / per-round TTFT / tool
 *     counts are stamped, and exactly ONE summary line prints on the
 *     first terminal event (complete/error) — idempotent, never one per
 *     round, never surfaced in the UI.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TurnPerf, perfEnabled, resetPerfEnabledForTests } from "./turn-perf";

beforeEach(() => {
  localStorage.clear();
  resetPerfEnabledForTests();
  vi.restoreAllMocks();
});

afterEach(() => {
  localStorage.clear();
  resetPerfEnabledForTests();
});

describe("TurnPerf — disabled by default (zero overhead, zero output)", () => {
  it("the instrumented emit is the ORIGINAL function when disabled", () => {
    const seen: string[] = [];
    const emit = (e: { type: string }) => {
      seen.push(e.type);
      return 1;
    };
    const perf = new TurnPerf();
    const wrapped = perf.instrumented(emit);
    expect(wrapped({ type: "text_delta" })).toBe(1); // passthrough return
    expect(wrapped({ type: "complete" })).toBe(1);
    expect(seen).toEqual(["text_delta", "complete"]);
  });

  it("finish() on a disabled turn logs NOTHING", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    new TurnPerf().finish(true);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("TurnPerf — enabled via localStorage", () => {
  it("prints exactly ONE summary line, on the first terminal event", () => {
    localStorage.setItem("onyx:perf", "1");
    resetPerfEnabledForTests();
    expect(perfEnabled()).toBe(true);

    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const perf = new TurnPerf();
    const emit = perf.instrumented((_e: { type: string }) => undefined);

    perf.markContextReady();
    perf.roundStart();
    emit({ type: "text_delta" }); // first token of round 1
    emit({ type: "tool_call" });
    emit({ type: "tool_result" });
    emit({ type: "complete" });
    emit({ type: "error" }); // late duplicate terminal — must NOT print again

    expect(info).toHaveBeenCalledTimes(1);
    const line = String(info.mock.calls[0]![0]);
    expect(line).toContain("[onyx:perf] turn ok");
    expect(line).toContain("rounds 1");
    expect(line).toContain("tools 1→1");
    expect(line).toContain("prep ");
    expect(line).toContain("ttft ");
  });

  it("TTFT is stamped only ONCE per round (the first streamed delta)", () => {
    localStorage.setItem("onyx:perf", "1");
    resetPerfEnabledForTests();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const perf = new TurnPerf();
    const emit = perf.instrumented((_e: { type: string }) => undefined);
    perf.roundStart();
    emit({ type: "thinking_delta" }); // first token
    emit({ type: "text_delta" }); // later deltas — not first
    perf.roundEnd();
    perf.roundStart();
    emit({ type: "tool_call_delta" }); // round 2's first token
    perf.roundEnd();
    perf.finish(false);

    expect(info).toHaveBeenCalledTimes(1);
    const line = String(info.mock.calls[0]![0]);
    expect(line).toContain("rounds 2");
    expect(line).toContain("turn err");
  });

  it("an un-instrumented turn (no events) still finishes cleanly", () => {
    localStorage.setItem("onyx:perf", "1");
    resetPerfEnabledForTests();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const perf = new TurnPerf();
    perf.finish(true);
    const line = String(info.mock.calls[0]![0]);
    expect(line).toContain("rounds 0");
    expect(line).toContain("tools 0→0");
  });
});
