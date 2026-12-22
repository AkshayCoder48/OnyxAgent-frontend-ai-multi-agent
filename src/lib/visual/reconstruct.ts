/**
 * VISUAL SELF-IMPROVEMENT LOOP (PRD §2.3) — the state machine that keeps a
 * frontend task OPEN after "it builds": implement → launch → capture →
 * compare → rank → fix → repeat, with a hard iteration cap and an honest
 * final Visual Quality Report (no invented accuracy scores — every number
 * comes from the comparison engine).
 */

import type { VisualDiffReport } from "./compare";

export type ReconstructionPhase =
  | "analyzing" | "planning" | "implementing" | "launching"
  | "capturing" | "comparing" | "fixing" | "final_qa" | "done" | "aborted";

export interface ReconstructionIteration {
  iteration: number;
  viewport: string;
  screenshotPath?: string;
  diff?: VisualDiffReport;
  /** What the agent fixed in response to this iteration's diff. */
  fixed: string[];
}

export interface ReconstructionState {
  id: string;
  referencePaths: string[];
  viewports: string[];
  maxIterations: number;
  phase: ReconstructionPhase;
  iterations: ReconstructionIteration[];
  referenceDimensions?: { width: number; height: number };
  finalScreenshots: string[];
  remainingIssues: string[];
  startedAt: string;
  updatedAt: string;
}

export const DEFAULT_VIEWPORTS = ["1280x800", "375x812"];
export const ABSOLUTE_MAX_ITERATIONS = 8;

export function newReconstruction(input: {
  referencePaths: string[];
  viewports?: string[];
  maxIterations?: number;
}): ReconstructionState {
  const max = Math.min(input.maxIterations ?? 4, ABSOLUTE_MAX_ITERATIONS);
  if (max < 1) throw new Error("maxIterations must be at least 1");
  return {
    id: `recon_${Date.now().toString(36)}`,
    referencePaths: input.referencePaths,
    viewports: input.viewports?.length ? input.viewports : DEFAULT_VIEWPORTS,
    maxIterations: max,
    phase: "analyzing",
    iterations: [],
    finalScreenshots: [],
    remainingIssues: [],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

/** Guard: the loop may not exceed maxIterations — the PRD forbids
 * infinite "fix" cycles; unresolved issues stay in the report. */
export function canRunIteration(state: ReconstructionState): boolean {
  return state.phase !== "done" && state.phase !== "aborted" && state.iterations.length < state.maxIterations;
}

export function recordIteration(
  state: ReconstructionState,
  it: Omit<ReconstructionIteration, "iteration">,
): ReconstructionState {
  if (!canRunIteration(state)) {
    throw new Error(
      `iteration cap reached (${state.maxIterations}) — move to final_qa and report remaining issues honestly`,
    );
  }
  const iteration = state.iterations.length + 1;
  const next: ReconstructionState = {
    ...state,
    iterations: [...state.iterations, { ...it, iteration }],
    phase: it.diff ? "fixing" : state.phase,
    updatedAt: new Date().toISOString(),
  };
  return next;
}

export function setPhase(state: ReconstructionState, phase: ReconstructionPhase): ReconstructionState {
  return { ...state, phase, updatedAt: new Date().toISOString() };
}

export interface VisualQualityReport {
  referenceDimensions: ReconstructionState["referenceDimensions"];
  referencePaths: string[];
  testedViewports: string[];
  iterationsRun: number;
  majorVisualDifferences: { iteration: number; viewport: string; changedPixelShare: number; regions: number }[];
  issuesCorrected: string[];
  remainingIssues: string[];
  finalScreenshots: string[];
  /** Documented comparison method, carried from the diff reports. */
  method: string;
  conclusion: string;
}

export function buildVisualQualityReport(state: ReconstructionState): VisualQualityReport {
  const methods = new Set<string>();
  const diffs = state.iterations.filter((i) => i.diff);
  for (const d of diffs) if (d.diff) methods.add(d.diff.method);
  const corrected = state.iterations.flatMap((i) => i.fixed);
  const lastDiff = state.iterations[state.iterations.length - 1]?.diff;
  const conclusion =
    diffs.length === 0
      ? "No comparison was run — nothing can be claimed about visual accuracy."
      : state.remainingIssues.length === 0
        ? `All detected differences were addressed within ${state.iterations.length} iteration(s); last comparison: ${(lastDiff?.changedPixelShare ?? 0) * 100}% changed pixels.`
        : `${state.remainingIssues.length} issue(s) remain after ${state.iterations.length} iteration(s); last comparison: ${(lastDiff?.changedPixelShare ?? 0) * 100}% changed pixels across ${lastDiff?.regionCount ?? 0} region(s).`;
  return {
    referenceDimensions: state.referenceDimensions,
    referencePaths: state.referencePaths,
    testedViewports: [...new Set(state.iterations.map((i) => i.viewport))].length
      ? [...new Set(state.iterations.map((i) => i.viewport))]
      : state.viewports,
    iterationsRun: state.iterations.length,
    majorVisualDifferences: diffs.map((i) => ({
      iteration: i.iteration,
      viewport: i.viewport,
      changedPixelShare: i.diff!.changedPixelShare,
      regions: i.diff!.regionCount,
    })),
    issuesCorrected: corrected,
    remainingIssues: state.remainingIssues,
    finalScreenshots: state.finalScreenshots,
    method: [...methods].join(" | ") || "no comparison run",
    conclusion,
  };
}
