"use client";

/**
 * AUTONOMOUS QA tool (PRD §4) — plan applicable checks, record REAL results
 * (passed/failed/not-tested/blocked/partially-verified), file bug reports
 * with reproduction evidence, drive the repair loop (no repeated fixes,
 * evidence preserved, regression tests required), manage visual-regression
 * baselines, and run the final QA gate before any completion claim.
 */

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import {
  classifyApplicableChecks,
  evaluateQAGate,
  newBugReport,
  newRepairLoop,
  repairStep,
  type CheckStatus,
  type CheckType,
  type QACheckResult,
  type RepairLoopState,
  type RepairPhase,
} from "@/lib/qa/qa-engine";
import {
  saveBaselineMeta,
  loadBaselineMeta,
  listBaselines,
  baselineKey,
  baselinePath,
  classifyVisualChange,
  BASELINE_DIR,
} from "@/lib/qa/visual-regression";
import { buildCompareScript, parseCompareResult } from "@/lib/visual/compare";

const DESCRIPTION = `Autonomous QA (PRD §4). Actions: "plan_checks" (which check types APPLY to this task + why — only applicable ones matter), "record_check" (record a REAL result: passed/failed/not_tested/blocked/partially_verified + evidence — never claim a check that did not run), "bug_report" (open a bug with reproduction evidence), "repair_step" (advance Detect→Reproduce→Diagnose→Plan→Fix→Test→Verify; identical repeated fixes are refused; fixes verify only after tests pass), "final_gate" (the honest completion verdict — a task is NEVER fully verified while a critical applicable check failed or was not run), "visual_baseline" (save a screenshot as a regression baseline), "visual_compare" (compare a capture against its baseline with the documented pixel-diff method and classify the change), "visual_baselines" (list baselines).`;

interface QaArgs {
  action:
    | "plan_checks" | "record_check" | "bug_report" | "repair_step"
    | "final_gate" | "visual_baseline" | "visual_compare" | "visual_baselines";
  task?: string;
  check_type?: CheckType;
  status?: CheckStatus;
  evidence?: string;
  detail?: string;
  description?: string;
  file?: string;
  reproduction?: string;
  likely_cause?: string;
  bug_id?: string;
  phase?: RepairPhase;
  note?: string;
  fix?: string;
  regression_test?: string;
  key?: string;
  viewport?: string;
  screenshot_path?: string;
  flagged_regression?: boolean;
}

interface QaSession {
  plan: ReturnType<typeof classifyApplicableChecks>;
  checks: QACheckResult[];
  bugs: RepairLoopState[];
}

/** Per-conversation QA state (module-level, like the reconstruction loop). */
const sessions = new Map<string, QaSession>();

function sessionFor(conversationId?: string | null): QaSession | undefined {
  if (!conversationId) return undefined;
  return sessions.get(conversationId);
}

function ensureSession(conversationId?: string | null): QaSession {
  const key = conversationId ?? "adhoc";
  let s = sessions.get(key);
  if (!s) {
    s = { plan: [], checks: [], bugs: [] };
    sessions.set(key, s);
  }
  return s;
}

