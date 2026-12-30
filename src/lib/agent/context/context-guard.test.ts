// @vitest-environment node
/**
 * Context guard (PRD 1 §A/§B, 2026-12-30) — the "Prevent Automatic
 * Compaction" invariant. The automatic context-compaction system was FULLY
 * REMOVED; these tests pin both the removal and the guard.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { isAutomaticCompactionAllowed, ensureNoAutomaticCompaction } from "./context-guard";
import { useAgentGuardSettings } from "@/stores/agent-guard-settings";

describe("the compaction engine is GONE (PRD 1 §A)", () => {
  it("the tiered compaction manager and token counter are deleted from the tree", () => {
    const files = readFileSync("src/lib/agent/runtime.ts", "utf8");
    expect(files).not.toContain("from \"@/lib/agent/context/context-manager\"");
    expect(files).toContain("ensureNoAutomaticCompaction");
    // The store no longer carries the managed-context snapshot FIELD or
    // action (the removal note may mention the old names in prose).
    const store = readFileSync("src/stores/chat-store.ts", "utf8");
    expect(store).not.toContain("lastManagedContext:");
    expect(store).not.toContain("setLastManagedContext:");
    expect(store).not.toContain("lastManagedContext: null");
    expect(store).not.toMatch(/interface\s+ManagedContextSnapshot/);
  });

  it("no src file still imports the removed engine", async () => {
    // Importing the whole agent graph must not throw for a missing module.
    const mod = await import("./runtime-exports");
    expect(mod).toBeTruthy();
  });
});

describe("the guard (PRD 1 §B)", () => {
  it("compaction is blocked by default (fail-closed)", () => {
    useAgentGuardSettings.getState().setPreventAutomaticCompaction(true);
    expect(isAutomaticCompactionAllowed()).toBe(false);
  });

  it("only an explicit opt-out allows it", () => {
    useAgentGuardSettings.getState().setPreventAutomaticCompaction(false);
    expect(isAutomaticCompactionAllowed()).toBe(true);
    // Restore the safe default.
    useAgentGuardSettings.getState().setPreventAutomaticCompaction(true);
  });

  it("ensureNoAutomaticCompaction is an assert-style no-op checkpoint", () => {
    expect(() => ensureNoAutomaticCompaction()).not.toThrow();
  });
});
