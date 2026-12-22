import { describe, expect, it } from "vitest";
import {
  buildDesignAnalysisScript,
  parseDesignAnalysis,
  buildSpecSkeleton,
  type ComputedDesignFacts,
} from "./design-analysis";
import { buildCompareScript, parseCompareResult, rankDiffIssues, type VisualDiffReport } from "./compare";
import { newReconstruction, canRunIteration, recordIteration, buildVisualQualityReport, setPhase } from "./reconstruct";

describe("design analysis (PRD §2.1)", () => {
  it("embeds the requested files in the script", () => {
    const script = buildDesignAnalysisScript(["uploads/ref.png", "uploads/mobile.png"]);
    expect(script).toContain('"uploads/ref.png"');
    expect(script).toContain('"uploads/mobile.png"');
    expect(script).toContain("json.dumps");
  });

  it("parses computed facts and the spec skeleton separates observations from model fields", () => {
    const facts: ComputedDesignFacts[] = [{
      file: "ref.png", width: 1280, height: 800, aspect: "landscape",
      palette: [{ hex: "#101418", weight: 0.6 }],
      bands: [{ kind: "header", yStart: 0, yEnd: 0.08, edgeDensity: 0.4, note: "x" }],
      grid: [[0.1]], textRowRatio: 0.2, darkTheme: true, method: "computed",
    }];
    expect(parseDesignAnalysis(JSON.stringify({ ok: true, facts }))).toEqual({ ok: true, facts });
    const skeleton = buildSpecSkeleton(facts);
    expect(skeleton.computed[0]!.palette[0]!.hex).toBe("#101418");
    expect(skeleton.toComplete).toHaveProperty("implementation_plan");
    expect(skeleton.guidance).toContain("ASSUMPTION");
  });

  it("rejects malformed analysis output", () => {
    expect(() => parseDesignAnalysis("no json here")).toThrow();
    expect(() => parseDesignAnalysis('{"ok": false}')).toThrow();
  });
});

describe("visual comparison (PRD §2.2/§2.3)", () => {
  it("builds the documented diff script", () => {
    const script = buildCompareScript("ref.png", "shot.png", { threshold: 40 });
    expect(script).toContain('"ref.png"');
    expect(script).toContain("TH = 40");
    expect(script).toContain("16, 16"); // grid clustering
  });

  it("parses reports and ranks regions by visual impact", () => {
    const report: VisualDiffReport = {
      reference: { path: "r", width: 1280, height: 800 },
      actual: { path: "a", width: 1280, height: 800 },
      resized: false, threshold: 32, changedPixelShare: 0.0831, meanChannelDelta: 6.2,
      regions: [
        { x: 0, y: 0, width: 100, height: 100, changedShare: 0.5 },
        { x: 400, y: 400, width: 300, height: 200, changedShare: 0.7 },
      ],
      regionCount: 2, dimensionMismatch: false, method: "pixel diff",
    };
    const parsed = parseCompareResult(JSON.stringify(report));
    expect(parsed.changedPixelShare).toBeCloseTo(0.0831);
    const ranked = rankDiffIssues(parsed);
    expect(ranked[0]!.width * ranked[0]!.height).toBeGreaterThanOrEqual(ranked[1]!.width * ranked[1]!.height);
  });
});

describe("reconstruction loop (PRD §2.3)", () => {
  it("enforces the iteration cap — no infinite fix loops", () => {
    let state = newReconstruction({ referencePaths: ["ref.png"], maxIterations: 2 });
    expect(canRunIteration(state)).toBe(true);
    state = recordIteration(state, { viewport: "1280x800", fixed: ["spacing"] });
    state = recordIteration(state, { viewport: "375x812", fixed: ["nav overflow"] });
    expect(canRunIteration(state)).toBe(false);
    expect(() => recordIteration(state, { viewport: "x", fixed: [] })).toThrow(/cap reached/);
  });

  it("caps maxIterations at the hard ceiling", () => {
    expect(newReconstruction({ referencePaths: ["r"], maxIterations: 99 }).maxIterations).toBe(8);
  });

  it("builds an honest visual quality report — no invented scores", () => {
    let state = newReconstruction({ referencePaths: ["ref.png"], maxIterations: 4 });
    state = recordIteration(state, {
      viewport: "1280x800",
      fixed: ["header spacing"],
      diff: {
        reference: { path: "ref.png", width: 1280, height: 800 },
        actual: { path: "s.png", width: 1280, height: 800 },
        resized: false, threshold: 32, changedPixelShare: 0.12, meanChannelDelta: 8,
        regions: [{ x: 0, y: 0, width: 200, height: 100, changedShare: 0.6 }],
        regionCount: 1, dimensionMismatch: false, method: "pixel max-channel delta",
      },
    });
    state = setPhase({ ...state, remainingIssues: ["footer icon misaligned"] }, "final_qa");
    const report = buildVisualQualityReport(state);
    expect(report.iterationsRun).toBe(1);
    expect(report.issuesCorrected).toEqual(["header spacing"]);
    expect(report.remainingIssues).toEqual(["footer icon misaligned"]);
    expect(report.conclusion).toContain("remain");
    expect(report.method).toContain("pixel max-channel delta");
  });

  it("a loop with no comparisons claims nothing about visual accuracy", () => {
    const report = buildVisualQualityReport(newReconstruction({ referencePaths: ["r"] }));
    expect(report.conclusion).toContain("No comparison was run");
  });
});
