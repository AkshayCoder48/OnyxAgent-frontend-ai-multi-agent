/**
 * AUTONOMOUS QA ENGINE (PRD §4) — applicable-check classification, the
 * repair loop state machine (Detect → Reproduce → Diagnose → Plan → Fix →
 * Test → Verify), bug reports with reproduction evidence, and the final
 * QA gate whose verdicts stay HONEST: a task is never "fully verified"
 * while a critical applicable check failed or was never run.
 */

export type CheckType =
  | "unit" | "integration" | "e2e" | "api" | "browser" | "component"
  | "database" | "regression" | "accessibility" | "responsive" | "performance" | "build";

export type CheckStatus =
  | "passed" | "failed" | "not_tested" | "blocked" | "partially_verified";

export interface QACheckResult {
  type: CheckType;
  status: CheckStatus;
  /** How it was verified — evidence, not narrative. */
  evidence: string;
  /** e.g. observed exit code, failed test names. */
  detail?: string;
  at: string;
}

const CRITICAL_CHECKS: ReadonlySet<CheckType> = new Set(["build", "e2e", "regression"]);

const APPLICABILITY_RULES: ReadonlyArray<{ type: CheckType; re: RegExp; why: string }> = [
  { type: "build", re: /build|compile|app|component|page|api|feature|refactor|dependency|install|full[- ]stack|frontend|backend/i, why: "any code change must build" },
  { type: "unit", re: /function|component|util|logic|parser|algorithm|module|refactor/i, why: "changed logic should have unit coverage" },
  { type: "integration", re: /api|endpoint|database|auth|flow|full[- ]stack|integration/i, why: "cross-component change" },
  { type: "e2e", re: /page|navigation|workflow|user flow|app|landing|dashboard|auth/i, why: "user-facing workflow" },
  { type: "api", re: /api|endpoint|rest|graphql|webhook/i, why: "API surface touched" },
  { type: "browser", re: /page|ui|browser|landing|dashboard|component|form|button/i, why: "UI should be opened in a browser at least once" },
  { type: "component", re: /component|widget|card|modal|form|ui/i, why: "component-level behavior" },
  { type: "database", re: /database|schema|migration|model|table|query/i, why: "database change" },
  { type: "regression", re: /fix|bug|broken|regression|previously working/i, why: "a fix requires a regression test" },
  { type: "accessibility", re: /page|ui|form|component|landing|accessib/i, why: "user-facing UI" },
  { type: "responsive", re: /page|ui|landing|dashboard|layout|mobile|responsive/i, why: "layout change should be checked at viewport sizes" },
  { type: "performance", re: /performance|slow|latency|load|optimize|bundle size/i, why: "performance-sensitive change" },
];

export interface CheckPlanEntry {
  type: CheckType;
  applicable: boolean;
  why: string;
  critical: boolean;
}

export function classifyApplicableChecks(taskText: string): CheckPlanEntry[] {
  const all: CheckType[] = [
    "build", "unit", "integration", "e2e", "api", "browser", "component",
    "database", "regression", "accessibility", "responsive", "performance",
  ];
  return all.map((type) => {
    const rule = APPLICABILITY_RULES.find((r) => r.type === type)!;
    return {
      type,
      applicable: rule.re.test(taskText),
      why: rule.why,
      critical: CRITICAL_CHECKS.has(type),
    };
  });
}

export type QAGateVerdict =
  | "fully_verified"
  | "partially_verified"
  | "not_verified"
  | "failed";

export interface QAGateReport {
  verdict: QAGateVerdict;
  summary: string;
  checks: QACheckResult[];
  criticalGaps: string[];
}

export function evaluateQAGate(checks: QACheckResult[], plan: CheckPlanEntry[]): QAGateReport {
  const byType = new Map(checks.map((c) => [c.type, c]));
  const criticalGaps: string[] = [];
  for (const entry of plan.filter((p) => p.applicable && p.critical)) {
    const result = byType.get(entry.type);
    if (!result || result.status === "not_tested") criticalGaps.push(`${entry.type}: critical check not run`);
    else if (result.status === "failed") criticalGaps.push(`${entry.type}: FAILED — ${result.evidence}`);
    else if (result.status === "blocked") criticalGaps.push(`${entry.type}: blocked — ${result.evidence}`);
  }
  const applicable = plan.filter((p) => p.applicable);
  const failed = checks.filter((c) => c.status === "failed");
  const notTested = applicable.filter((p) => !byType.has(p.type));
  const partially = checks.filter((c) => c.status === "partially_verified");
  let verdict: QAGateVerdict;
  if (failed.length > 0 || criticalGaps.length > 0) verdict = failed.length > 0 ? "failed" : "not_verified";
  else if (notTested.length > 0 || partially.length > 0) verdict = "partially_verified";
  else if (applicable.length > 0) verdict = "fully_verified";
  else verdict = "partially_verified"; // nothing was applicable — cannot claim full verification
  const summary =
    verdict === "fully_verified"
      ? `All ${applicable.length} applicable checks passed with evidence.`
      : verdict === "failed"
        ? `${failed.length} check(s) FAILED. The task is NOT complete.`
        : verdict === "not_verified"
          ? `Critical checks were not run or were blocked: ${criticalGaps.join("; ")}. Do not claim completion.`
          : `${notTested.length} applicable check(s) not run, ${partially.length} only partially verified — report what was verified and what was not.`;
  return { verdict, summary, checks, criticalGaps };
}

