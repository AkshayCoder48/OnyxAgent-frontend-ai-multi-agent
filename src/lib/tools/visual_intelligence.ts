"use client";

/**
 * VISUAL INTELLIGENCE tool (PRD §2) — design reference analysis, pixel
 * comparison, and the screenshot-to-website reconstruction loop. The agent
 * must analyze BEFORE implementing, compare AFTER capturing, and iterate
 * within the loop cap — a frontend task is never "done" merely because it
 * builds.
 */

import { registerTool } from "./registry";
import type { ToolResult } from "@/types";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import {
  buildDesignAnalysisScript,
  parseDesignAnalysis,
  buildSpecSkeleton,
} from "@/lib/visual/design-analysis";
import { buildCompareScript, parseCompareResult, rankDiffIssues } from "@/lib/visual/compare";
import {
  newReconstruction,
  canRunIteration,
  setPhase,
  buildVisualQualityReport,
  type ReconstructionState,
  ABSOLUTE_MAX_ITERATIONS,
} from "@/lib/visual/reconstruct";

const DESCRIPTION = `Visual intelligence for screenshot-to-website work (PRD §2). Actions: "analyze_reference" (computed design facts from reference images — palette, layout bands, density grid, theme — plus a design-spec skeleton you MUST complete before writing code), "compare" (documented pixel diff between a reference and a captured screenshot: changed-pixel share, clustered regions ranked by visual impact — never an invented score), "reconstruct_start" (open the visual self-improvement loop for a reference set + viewports), "reconstruct_record" (capture + compare one iteration against the reference, list what you fixed), "reconstruct_status", "reconstruct_report" (the final Visual Quality Report — remaining issues are reported honestly). The loop is capped at max_iterations (default 4, hard ceiling ${ABSOLUTE_MAX_ITERATIONS}); unresolved issues stay in the report.`;

interface VisualArgs {
  action:
    | "analyze_reference"
    | "compare"
    | "reconstruct_start"
    | "reconstruct_record"
    | "reconstruct_status"
    | "reconstruct_report";
  paths?: string[];
  reference_path?: string;
  actual_path?: string;
  threshold?: number;
  reference_paths?: string[];
  viewports?: string[];
  max_iterations?: number;
  viewport?: string;
  screenshot_path?: string;
  reference_index?: number;
  fixed?: string[];
  remaining_issues?: string[];
  final_screenshots?: string[];
}

/** Reconstruction loop state — module-level, keyed by conversation. */
const loops = new Map<string, ReconstructionState>();

function loopFor(ctxConversationId?: string | null): ReconstructionState | undefined {
  if (!ctxConversationId) return undefined;
  return loops.get(ctxConversationId);
}