export function registerAutonomousQaTool(): void {
  registerTool(
    "autonomous_qa",
    DESCRIPTION,
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["plan_checks", "record_check", "bug_report", "repair_step", "final_gate", "visual_baseline", "visual_compare", "visual_baselines"], description: "QA operation." },
        task: { type: "string", description: "plan_checks: the task text." },
        check_type: { type: "string", enum: ["unit", "integration", "e2e", "api", "browser", "component", "database", "regression", "accessibility", "responsive", "performance", "build"], description: "record_check: the check type." },
        status: { type: "string", enum: ["passed", "failed", "not_tested", "blocked", "partially_verified"], description: "record_check: the REAL observed status." },
        evidence: { type: "string", description: "record_check: how it was verified (command + exit code, observed behavior)." },
        detail: { type: "string", description: "record_check: extra detail (failed test names…)." },
        description: { type: "string", description: "bug_report: bug description." },
        file: { type: "string", description: "bug_report: affected file/component." },
        reproduction: { type: "string", description: "bug_report: verbatim reproduction evidence." },
        likely_cause: { type: "string", description: "bug_report: diagnosis." },
        phase: { type: "string", enum: ["detect", "reproduce", "diagnose", "plan", "fix", "test", "verify"], description: "repair_step: loop phase." },
        note: { type: "string", description: "repair_step: what happened in this phase." },
        fix: { type: "string", description: "repair_step (phase fix): the fix applied." },
        regression_test: { type: "string", description: "repair_step: regression test added." },
        key: { type: "string", description: "visual baseline key." },
        viewport: { type: "string", description: "visual_baseline: viewport of the capture." },
        screenshot_path: { type: "string", description: "visual_baseline/visual_compare: sandbox path of the screenshot." },
        flagged_regression: { type: "boolean", description: "visual_compare: classify as regression." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as unknown as QaArgs;
      switch (a.action) {
        case "plan_checks": {
          const task = (a.task ?? "").trim();
          if (!task) return { error: "plan_checks requires `task`" };
          const session = ensureSession(ctx.conversationId);
          session.plan = classifyApplicableChecks(task);
          return {
            success: true,
            output: {
              applicable: session.plan.filter((p) => p.applicable),
              notApplicable: session.plan.filter((p) => !p.applicable).map((p) => ({ type: p.type, why: p.why })),
              note: "Run the applicable checks through real tools, then record_check each with evidence. Critical checks left unrun BLOCK the final gate.",
            },
          };
        }
        case "record_check": {
          if (!a.check_type || !a.status) return { error: "record_check requires `check_type` and `status`" };
          if (a.status === "passed" && !a.evidence) {
            return { error: "a PASSED check requires `evidence` of how it was verified — no unsupported claims" };
          }
          const session = ensureSession(ctx.conversationId);
          const check: QACheckResult = {
            type: a.check_type,
            status: a.status,
            evidence: a.evidence ?? "",
            detail: a.detail,
            at: new Date().toISOString(),
          };
          session.checks = [...session.checks.filter((c) => c.type !== check.type), check];
          return { success: true, output: { recorded: check } };
        }
        case "bug_report": {
          try {
            const bug = newBugReport({
              description: a.description ?? "",
              file: a.file,
              reproduction: a.reproduction ?? "",
              likelyCause: a.likely_cause,
            });
            const session = ensureSession(ctx.conversationId);
            const loop = newRepairLoop(bug);
            session.bugs = [...session.bugs, loop];
            return { success: true, output: { bug, next: "advance with repair_step (reproduce → diagnose → plan → fix → test → verify)" } };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        }
        case "repair_step": {
          const session = sessionFor(ctx.conversationId);
          if (!session || session.bugs.length === 0) return { error: "no bug report open — call bug_report first" };
          if (!a.phase || !a.note) return { error: "repair_step requires `phase` and `note`" };
          const idx = session.bugs.length - 1;
          try {
            const next = await repairStep(session.bugs[idx]!, {
              phase: a.phase,
              note: a.note,
              fix: a.fix,
              regressionTest: a.regression_test,
            });
            session.bugs[idx] = next;
            return {
              success: true,
              output: {
                phase: next.phase,
                bug: next.bug,
                attempts: next.attempts.length,
                note:
                  next.phase === "resolved"
                    ? `Bug resolved and verified. Regression test: ${next.regressionTest ?? "NONE — add one for meaningful bugs"}`
                    : next.phase === "escalated"
                      ? "Escalated after the attempt cap — report the unresolved issue honestly."
                      : `Advanced to ${next.phase}.`,
              },
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        }
        case "final_gate": {
          const session = sessionFor(ctx.conversationId);
          if (!session) return { error: "no QA session — run plan_checks first" };
          const report = evaluateQAGate(session.checks, session.plan);
          return {
            success: report.verdict === "fully_verified",
            output: {
              gate: report,
              bugs: session.bugs.map((b) => ({ id: b.bug.id, description: b.bug.description, verified: b.bug.fixVerified })),
              note:
                report.verdict === "fully_verified"
                  ? "All applicable checks passed with evidence — you may claim completion."
                  : "Do NOT claim full completion — report exactly what was verified, what failed, and what was not tested.",
            },
          };
        }
        case "visual_baseline": {
          if (!a.key || !a.screenshot_path) return { error: "visual_baseline requires `key` and `screenshot_path`" };
          const key = baselineKey(a.key);
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "sandbox not available" };
          // Copy the capture into the baseline slot (sandbox-side).
          const res = await sbx.client.runPython(
            `import shutil, os\nos.makedirs("${BASELINE_DIR}", exist_ok=True)\nshutil.copy("${a.screenshot_path}", "${baselinePath(key)}")\nprint("baseline saved")`,
            { timeout: 60 },
          );
          if (res.exit_code !== 0) return { error: `baseline save failed: ${res.stderr.slice(0, 300)}` };
          const meta = {
            key,
            path: baselinePath(key),
            viewport: a.viewport,
            savedAt: new Date().toISOString(),
          };
          await saveBaselineMeta(ctx.userId, meta);
          return { success: true, output: { baseline: meta } };
        }
        case "visual_compare": {
          if (!a.key || !a.screenshot_path) return { error: "visual_compare requires `key` and `screenshot_path`" };
          const key = baselineKey(a.key);
          const meta = await loadBaselineMeta(ctx.userId, key);
          if (!meta) return { error: `no baseline "${key}" — save one with visual_baseline first` };
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "sandbox not available" };
          const res = await sbx.client.runPython(buildCompareScript(meta.path, a.screenshot_path), { timeout: 120 });
          if (res.exit_code !== 0) return { error: `comparison failed: ${res.stderr.slice(0, 300)}` };
          try {
            const report = parseCompareResult(res.stdout);
            const change = classifyVisualChange(report, a.flagged_regression === true);
            return { success: true, output: { change, report, baseline: meta } };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        }
        case "visual_baselines": {
          const baselines = await listBaselines(ctx.userId);
          return { success: true, output: { baselines } };
        }
        default:
          return { error: `unknown action: ${String(a.action)}` };
      }
    },
    false,
    "general",
  );
}

registerAutonomousQaTool();
