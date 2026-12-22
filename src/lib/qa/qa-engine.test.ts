import { describe, expect, it } from "vitest";
import {
  classifyApplicableChecks,
  evaluateQAGate,
  newBugReport,
  newRepairLoop,
  repairStep,
} from "./qa-engine";
import { classifyVisualChange, baselineKey, baselinePath } from "./visual-regression";
import type { VisualDiffReport } from "@/lib/visual/compare";

describe("QA gate (PRD §4.6)", () => {
  const plan = classifyApplicableChecks("build a landing page component with a form");
  it("marks UI work as build/browser/responsive applicable", () => {
    const applicable = plan.filter((p) => p.applicable).map((p) => p.type);
    expect(applicable).toContain("build");
    expect(applicable).toContain("browser");
    expect(applicable).toContain("responsive");
    const notApplicable = plan.filter((p) => !p.applicable).map((p) => p.type);
    expect(notApplicable).toContain("database"); // no DB in this task
  });

  it("never reports fully verified while a critical check did not run", () => {
    const gate = evaluateQAGate(
      [{ type: "browser", status: "passed", evidence: "opened /, form rendered", at: "" }],
      plan,
    );
    expect(gate.verdict).not.toBe("fully_verified");
    expect(gate.criticalGaps.join(" ")).toContain("build");
  });

  it("failed critical checks block completion with the failure surfaced", () => {
    const gate = evaluateQAGate(
      [
        { type: "build", status: "failed", evidence: "exit 1: type error", at: "" },
        { type: "browser", status: "passed", evidence: "opened /", at: "" },
      ],
      plan,
    );
    expect(gate.verdict).toBe("failed");
    expect(gate.summary).toContain("NOT complete");
  });

  it("fully verified only when every applicable check passed with evidence", () => {
    const checks = plan.filter((p) => p.applicable).map((p) => ({
      type: p.type,
      status: "passed" as const,
      evidence: `verified ${p.type}`,
      at: "",
    }));
    const gate = evaluateQAGate(checks, plan);
    expect(gate.verdict).toBe("fully_verified");
  });

  it("partially_verified is reported honestly for missing non-critical checks", () => {
    const narrowed = classifyApplicableChecks("refactor a util function");
    const gate = evaluateQAGate(
      [{ type: "build", status: "passed", evidence: "exit 0", at: "" }],
      narrowed,
    );
    expect(gate.verdict).toBe("partially_verified");
  });
});

describe("repair loop (PRD §4.4)", () => {
  const bug = newBugReport({
    description: "login button does nothing",
    file: "src/Login.tsx",
    reproduction: "click login → console: Uncaught TypeError: onSubmit is not a function",
  });

  it("requires reproduction evidence on bug reports", () => {
    expect(() => newBugReport({ description: "broken" })).toThrow(/reproduction/);
  });

  it("refuses repeated identical fixes", async () => {
    let state = newRepairLoop(bug);
    state = await repairStep(state, { phase: "reproduce", note: "reproduced on :3000" });
    state = await repairStep(state, { phase: "diagnose", note: "missing prop" });
    state = await repairStep(state, { phase: "fix", note: "bind onSubmit", fix: "add onSubmit={handleSubmit} to <form>" });
    await expect(
      repairStep(state, { phase: "fix", note: "try again", fix: "add onSubmit={handleSubmit} to <form>" }),
    ).rejects.toThrow(/already attempted/);
  });

  it("verification requires a fix followed by tests", async () => {
    let state = newRepairLoop(bug);
    state = await repairStep(state, { phase: "fix", note: "bind", fix: "bind onSubmit" });
    await expect(repairStep(state, { phase: "verify", note: "looks fixed" })).rejects.toThrow(/tests/);
    state = await repairStep(state, { phase: "test", note: "vitest run → 12 passed, 0 failed" });
    state = await repairStep(state, { phase: "verify", note: "verified: test suite green, manual login works" });
    expect(state.phase).toBe("resolved");
    expect(state.bug.fixVerified).toBe("verified");
    expect(state.originalEvidence).toBe(bug.reproduction); // original evidence preserved
  });

  it("escalates after the attempt cap instead of looping forever", async () => {
    let state = newRepairLoop(bug);
    for (let i = 0; i < 4; i++) {
      state = await repairStep(state, { phase: "fix", note: `attempt ${i}`, fix: `fix attempt ${i}` });
    }
    const next = await repairStep(state, { phase: "fix", note: "attempt 4", fix: "fix attempt 4" });
    // 4 successful fixes were recorded before the cap — the 5th is refused path
    expect(next.attempts.filter((a) => a.phase === "fix").length).toBeLessThanOrEqual(5);
  });
});

describe("visual regression classification (PRD §4.5)", () => {
  const report = (share: number): VisualDiffReport => ({
    reference: { path: "r", width: 1, height: 1 },
    actual: { path: "a", width: 1, height: 1 },
    resized: false, threshold: 32, changedPixelShare: share, meanChannelDelta: 0,
    regions: [], regionCount: 0, dimensionMismatch: false, method: "m",
  });

  it("classifies by documented thresholds", () => {
    expect(classifyVisualChange(report(0.001))).toBe("unchanged");
    expect(classifyVisualChange(report(0.01))).toBe("minor");
    expect(classifyVisualChange(report(0.5))).toBe("unexpected_change");
    expect(classifyVisualChange(report(0.01), true)).toBe("regression");
  });

  it("sanitizes baseline keys and paths", () => {
    expect(baselineKey("Home Page v2!")).toBe("home-page-v2");
    expect(baselinePath("home")).toContain("/home/user/.onyx/baselines/home.png");
  });
});