export function registerVisualIntelligenceTool(): void {
  registerTool(
    "visual_intelligence",
    DESCRIPTION,
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["analyze_reference", "compare", "reconstruct_start", "reconstruct_record", "reconstruct_status", "reconstruct_report"],
          description: "Which visual-intelligence operation to run.",
        },
        paths: { type: "array", items: { type: "string" }, description: "analyze_reference: sandbox paths of the reference images (one per viewport for responsive refs)." },
        reference_path: { type: "string", description: "compare: reference image path." },
        actual_path: { type: "string", description: "compare: captured screenshot path." },
        threshold: { type: "number", description: "compare: pixel change threshold 0-255 (default 32)." },
        reference_paths: { type: "array", items: { type: "string" }, description: "reconstruct_start: reference image paths." },
        viewports: { type: "array", items: { type: "string" }, description: "reconstruct_start: viewport sizes like \"1280x800\" (defaults 1280x800 + 375x812)." },
        max_iterations: { type: "number", description: "reconstruct_start: iteration cap (default 4)." },
        viewport: { type: "string", description: "reconstruct_record: the viewport this capture used." },
        screenshot_path: { type: "string", description: "reconstruct_record: path of the captured screenshot." },
        reference_index: { type: "number", description: "reconstruct_record: which reference to compare against (default 0)." },
        fixed: { type: "array", items: { type: "string" }, description: "reconstruct_record: issues you fixed in this iteration." },
        remaining_issues: { type: "array", items: { type: "string" }, description: "reconstruct_report: issues you could NOT fix (reported honestly)." },
        final_screenshots: { type: "array", items: { type: "string" }, description: "reconstruct_report: final result screenshot paths." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as unknown as VisualArgs;
      switch (a.action) {
        case "analyze_reference": {
          const paths = (a.paths ?? []).filter(Boolean);
          if (paths.length === 0) return { error: "analyze_reference requires `paths` (sandbox image paths)" };
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "sandbox not available — a sandbox API key is required for image analysis" };
          const res = await sbx.client.runPython(buildDesignAnalysisScript(paths), { timeout: 180 });
          if (res.exit_code !== 0) return { error: `design analysis failed: ${res.stderr.slice(0, 500)}` };
          try {
            const parsed = parseDesignAnalysis(res.stdout);
            return { success: true, output: { design_spec: buildSpecSkeleton(parsed.facts) } };
          } catch (err) {
            return { error: `design analysis output invalid: ${err instanceof Error ? err.message : String(err)}` };
          }
        }

        case "compare": {
          if (!a.reference_path || !a.actual_path)
            return { error: "compare requires `reference_path` and `actual_path`" };
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "sandbox not available" };
          const res = await sbx.client.runPython(
            buildCompareScript(a.reference_path, a.actual_path, { threshold: a.threshold }),
            { timeout: 120 },
          );
          if (res.exit_code !== 0) return { error: `comparison failed: ${res.stderr.slice(0, 500)}` };
          try {
            const report = parseCompareResult(res.stdout);
            return { success: true, output: { report, ranked_issues: rankDiffIssues(report).slice(0, 10) } };
          } catch (err) {
            return { error: `comparison output invalid: ${err instanceof Error ? err.message : String(err)}` };
          }
        }

        case "reconstruct_start": {
          const refs = (a.reference_paths ?? []).filter(Boolean);
          if (refs.length === 0) return { error: "reconstruct_start requires `reference_paths`" };
          if (!ctx.conversationId) return { error: "reconstruct_start needs an active conversation" };
          const state = newReconstruction({
            referencePaths: refs,
            viewports: a.viewports,
            maxIterations: a.max_iterations,
          });
          loops.set(ctx.conversationId, state);
          return {
            success: true,
            output: {
              loop: state,
              workflow: [
                "1. analyze_reference on the references",
                "2. complete the design spec + implementation plan",
                "3. implement the page/components",
                "4. launch the app in the sandbox and capture screenshots at the configured viewports (use_browser)",
                "5. reconstruct_record for each capture (it compares against the reference)",
                "6. fix the ranked issues, repeat — the loop enforces the iteration cap",
                "7. reconstruct_report for the final Visual Quality Report",
              ],
            },
          };
        }

        case "reconstruct_record": {
          const convId = ctx.conversationId;
          if (!convId) return { error: "reconstruct_record needs an active conversation" };
          const state = loops.get(convId);
          if (!state) return { error: "no reconstruction loop open — call reconstruct_start first" };
          const viewport = a.viewport;
          const shotPath = a.screenshot_path;
          if (!viewport || !shotPath)
            return { error: "reconstruct_record requires `viewport` and `screenshot_path`" };
          if (!canRunIteration(state))
            return { error: `iteration cap (${state.maxIterations}) reached — run reconstruct_report with the honest remaining issues` };
          const refIndex = a.reference_index ?? 0;
          const ref = state.referencePaths[refIndex];
          if (!ref) return { error: `no reference at index ${refIndex}` };
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "sandbox not available" };
          const res = await sbx.client.runPython(
            buildCompareScript(ref, shotPath),
            { timeout: 120 },
          );
          let diff: ReturnType<typeof parseCompareResult> | undefined;
          if (res.exit_code === 0) {
            try {
              diff = parseCompareResult(res.stdout);
            } catch {
              diff = undefined;
            }
          }
          const current = loops.get(convId)!;
          const iterationNumber = current.iterations.length + 1;
          const next: ReconstructionState = {
            ...current,
            iterations: [
              ...current.iterations,
              { iteration: iterationNumber, viewport, screenshotPath: shotPath, diff, fixed: a.fixed ?? [] },
            ],
            referenceDimensions: diff
              ? { width: diff.reference.width, height: diff.reference.height }
              : current.referenceDimensions,
            updatedAt: new Date().toISOString(),
          };
          loops.set(convId, next);
          return {
            success: true,
            output: {
              iteration: next.iterations[next.iterations.length - 1],
              ranked_issues: diff ? rankDiffIssues(diff).slice(0, 10) : [],
              comparison_error: res.exit_code === 0 ? undefined : res.stderr.slice(0, 300),
              can_continue: canRunIteration(next),
            },
          };
        }

        case "reconstruct_status": {
          const state = loopFor(ctx.conversationId);
          if (!state) return { success: true, output: { open: false } };
          return {
            success: true,
            output: { open: true, loop: state, can_continue: canRunIteration(state) },
          };
        }

        case "reconstruct_report": {
          const convId = ctx.conversationId;
          if (!convId) return { error: "reconstruct_report needs an active conversation" };
          const state = loops.get(convId);
          if (!state) return { error: "no reconstruction loop open" };
          const final: ReconstructionState = setPhase(
            {
              ...state,
              remainingIssues: a.remaining_issues ?? state.remainingIssues,
              finalScreenshots: a.final_screenshots ?? state.finalScreenshots,
            },
            "done",
          );
          loops.set(convId, final);
          const report = buildVisualQualityReport(final);
          const result: ToolResult = { success: true, output: { visual_quality_report: report } };
          return result;
        }

        default:
          return { error: `unknown action: ${String(a.action)}` };
      }
    },
    false,
    "media",
  );
}

registerVisualIntelligenceTool();
