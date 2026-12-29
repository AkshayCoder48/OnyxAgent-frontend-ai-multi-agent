// @vitest-environment node
/**
 * MANUAL-MODE CONTEXT MANAGER — the user-directed compaction redesign:
 *   · mode:"manual" NEVER drops/trims/digests a message — what the model
 *     receives is exactly the history the user sees.
 *   · The usage flags stay honest (status escalates; overflowUnfixable
 *     flags a window the fixed system+tools weight alone crowds out).
 *   · planManualCompaction (the composer Compress button) picks the
 *     droppable oldest rows, always preserving the first user message +
 *     the recent tail, and builds the deterministic digest.
 */
import { describe, it, expect } from "vitest";
import {
  manageContext,
  planManualCompaction,
  HISTORY_WINDOW_MESSAGES,
  type CompactableMessage,
} from "./context-manager";
import { resolveModelContext } from "./model-context";

/** A model id the resolver maps to a KNOWN window (see model-context.ts):
 *  gpt-3.5 → 64K window, small reserve — keeps the test histories small. */
const KNOWN_MODEL = "gpt-3.5-turbo";
const knownWindow = resolveModelContext(KNOWN_MODEL);

function historyOf(count: number, charsPer = 2000): CompactableMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: `message ${i} `.repeat(Math.ceil(charsPer / 11)),
  }));
}

describe("manageContext — manual mode (no silent compaction)", () => {
  it("passes an over-budget history through UNTOUCHED (nothing dropped, trimmed or digested)", () => {
    // ~68K tokens of history ≫ the ~52K input budget of the 64K window.
    const history = historyOf(40, 6_000);
    const managed = manageContext({
      systemPrompt: "system prompt",
      tools: [],
      history,
      model: KNOWN_MODEL,
      mode: "manual",
    });
    // No message disappeared and no content changed.
    expect(managed.messages.filter((m) => m.role !== "system")).toHaveLength(history.length);
    for (const m of managed.messages.filter((m) => m.role !== "system")) {
      expect(history.some((h) => h.content === m.content)).toBe(true);
    }
    expect(managed.compaction.level).toBe("none");
    expect(managed.compaction.applied).toBe(false);
    // The honest state: over 90% of the input budget → compact/emergency.
    expect(managed.usage.usagePercentage).toBeGreaterThan(0.9);
    expect(["compact", "emergency"]).toContain(managed.usage.status);
  });

  it("auto mode still compacts the same input (the tiers stay for the sandbox/subagent lanes)", () => {
    const history = historyOf(40, 6000);
    const managed = manageContext({
      systemPrompt: "system prompt",
      tools: [],
      history,
      model: KNOWN_MODEL,
      mode: "auto",
    });
    expect(managed.messages.filter((m) => m.role !== "system").length).toBeLessThan(history.length);
    expect(managed.compaction.applied).toBe(true);
  });

  it("flags overflowUnfixable when the fixed system+tools weight alone crowds out a small window", () => {
    const managed = manageContext({
      systemPrompt: "x".repeat(200_000), // ~50K tokens ≫ the 32K safe-fallback budget
      tools: [],
      history: [{ id: "m0", role: "user", content: "hi" }],
      model: "totally-unknown-model-id",
      mode: "manual",
    });
    expect(managed.usage.overflowUnfixable).toBe(true);
  });

  it("shares the bounded history window constant with the runtime/meter projection", () => {
    expect(HISTORY_WINDOW_MESSAGES).toBe(80);
    expect(knownWindow.contextWindow).toBeGreaterThan(0);
  });
});

describe("planManualCompaction — the Compress button's plan", () => {
  it("keeps the recent tail + the FIRST user message; drops the older middle into a digest", () => {
    const history = historyOf(40, 4000);
    const plan = planManualCompaction({
      history,
      model: KNOWN_MODEL,
      fixedTokens: 10_000,
    });
    // The original task (first user message) survives.
    expect(plan.keepIds).toContain("m0");
    // The recent tail survives.
    for (let i = 24; i < 40; i++) expect(plan.keepIds).toContain(`m${i}`);
    // Something older than the tail was folded in.
    expect(plan.dropIds.length).toBeGreaterThan(0);
    expect(plan.digest).toMatch(/context note/i);
    expect(plan.digest).toMatch(/message \d+/);
    // Compaction actually frees budget.
    expect(plan.ratioAfter).toBeLessThan(plan.ratioBefore);
    // Every row lands on exactly one side.
    expect(plan.keepIds.length + plan.dropIds.length).toBe(history.length);
  });

  it("is a no-op when only the recent tail exists (nothing to compress)", () => {
    const history = historyOf(10, 100);
    const plan = planManualCompaction({
      history,
      model: KNOWN_MODEL,
      fixedTokens: 10_000,
    });
    expect(plan.dropIds).toHaveLength(0);
    expect(plan.digest).toBe("");
    expect(plan.ratioAfter).toBe(plan.ratioBefore);
  });

  it("compresses at ANY usage level (explicit user intent, not a threshold)", () => {
    const history = historyOf(40, 100); // tiny — way under budget
    const plan = planManualCompaction({
      history,
      model: KNOWN_MODEL,
      fixedTokens: 10_000,
    });
    expect(plan.ratioBefore).toBeLessThan(0.5);
    expect(plan.dropIds.length).toBeGreaterThan(0); // still compacts on demand
  });
});
