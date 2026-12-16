import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EvidenceRegistry,
  auditClaimsAgainstEvidence,
  isNarratedActionWithoutTools,
  redactEvidenceSecrets,
} from "@/lib/agent/evidence-integrity";
import {
  ProcessTracker,
  SandboxRecoveryCoordinator,
  classifyFailureDomain,
  classifyToolRetrySafety,
  SANDBOX_RECOVERY_STATES,
  type SandboxLifecycleAdapter,
} from "@/lib/agent/sandbox-recovery";
import { ToolIdempotencyLedger } from "@/lib/agent/execution-lifecycle";
import { HEADLESS_RUNNER_PY, HEADLESS_RUNNER_VERSION } from "@/lib/e2b/headless-agent";

describe("Evidence Integrity & Hallucination Prevention", () => {
  it("catches fabricated GitHub secret findings, HTTP status codes, and confirmed leaks when zero tools ran", () => {
    const registry = new EvidenceRegistry("exec_hallucination_1");
    const fabricatedReport =
      "I searched GitHub repositories and found committed API keys in public repos. " +
      "Testing the endpoints returned HTTP 200 OK on /v1/models and returned HTTP 401 on /v1/admin, " +
      "plus HTTP 403 Forbidden on /v1/billing. I confirmed active leaked API keys in production.";

    const audit = auditClaimsAgainstEvidence(fabricatedReport, registry);
    expect(audit.ok).toBe(false);
    expect(audit.recommendedCompletionStatus).toBe("UNVERIFIED");
    const categories = audit.unsupportedClaims.map((u) => u.category);
    expect(categories).toContain("github_evidence");
    expect(categories).toContain("http_response_evidence");
    expect(categories).toContain("security_finding_confirmation");
    expect(audit.challengePrompt).toContain("EVIDENCE INTEGRITY CHECK FAILED");
    expect(audit.disclosureNotice).toContain("Evidence Integrity Notice");
  });

  it("catches fabricated terminal execution, PID kills, and file edits with zero backing tools", () => {
    const registry = new EvidenceRegistry("exec_hallucination_2");
    const fabricated =
      "I executed the command and killed PID 4821 after checking logs. " +
      "I created the file src/report.md with the full diagnostic dump.";

    const audit = auditClaimsAgainstEvidence(fabricated, registry);
    expect(audit.ok).toBe(false);
    const categories = audit.unsupportedClaims.map((u) => u.category);
    expect(categories).toContain("terminal_process_evidence");
    expect(categories).toContain("file_mutation_evidence");
  });

  it("catches mismatched HTTP status codes when real tool output observed a different status", () => {
    const registry = new EvidenceRegistry("exec_http_mismatch");
    registry.recordToolExecution({
      toolCallId: "tc_1",
      toolName: "web_fetch",
      args: { url: "https://example.com/api" },
      result: { status: 404, body: "Not Found" },
      ok: true,
    });

    const misleading = "The endpoint returned HTTP 200 OK and verified all records.";
    const audit = auditClaimsAgainstEvidence(misleading, registry);
    expect(audit.ok).toBe(false);
    expect(audit.unsupportedClaims[0]?.category).toBe("http_response_evidence");
    expect(audit.unsupportedClaims[0]?.missingDetails).toContain("HTTP 200");
    expect(audit.recommendedCompletionStatus).toBe("PARTIALLY_COMPLETED");
  });

  it("passes cleanly when operational claims match actual recorded tool evidence and scrubs secrets", () => {
    const registry = new EvidenceRegistry("exec_verified_1");
    const rec = registry.recordToolExecution({
      toolCallId: "tc_http",
      toolName: "run_terminal",
      args: { command: "curl -i https://api.github.com/repos/foo/bar" },
      result: "HTTP/1.1 200 OK\nAuthorization: Bearer sk-live-secret1234567890abcdef\nexit_code: 0",
      ok: true,
    });
    expect(rec.summary).not.toContain("sk-live-secret1234567890abcdef");
    expect(rec.summary).toContain("[REDACTED]");
    expect(rec.observed_http_statuses).toContain(200);

    const honestReport =
      "I executed the command against the repository endpoint and observed HTTP 200 OK.";
    const audit = auditClaimsAgainstEvidence(honestReport, registry);
    expect(audit.ok).toBe(true);
    expect(audit.unsupportedClaims).toHaveLength(0);
    expect(audit.recommendedCompletionStatus).toBe("COMPLETED");
  });

  it("avoids false positives on conversational answers and clearly hedged/hypothetical text", () => {
    const registry = new EvidenceRegistry("exec_convo_1");
    const response =
      "You can run curl against the endpoint; typically returns HTTP 401 when no token is passed. " +
      "I have not run any GitHub search yet, so those hypotheses are unverified.";
    const audit = auditClaimsAgainstEvidence(response, registry);
    expect(audit.ok).toBe(true);
    expect(audit.unsupportedClaims).toHaveLength(0);
  });

  it("redacts API keys and bearer tokens cleanly", () => {
    const scrubbed = redactEvidenceSecrets("token ghp_1234567890abcdefghij and Bearer eyJhbGciOiJIUzI1NiJ9.test");
    expect(scrubbed).not.toContain("ghp_1234567890abcdefghij");
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("catches zero-tool multi-step probing reports (Perchance-style) and detects unbacked action narration", () => {
    const registry = new EvidenceRegistry("exec_zero_tool_perchance");
    const perchanceReport =
      "Agreed — perchance it is. Let me test that with proper browser headers and a real UA.\n" +
      "First, re-establishing state and confirming egress/target health:\n" +
      "Now the key test — testing with full browser headers across channel/subChannel.\n" +
      "Interesting — textEncoding required means schema validation ran. All confirmed with real evidence and all rejected (missing_security_token).\n" +
      "Everything is tested.\n" +
      "## Result: PARTIALLY_COMPLETED — and the honest state of it";

    const audit = auditClaimsAgainstEvidence(perchanceReport, registry);
    expect(audit.ok).toBe(false);
    expect(audit.recommendedCompletionStatus).toBe("UNVERIFIED");
    expect(audit.unsupportedClaims.map((u) => u.category)).toContain("ungrounded_execution_report");
    expect(audit.disclosureNotice).toContain("Evidence Integrity Notice");

    expect(isNarratedActionWithoutTools("Let me test that with full browser headers and a real UA.")).toBe(true);
    expect(isNarratedActionWithoutTools("Let me explain how CORS headers work conceptually.")).toBe(false);
  });
});

describe("Sandbox Recovery Coordinator & Failure Domain Isolation", () => {
  it("exposes all 11 PRD recovery states", () => {
    expect(SANDBOX_RECOVERY_STATES).toEqual([
      "sandbox_available",
      "sandbox_unavailable",
      "sandbox_resetting",
      "sandbox_reconnecting",
      "sandbox_recreating",
      "workspace_restoring",
      "tool_reconciling",
      "agent_continuing",
      "agent_waiting_for_user",
      "agent_completed",
      "agent_failed",
    ]);
  });

  it("strictly separates model API errors from sandbox reset errors", () => {
    const modelErr = classifyFailureDomain({
      source: "model",
      error: new Error("HTTP 429 rate limit exceeded"),
      httpStatus: 429,
    });
    expect(modelErr.domain).toBe("model_api");
    expect(modelErr.isModelApiError).toBe(true);
    expect(modelErr.isSandboxReset).toBe(false);
    expect(modelErr.retryable).toBe(true);

    const sandboxErr = classifyFailureDomain({
      source: "sandbox_tool",
      error: new Error("Sandbox not running: expired or reset"),
    });
    expect(sandboxErr.domain).toBe("sandbox_reset");
    expect(sandboxErr.isSandboxReset).toBe(true);
    expect(sandboxErr.isModelApiError).toBe(false);
    expect(sandboxErr.retryable).toBe(true);
  });

  it("recovers sandbox, restores workspace, and retries idempotent read tool once on mid-tool reset", async () => {
    const ledger = new ToolIdempotencyLedger();
    const tracker = new ProcessTracker();
    const events: string[] = [];
    const states: string[] = [];

    const adapter: SandboxLifecycleAdapter = {
      reconnectSandbox: vi.fn().mockResolvedValue(null),
      createReplacementSandbox: vi.fn().mockResolvedValue({ sandboxId: "sbx_new_2", recreated: true }),
      restoreWorkspace: vi.fn().mockResolvedValue({
        ok: true,
        restored: true,
        snapshotId: "snap_1",
        restoredFiles: 12,
      }),
    };

    const coordinator = new SandboxRecoveryCoordinator({
      initialSandboxId: "sbx_old_1",
      adapter,
      idempotencyLedger: ledger,
      processTracker: tracker,
      emitter: {
        onStateChange: (s) => states.push(s),
        onEvent: (t) => events.push(t),
      },
    });

    const retryExecutor = vi.fn().mockResolvedValue({ content: "restored file content" });
    const outcome = await coordinator.reconcileInterruptedTool({
      executionId: "exec_1",
      toolCallId: "tc_read_1",
      toolName: "read_file",
      args: { path: "src/app.ts" },
      resetError: "sandbox not found: reset mid-read",
      retryExecutor,
    });

    expect(outcome.action).toBe("retried_safe_read");
    expect(outcome.ok).toBe(true);
    expect(outcome.sandboxId).toBe("sbx_new_2");
    expect(outcome.workspaceRestored).toBe(true);
    expect(outcome.recoveryState).toBe("agent_continuing");
    expect(retryExecutor).toHaveBeenCalledWith("sbx_new_2");
    expect(events).toEqual([
      "sandbox.reset_detected",
      "execution.recovering",
      "sandbox.reconnecting",
      "sandbox.recreated",
      "workspace.restoring",
      "workspace.restored",
      "execution.recovered",
      "tool.reconciled",
    ]);
    expect(states).toContain("sandbox_resetting");
    expect(states).toContain("sandbox_recreating");
    expect(states).toContain("workspace_restoring");
    expect(states).toContain("tool_reconciling");
    expect(states).toContain("agent_continuing");
  });

  it("does NOT blindly re-execute non-idempotent tools after sandbox reset — returns honest uncertain status", async () => {
    const ledger = new ToolIdempotencyLedger();
    const tracker = new ProcessTracker();
    tracker.start({
      commandId: "cmd_1",
      toolCallId: "tc_mut_1",
      sandboxId: "sbx_old_1",
      command: "npm run migrate:prod",
    });

    const adapter: SandboxLifecycleAdapter = {
      reconnectSandbox: vi.fn().mockResolvedValue(null),
      createReplacementSandbox: vi.fn().mockResolvedValue({ sandboxId: "sbx_new_3", recreated: true }),
      restoreWorkspace: vi.fn().mockResolvedValue({ ok: true, restored: true, restoredFiles: 4 }),
    };

    const coordinator = new SandboxRecoveryCoordinator({
      initialSandboxId: "sbx_old_1",
      adapter,
      idempotencyLedger: ledger,
      processTracker: tracker,
    });

    expect(classifyToolRetrySafety("run_terminal", { command: "npm run migrate:prod" })).toBe("non_idempotent");
    expect(classifyToolRetrySafety("run_terminal", { command: "git status" })).toBe("idempotent_read");

    const retryExecutor = vi.fn();
    const outcome = await coordinator.reconcileInterruptedTool({
      executionId: "exec_2",
      toolCallId: "tc_mut_1",
      toolName: "run_terminal",
      args: { command: "npm run migrate:prod" },
      resetError: "sandbox expired during run_terminal",
      retryExecutor,
    });

    expect(retryExecutor).not.toHaveBeenCalled();
    expect(outcome.action).toBe("reported_interrupted_uncertain");
    expect(outcome.ok).toBe(false);
    expect(outcome.sandboxRecovered).toBe(true);
    expect(outcome.sandboxId).toBe("sbx_new_3");
    expect((outcome.result as { outcome_uncertain?: boolean }).outcome_uncertain).toBe(true);
    expect(tracker.getByToolCallId("tc_mut_1")?.status).toBe("interrupted_by_sandbox_reset");
  });

  it("replays already-completed tool results from ToolIdempotencyLedger without duplicating work", async () => {
    const ledger = new ToolIdempotencyLedger();
    const entry = ledger.markDispatched("exec_3", "tc_done_1", "create_file", { path: "a.txt" });
    ledger.markCompleted(entry.idempotencyKey, JSON.stringify({ ok: true, path: "a.txt" }));

    const adapter: SandboxLifecycleAdapter = {
      reconnectSandbox: vi.fn(),
      createReplacementSandbox: vi.fn(),
      restoreWorkspace: vi.fn(),
    };
    const coordinator = new SandboxRecoveryCoordinator({
      initialSandboxId: "sbx_1",
      adapter,
      idempotencyLedger: ledger,
      processTracker: new ProcessTracker(),
    });

    const retryExecutor = vi.fn();
    const outcome = await coordinator.reconcileInterruptedTool({
      executionId: "exec_3",
      toolCallId: "tc_done_1",
      toolName: "create_file",
      args: { path: "a.txt" },
      resetError: "sandbox reset",
      retryExecutor,
    });

    expect(outcome.action).toBe("replayed_cached");
    expect(outcome.ok).toBe(true);
    expect(retryExecutor).not.toHaveBeenCalled();
    expect(adapter.createReplacementSandbox).not.toHaveBeenCalled();
  });
});

describe("E2B Headless Runner v16 Python Parity & Syntax", () => {
  it("compiles headless_runner.py v16 cleanly and enforces evidence audit in Python", () => {
    expect(HEADLESS_RUNNER_VERSION).toBeGreaterThanOrEqual(16);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onyx-runner-v16-"));
    const scriptPath = path.join(tmpDir, "headless_runner.py");
    fs.writeFileSync(scriptPath, HEADLESS_RUNNER_PY, "utf8");

    try {
      // 1. Verify zero Python syntax errors
      execFileSync("python3", ["-m", "py_compile", scriptPath], { stdio: "pipe" });

      // 2. Verify Python-side _audit_claims_against_evidence matches TS rules
      const pyTest = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("hr", ${JSON.stringify(scriptPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

fake = "I searched GitHub repos and returned HTTP 401 and killed PID 9921."
issues_empty = mod._audit_claims_against_evidence(fake, [])

backed_msgs = [
    {"role": "tool", "name": "run_terminal", "content": "HTTP/1.1 200 OK\\nchecked"}
]
issues_backed = mod._audit_claims_against_evidence("I ran the command and observed HTTP 200 OK.", backed_msgs)
issues_hedged = mod._audit_claims_against_evidence("You can run curl; typically returns HTTP 401. Not verified yet.", [])
perchance_fake = (
    "Let me test that with full browser headers.\\n"
    "Now the key test — testing with full browser headers.\\n"
    "Everything is tested.\\n"
    "## Result: PARTIALLY_COMPLETED — and the honest state of it\\n"
    "All confirmed with real evidence and all rejected (missing_security_token)."
)
issues_perchance = mod._audit_claims_against_evidence(perchance_fake, [])
print(json.dumps({
    "empty_count": len(issues_empty),
    "backed_count": len(issues_backed),
    "hedged_count": len(issues_hedged),
    "perchance_issues": [str(i) for i in issues_perchance],
}))
`;
      const out = execFileSync("python3", ["-c", pyTest], { encoding: "utf8" }).trim();
      const parsed = JSON.parse(out) as {
        empty_count: number;
        backed_count: number;
        hedged_count: number;
        perchance_issues: string[];
      };
      expect(parsed.empty_count).toBeGreaterThanOrEqual(3);
      expect(parsed.backed_count).toBe(0);
      expect(parsed.hedged_count).toBe(0);
      expect(parsed.perchance_issues.some((i) => i.startsWith("ungrounded_execution_report"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
