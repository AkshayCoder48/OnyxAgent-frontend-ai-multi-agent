/**
 * Runtime integration of the tool-execution reliability wiring —
 * source-level assertions on runtime.ts, the same
 * style the browser-driver tests use (the runtime's dispatch loop is a
 * 600-line closure that can't be unit-invoked; the CONTRACTS are what
 * must not silently regress).
 *
 * MODERNIZED (commit d0f3ac8, "unified minimal tool activity, execution
 * reliability & response quality" PRD): the foreground runtime no longer
 * runs the TS arg-validator / RetryBudget / ExecutionLedger gates
 * ("detection, never silent suppression"). The current contracts:
 *
 *   · every dispatch CLAIMS through the execution registry first —
 *     completed ids replay, running ids never double-dispatch;
 *   · the HITL approval gate runs BEFORE the handler and settles refusals
 *     as failed — never executed;
 *   · repetition is DETECTED (round signatures + registry no-progress
 *     history) and answered with a one-time nudge, then an honest
 *     loop-stop that never re-executes the duplicate calls;
 *   · every settled tool result feeds the registry with its real state;
 *   · final responses are claim-audited against the turn's REAL
 *     executions — unsupported completion claims get an honest note;
 *   · the runner (detached runs) keeps the inline arg-validator +
 *     RetryBudget twin gates and the execution-discipline rules.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RUNTIME_SRC = readFileSync(join(__dirname, "runtime.ts"), "utf8");

describe("runtime.ts — idempotent dispatch gate (modernized PRD Issue 4)", () => {
  it("imports the execution registry, the approval gate and the claim audit", () => {
    expect(RUNTIME_SRC).toContain('} from "@/lib/agent/execution-registry";');
    expect(RUNTIME_SRC).toContain(
      'import { maybeGateToolCall, recordApprovalOutcome } from "@/lib/agent/approval-gate";',
    );
    expect(RUNTIME_SRC).toContain('import {\n  auditExecutionClaims,');
  });

  it("claims BEFORE dispatch — the registry claim precedes the handler execution path", () => {
    const gateAt = RUNTIME_SRC.indexOf("executionRegistry.claimExecution({");
    const handlerAt = RUNTIME_SRC.indexOf("const execHandler = async (): Promise<{", gateAt);
    expect(gateAt).toBeGreaterThan(-1);
    // The claim is the FIRST gate…
    expect(handlerAt).toBeGreaterThan(gateAt);
    // …and the approval gate also precedes the handler execution.
    const approvalAt = RUNTIME_SRC.indexOf("const gate = await maybeGateToolCall({", gateAt);
    expect(approvalAt).toBeGreaterThan(-1);
    expect(handlerAt).toBeGreaterThan(approvalAt);
  });

  it("an already-completed call is never re-executed — its recorded result replays", () => {
    expect(RUNTIME_SRC).toContain('claim.reason === "already_completed"');
    expect(RUNTIME_SRC).toContain("already completed (state: ${recorded.state}) — replaying the recorded result instead of re-executing");
  });

  it("a gated refusal is never executed: honest settle + status error + registry record", () => {
    const gateAt = RUNTIME_SRC.indexOf("const gate = await maybeGateToolCall({");
    const from = RUNTIME_SRC.indexOf("if (gate.verdict !== \"allowed\") {", gateAt);
    const to = RUNTIME_SRC.indexOf("const execHandler = async (): Promise<{", gateAt);
    const gate = RUNTIME_SRC.slice(from, to);
    expect(gate).toContain('executionRegistry.settleExecution(tc.id, "failed", gateResult)');
    expect(gate).toContain('gateStatus === "error" ? "error" : "completed"');
    expect(gate).toContain("// Registry: a denied / un-resolved gate call never executed");
  });
});

describe("runtime.ts — repetition detection + loop guard (modernized PRD Issue 3)", () => {
  it("detects repetition and nudges ONCE before the hard stop (detection, never silent suppression)", () => {
    const nudgeAt = RUNTIME_SRC.indexOf("if (!loopNudged && (roundRepeats >= 3 || narrationRepeats >= 4)) {");
    expect(nudgeAt).toBeGreaterThan(-1);
    expect(RUNTIME_SRC).toContain("messages.push({ role: \"system\", content: LOOP_NUDGE_MESSAGE });");
    // The hard stop: 5 identical rounds / 6 identical narrations end the turn.
    expect(RUNTIME_SRC).toContain("if (roundRepeats >= 5 || narrationRepeats >= 6) {");
    expect(RUNTIME_SRC).toContain("ending the turn with a notice (duplicate calls not re-executed)");
  });

  it("records every settled result into the registry with its real state", () => {
    // Unknown tool → corrective result, settled failed.
    expect(RUNTIME_SRC).toContain(
      'executionRegistry.settleExecution(tc.id, "failed", corrective);',
    );
    // Owned execution → only a real outcome settles "completed".
    expect(RUNTIME_SRC).toContain(
      'status === "error" ? "failed" : "completed",',
    );
    // No-progress detection rides the registry's REAL execution history.
    expect(RUNTIME_SRC).toContain("const loopVerdict = detectNoProgressLoop(");
    expect(RUNTIME_SRC).toContain("executionRegistry.taskHistory(generationId),");
  });

  it("the turn-scope constructs the loop-guard state + registry cleanup", () => {
    expect(RUNTIME_SRC).toMatch(/let roundRepeats = 1;/);
    expect(RUNTIME_SRC).toMatch(/let narrationRepeats = 1;/);
    expect(RUNTIME_SRC).toMatch(/let loopNudged = false;/);
    expect(RUNTIME_SRC).toContain("executionRegistry.cancelInFlight(generationId);");
  });
});

describe("runtime.ts — completion check + evidence-grounded claims (modernized PRD Issue 2)", () => {
  it("the completion check challenges non-final answers, still bounded by the max-challenges guard", () => {
    const from = RUNTIME_SRC.indexOf("if (\n        !loopStopped &&", RUNTIME_SRC.indexOf("COMPLETION CHECK (Persistent Execution PRD §9)"));
    expect(from).toBeGreaterThan(-1);
    const to = RUNTIME_SRC.indexOf("completionChallenges += 1;", from);
    const condition = RUNTIME_SRC.slice(from, to);
    expect(condition).toContain("!looksLikeFinalAnswer(roundResult.content)");
    // ONE challenge per turn (was 2 — user report 2026-12-22: a second
    // challenge only regenerated near-duplicate final answers).
    expect(condition).toContain("completionChallenges < 1");
    // And the challenge message forbids rule-recital + answer repetition.
    expect(RUNTIME_SRC).toContain("Do NOT mention this check or any discipline rule in your reply");
    expect(RUNTIME_SRC).toContain("do NOT repeat a final answer you already gave");
  });

  it("looksLikeFinalAnswer accepts substantive answers that merely end with a benign promise", () => {
    // SUBSTANCE GATE (user report 2026-12-22): a work-reporting answer must
    // not be challenged just because its last sentence looks forward.
    expect(RUNTIME_SRC).toContain("SUBSTANCE GATE");
    expect(RUNTIME_SRC).toContain("pastMarkers > futurePromises");
  });

  it("the final response is claim-audited against the turn's REAL tool executions", () => {
    expect(RUNTIME_SRC).toContain("const claimAudit = auditExecutionClaims(");
    expect(RUNTIME_SRC).toContain("buildClaimCorpus(messages, allToolCalls, opts.userMessage),");
    expect(RUNTIME_SRC).toContain("${rawFinalContent}\\n\\n${claimAudit.notice}");
    // The loop-stop exit gets the same evidence audit.
    expect(RUNTIME_SRC).toContain("const loopClaimAudit = auditExecutionClaims(");
  });

  it("an unsupported completion claim gets an honest appended note — narration is never execution", () => {
    expect(RUNTIME_SRC).toContain("Narration is never execution — an unsupported");
    expect(RUNTIME_SRC).toContain("never a silent success");
    const auditAt = RUNTIME_SRC.indexOf("const claimAudit = auditExecutionClaims(");
    const block = RUNTIME_SRC.slice(auditAt, auditAt + 900);
    expect(block).toContain("unsupported execution claim(s)");
  });

  it("the evidence-over-narration rules live in Onyx.md (PRD 2 §B migration) and the runtime keeps the loop guard", async () => {
    // 2026-12-30: the instruction text MIGRATED from the inline system
    // prompt into Onyx.md (the complete operating manual the lightweight
    // bootstrap points at). The runtime keeps only the LOOP DETECTED guard.
    const onyxMd = await import("node:fs").then((fs) =>
      fs.readFileSync("Onyx.md", "utf8"),
    );
    expect(onyxMd).toContain("never claim a capability ran without its real result in hand");
    expect(onyxMd).toContain("**Citations must be real.**");
    expect(onyxMd).toContain("If you cannot verify a claim, say so plainly instead of inventing support");
    // The bundled copy the sandbox writes must stay in sync with the file.
    const { ONYX_MD } = await import("./onyx-md");
    expect(ONYX_MD).toContain("never claim a capability ran without its real result in hand");
    expect(RUNTIME_SRC).toContain("LOOP DETECTED: your last rounds repeated the exact same narration");
    // The bootstrap must point the model at the manual.
    expect(RUNTIME_SRC).toContain("ONYX.MD — YOUR COMPLETE OPERATING MANUAL");
  });
});
