// @vitest-environment node
/**
 * COMPOSER CONTEXT PROJECTION — the meter bar's math.
 *
 * The projection must mirror what the runtime sends in manual mode: the
 * bounded recent window (HISTORY_WINDOW_MESSAGES) measured against the
 * SELECTED model's input budget, with the fixed system+tools weight either
 * measured (snapshot) or the baseline estimate. The `full` flag is what
 * blocks the composer's send.
 */
import { describe, it, expect } from "vitest";
import {
  projectContextUsage,
  FIXED_TOKENS_BASELINE,
} from "./context-usage";
import { HISTORY_WINDOW_MESSAGES } from "@/lib/agent/context/context-manager";

function msgs(count: number, charsPer: number, startId = 0) {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${startId + i}`,
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: "lorem ipsum dolor sit amet ".repeat(Math.ceil(charsPer / 27)),
    timestamp: new Date(2026, 0, 1, 0, i),
  }));
}

/** Build a history that projects to a target TOKEN count (latin text ≈ 1
 *  token / 3.5 chars). */
function msgsForTokens(targetTokens: number) {
  const perMessage = 2_000; // tokens per message
  const count = Math.max(1, Math.round(targetTokens / perMessage));
  return msgs(count, perMessage * 3.5);
}

// The 64K-window model (small reserve) keeps the fixture light.
const MODEL = "gpt-3.5-turbo";

describe("projectContextUsage", () => {
  it("projects a healthy usage for a small conversation", () => {
    const usage = projectContextUsage({
      messages: msgs(4, 200),
      model: MODEL,
      fixedTokensOverride: 10_000,
    });
    expect(usage.percent).toBeLessThan(30);
    expect(usage.status).toBe("healthy");
    expect(usage.full).toBe(false);
    expect(usage.unfixable).toBe(false);
  });

  it("escalates status with history growth (monitor → prepare → compact)", () => {
    // inputBudget of the 64K window ≈ 51,968 — size history off it so the
    // test tracks any future reserve/margin change.
    const budget = projectContextUsage({ messages: [], model: MODEL, fixedTokensOverride: 10_000 }).inputBudget;
    const fixed = 10_000;
    const atRatio = (historyTokens: number) =>
      projectContextUsage({
        messages: msgsForTokens(historyTokens),
        model: MODEL,
        fixedTokensOverride: fixed,
      }).status;
    expect(atRatio(budget * 0.72 - fixed)).toBe("monitor");
    expect(atRatio(budget * 0.82 - fixed)).toBe("prepare");
    expect(atRatio(budget * 0.92 - fixed)).toBe("compact");
  });

  it("goes full at 100% of the input budget — the send block's signal", () => {
    const usage = projectContextUsage({
      messages: msgsForTokens(120_000),
      model: MODEL,
      fixedTokensOverride: 10_000,
    });
    expect(usage.ratio).toBeGreaterThanOrEqual(1);
    expect(usage.full).toBe(true);
    expect(usage.status).toBe("emergency");
  });

  it("caps the projection at the runtime's bounded history window", () => {
    // 300 messages — far beyond the window; the projection must count only
    // the last HISTORY_WINDOW_MESSAGES rows, same as the runtime.
    const huge = msgs(300, 3_000);
    const usage = projectContextUsage({
      messages: huge,
      model: MODEL,
      fixedTokensOverride: 10_000,
    });
    const windowOnly = projectContextUsage({
      messages: huge.slice(-HISTORY_WINDOW_MESSAGES),
      model: MODEL,
      fixedTokensOverride: 10_000,
    });
    expect(usage.historyTokens).toBe(windowOnly.historyTokens);
    expect(usage.ratio).toBe(windowOnly.ratio);
  });

  it("uses the measured fixed weight when given, the baseline otherwise", () => {
    const messages = msgs(6, 2_000);
    const measured = projectContextUsage({
      messages,
      model: MODEL,
      fixedTokensOverride: 25_000,
    });
    const baseline = projectContextUsage({ messages, model: MODEL });
    expect(measured.fixedTokens).toBe(25_000);
    expect(baseline.fixedTokens).toBe(FIXED_TOKENS_BASELINE);
    expect(measured.ratio).toBeGreaterThan(baseline.ratio);
  });

  it("resolves the budget from the SELECTED model (unknown models fall back safely)", () => {
    const known = projectContextUsage({ messages: [], model: MODEL });
    const unknown = projectContextUsage({ messages: [], model: "no-such-model" });
    expect(known.contextWindow).toBeGreaterThan(0);
    expect(unknown.contextWindow).toBeGreaterThan(0); // safe-fallback, never 0
    expect(known.modelLabel).toBeTruthy();
  });
});