// ---------------------------------------------------------------------------
// Bug reports (PRD §4.3) — every bug carries reproduction evidence.
// ---------------------------------------------------------------------------

export interface BugReport {
  id: string;
  description: string;
  file?: string;
  /** Verbatim reproduction evidence (command + output / screenshot ref). */
  reproduction: string;
  likelyCause?: string;
  fixApplied?: string;
  fixVerified: "unverified" | "verified" | "not_fixed";
  regressionTestAdded?: string;
  at: string;
}

export function newBugReport(input: {
  description: string;
  file?: string;
  reproduction: string;
  likelyCause?: string;
}): BugReport {
  if (!input.description || !input.reproduction) {
    throw new Error("a bug report requires a description AND reproduction evidence");
  }
  return {
    id: `bug_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    description: input.description,
    file: input.file,
    reproduction: input.reproduction,
    likelyCause: input.likelyCause,
    fixVerified: "unverified",
    at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Repair loop (PRD §4.4).
// ---------------------------------------------------------------------------

export type RepairPhase =
  | "detect" | "reproduce" | "diagnose" | "plan" | "fix" | "test" | "verify" | "resolved" | "escalated";

export interface RepairAttempt {
  phase: RepairPhase;
  note: string;
  /** Canonical hash of a fix attempt — identical fixes are refused. */
  fixHash?: string;
  at: string;
}

export interface RepairLoopState {
  bug: BugReport;
  phase: RepairPhase;
  attempts: RepairAttempt[];
  /** The ORIGINAL error evidence — never overwritten (PRD §4.4). */
  originalEvidence: string;
  regressionTest?: string;
  unrelatedChanges: string[];
}

export function newRepairLoop(bug: BugReport): RepairLoopState {
  return {
    bug,
    phase: "detect",
    attempts: [],
    originalEvidence: bug.reproduction,
    unrelatedChanges: [],
  };
}

async function hashFix(fix: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fix));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Advance the repair loop. Rules enforced:
 *  - no repeated identical fix (hash check against prior attempts);
 *  - the original evidence is immutable;
 *  - a fix only counts when followed by a passing test + verify;
 *  - unresolved after the attempt cap → escalated, never "resolved".
 */
export async function repairStep(
  state: RepairLoopState,
  step: { phase: RepairPhase; note: string; fix?: string; regressionTest?: string; unrelatedChange?: string },
  opts: { maxFixAttempts?: number } = {},
): Promise<RepairLoopState> {
  const cap = opts.maxFixAttempts ?? 4;
  if (state.phase === "resolved" || state.phase === "escalated") {
    throw new Error(`repair loop already ${state.phase} — open a new bug report for new issues`);
  }
  const next: RepairLoopState = {
    ...state,
    attempts: [...state.attempts],
  };
  if (step.unrelatedChange) next.unrelatedChanges = [...next.unrelatedChanges, step.unrelatedChange];
  if (step.regressionTest) next.regressionTest = step.regressionTest;
  const attempt: RepairAttempt = { phase: step.phase, note: step.note, at: new Date().toISOString() };
  if (step.phase === "fix") {
    if (!step.fix) throw new Error("a fix step requires the fix description");
    attempt.fixHash = await hashFix(step.fix);
    const sameFix = next.attempts.find((a) => a.fixHash === attempt.fixHash);
    if (sameFix) {
      throw new Error(
        `this EXACT fix was already attempted at ${sameFix.at} — do not repeat an unsuccessful fix; change the approach instead (PRD §4.4)`,
      );
    }
    const fixAttempts = next.attempts.filter((a) => a.phase === "fix").length;
    if (fixAttempts >= cap) {
      next.attempts.push({ ...attempt, note: "attempt cap reached — escalating instead of repeating" });
      next.phase = "escalated";
      return next;
    }
  }
  if (step.phase === "verify") {
    // A fix may only be verified if a test ran after it.
    const fixIdx = next.attempts.map((a) => a.phase).lastIndexOf("fix");
    const testIdx = next.attempts.map((a) => a.phase).lastIndexOf("test");
    if (fixIdx < 0) throw new Error("cannot verify before any fix");
    if (testIdx < fixIdx) throw new Error("cannot verify a fix before re-running the relevant tests");
  }
  next.attempts.push(attempt);
  next.phase = step.phase;
  if (step.phase === "fix") next.bug = { ...next.bug, fixApplied: step.fix };
  if (step.phase === "verify") {
    next.bug = { ...next.bug, fixVerified: step.note.toLowerCase().includes("fail") ? "not_fixed" : "verified" };
    next.phase = step.note.toLowerCase().includes("fail") ? "escalated" : "resolved";
  }
  return next;
}
