/**
 * SANDBOX RECOVERY COORDINATOR, PROCESS TRACKER & FAILURE DOMAIN CLASSIFIER
 *
 * Architectural contract:
 *   1. E2B sandbox lifecycle is COMPLETELY DECOUPLED from AI orchestration and
 *      model API calls.
 *   2. Sandbox errors (reset, expiry, disconnect, missing sandbox, envd crash)
 *      are strictly separated from model API errors (401/429/5xx/network).
 *   3. When a sandbox reset occurs mid-tool:
 *        - Emit `sandbox_resetting` / `sandbox_unavailable`
 *        - Preserve execution state, completed tool results, and pending tools
 *        - Attempt reconnect -> or recreate replacement sandbox
 *        - Restore workspace from verified backup
 *        - Reconcile interrupted tools safely:
 *            * already completed in ToolIdempotencyLedger -> replay cached result
 *            * idempotent read tool -> safe single retry
 *            * non-idempotent / side-effectful tool -> report honest uncertain /
 *              interrupted status unless state can be verified (NEVER blindly
 *              re-execute non-idempotent mutations and NEVER fabricate success)
 *        - Return the real result or structured error to the model so the agent
 *          CONTINUES instead of terminating.
 */

import { ToolIdempotencyLedger } from "@/lib/agent/execution-lifecycle";

// ---------------------------------------------------------------------------
// 1. Explicit Recovery States (Master Engineering PRD)
// ---------------------------------------------------------------------------

export const SANDBOX_RECOVERY_STATES = [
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
] as const;

export type SandboxRecoveryState = (typeof SANDBOX_RECOVERY_STATES)[number];

// ---------------------------------------------------------------------------
// 2. Failure Domain Classification (Sandbox vs Model API vs Tool vs User)
// ---------------------------------------------------------------------------

export type FailureDomain =
  | "sandbox_reset"
  | "model_api"
  | "tool_logic"
  | "user_cancelled"
  | "unknown";

export interface ClassifiedFailureDomain {
  domain: FailureDomain;
  isSandboxReset: boolean;
  isModelApiError: boolean;
  retryable: boolean;
  reason: string;
}

const SANDBOX_RESET_PATTERN =
  /\b(?:sandbox.*(?:not found|not running|expired|reset|terminated|closed|disconnected|killed|timeout|paused|unavailable)|noSandbox|no sandbox|envd.*(?:closed|reset|unavailable|refused)|e2b.*(?:disconnected|expired|reset|not found|502|503)|connection to sandbox lost|sandbox_reset)\b/i;

const MODEL_API_PATTERN =
  /\b(?:openai|anthropic|openrouter|model\s+api|chat\/completions|provider\s+(?:error|timeout|rate|unavailable)|rate[_\s-]*limit|too many requests|http\s+(?:401|402|403|429|500|502|503|504|529)|invalid api key|insufficient_quota|context[_\s-]*length|stream.*(?:aborted|idle timeout|eof|closed))\b/i;

export function isSandboxResetError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err ?? "");
  return SANDBOX_RESET_PATTERN.test(msg);
}

export function classifyFailureDomain(input: {
  source: "model" | "sandbox_tool" | "non_sandbox_tool" | "orchestrator";
  error: unknown;
  httpStatus?: number | null;
  abortedByUser?: boolean;
}): ClassifiedFailureDomain {
  if (input.abortedByUser) {
    return {
      domain: "user_cancelled",
      isSandboxReset: false,
      isModelApiError: false,
      retryable: false,
      reason: "Explicitly cancelled by user",
    };
  }

  const msg =
    input.error instanceof Error
      ? input.error.message
      : typeof input.error === "string"
        ? input.error
        : JSON.stringify(input.error ?? "");

  // Source-first discipline: a model API request failing while sandbox is alive
  // MUST NEVER be classified as a sandbox error.
  if (input.source === "model") {
    const status = input.httpStatus ?? null;
    const retryable =
      status === 408 ||
      status === 429 ||
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      status === 529 ||
      /timeout|econnreset|econnrefused|fetch failed|rate limit|overloaded|idle timeout|socket hang up/i.test(msg);
    return {
      domain: "model_api",
      isSandboxReset: false,
      isModelApiError: true,
      retryable,
      reason: `Model API failure${status ? ` (HTTP ${status})` : ""}: ${msg.slice(0, 180)}`,
    };
  }

  if (input.source === "sandbox_tool" && SANDBOX_RESET_PATTERN.test(msg)) {
    return {
      domain: "sandbox_reset",
      isSandboxReset: true,
      isModelApiError: false,
      retryable: true,
      reason: `Sandbox interruption detected: ${msg.slice(0, 180)}`,
    };
  }

  if (SANDBOX_RESET_PATTERN.test(msg)) {
    return {
      domain: "sandbox_reset",
      isSandboxReset: true,
      isModelApiError: false,
      retryable: true,
      reason: `Sandbox interruption detected: ${msg.slice(0, 180)}`,
    };
  }

  if (MODEL_API_PATTERN.test(msg)) {
    return {
      domain: "model_api",
      isSandboxReset: false,
      isModelApiError: true,
      retryable: /429|500|502|503|504|529|timeout|rate limit/i.test(msg),
      reason: `Model API error: ${msg.slice(0, 180)}`,
    };
  }

  return {
    domain: input.source === "sandbox_tool" || input.source === "non_sandbox_tool" ? "tool_logic" : "unknown",
    isSandboxReset: false,
    isModelApiError: false,
    retryable: false,
    reason: msg.slice(0, 180) || "Unknown error",
  };
}

// ---------------------------------------------------------------------------
// 3. Tool Idempotency / Retry Safety Classification
// ---------------------------------------------------------------------------

export type ToolRetrySafety = "idempotent_read" | "non_idempotent";

const IDEMPOTENT_READ_TOOLS = new Set([
  "read_file",
  "list_files",
  "search_files",
  "find_files",
  "grep_files",
  "analyze_workspace",
  "get_file_info",
  "web_search",
  "web_fetch",
  "list_chats",
  "read_todo",
  "list_todos",
  "knowledge_search",
  "knowledge_get",
]);

const SANDBOX_BOUND_TOOLS = new Set([
  "run_terminal",
  "run_python",
  "shell",
  "bash",
  "read_file",
  "create_file",
  "write_file",
  "edit_file",
  "delete_file",
  "list_files",
  "search_files",
  "find_files",
  "grep_files",
  "analyze_workspace",
  "install_package",
]);

export function classifyToolRetrySafety(toolName: string, args?: unknown): ToolRetrySafety {
  const n = toolName.toLowerCase();
  if (IDEMPOTENT_READ_TOOLS.has(n)) return "idempotent_read";
  // Read-only shell inspection commands (e.g. ls, pwd, cat, git status, ps)
  if (n === "run_terminal" || n === "shell" || n === "bash") {
    const cmd =
      args && typeof args === "object" && typeof (args as { command?: unknown }).command === "string"
        ? (args as { command: string }).command.trim()
        : "";
    if (
      cmd &&
      /^(?:ls|pwd|cat|head|tail|wc|find|grep|rg|git\s+(?:status|log|diff|branch)|ps|uname|whoami|env|echo\s+[^>|]+)$/.test(
        cmd,
      ) &&
      !/[>|;&`]|\$\(/.test(cmd)
    ) {
      return "idempotent_read";
    }
  }
  return "non_idempotent";
}

export function isSandboxTool(toolName: string): boolean {
  return SANDBOX_BOUND_TOOLS.has(toolName.toLowerCase());
}

// ---------------------------------------------------------------------------
// 4. Independent Long-Running Process Tracker (Outside E2B)
// ---------------------------------------------------------------------------

export type TrackedProcessStatus =
  | "running"
  | "completed"
  | "failed"
  | "interrupted_by_sandbox_reset"
  | "terminated";

export interface TrackedSandboxProcess {
  process_id: string;
  command_id: string;
  tool_call_id: string;
  sandbox_id: string | null;
  command: string;
  started_at: number;
  updated_at: number;
  status: TrackedProcessStatus;
  output_ref: string;
  exit_code: number | null;
  last_observed_state: string;
}

export class ProcessTracker {
  private readonly processes = new Map<string, TrackedSandboxProcess>();

  start(input: {
    processId?: string;
    commandId: string;
    toolCallId: string;
    sandboxId: string | null;
    command: string;
    now?: number;
  }): TrackedSandboxProcess {
    const now = input.now ?? Date.now();
    const processId = input.processId ?? `proc_${input.commandId}`;
    const entry: TrackedSandboxProcess = {
      process_id: processId,
      command_id: input.commandId,
      tool_call_id: input.toolCallId,
      sandbox_id: input.sandboxId,
      command: input.command.slice(0, 500),
      started_at: now,
      updated_at: now,
      status: "running",
      output_ref: `proc_output:${processId}`,
      exit_code: null,
      last_observed_state: "started",
    };
    this.processes.set(processId, entry);
    return { ...entry };
  }

  finish(processId: string, exitCode: number, lastState = "exited", now = Date.now()): TrackedSandboxProcess | null {
    const p = this.processes.get(processId);
    if (!p) return null;
    p.exit_code = exitCode;
    p.status = exitCode === 0 ? "completed" : "failed";
    p.last_observed_state = lastState;
    p.updated_at = now;
    return { ...p };
  }

  markSandboxReset(oldSandboxId: string | null, now = Date.now()): TrackedSandboxProcess[] {
    const affected: TrackedSandboxProcess[] = [];
    for (const p of this.processes.values()) {
      if (p.status === "running" && (!oldSandboxId || p.sandbox_id === oldSandboxId)) {
        p.status = "interrupted_by_sandbox_reset";
        p.last_observed_state = "sandbox_reset_detected_while_running";
        p.updated_at = now;
        affected.push({ ...p });
      }
    }
    return affected;
  }

  list(): TrackedSandboxProcess[] {
    return [...this.processes.values()].map((p) => ({ ...p }));
  }

  getByToolCallId(toolCallId: string): TrackedSandboxProcess | null {
    for (const p of this.processes.values()) {
      if (p.tool_call_id === toolCallId) return { ...p };
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// 5. Sandbox Recovery Coordinator (Reconnect / Recreate / Restore / Reconcile)
// ---------------------------------------------------------------------------

export interface SandboxHandle {
  sandboxId: string;
  recreated: boolean;
}

export interface WorkspaceRestoreOutcome {
  ok: boolean;
  restored: boolean;
  snapshotId?: string | null;
  restoredFiles?: number;
  error?: string;
}

export interface SandboxLifecycleAdapter {
  /** Attempt to reconnect to an existing sandbox by ID. Returns null if unreachable/expired. */
  reconnectSandbox(sandboxId: string): Promise<SandboxHandle | null>;
  /** Create a fresh replacement sandbox. */
  createReplacementSandbox(): Promise<SandboxHandle>;
  /** Restore workspace files from verified backup into the replacement sandbox. */
  restoreWorkspace(newSandboxId: string): Promise<WorkspaceRestoreOutcome>;
  /** Optional: verify whether an interrupted non-idempotent tool's effect already landed. */
  verifyToolOutcome?(toolName: string, args: unknown, sandboxId: string): Promise<{ verified: boolean; result?: unknown }>;
}

export interface ToolReconciliationOutcome {
  action: "replayed_cached" | "retried_safe_read" | "reported_interrupted_uncertain" | "reported_sandbox_unavailable";
  sandboxId: string | null;
  sandboxRecovered: boolean;
  workspaceRestored: boolean;
  result: unknown;
  ok: boolean;
  recoveryState: SandboxRecoveryState;
}

export interface RecoveryEventEmitter {
  onStateChange?: (state: SandboxRecoveryState, detail?: Record<string, unknown>) => void;
  onEvent?: (
    type:
      | "sandbox.reset_detected"
      | "sandbox.reconnecting"
      | "sandbox.recreated"
      | "workspace.restoring"
      | "workspace.restored"
      | "tool.reconciled"
      | "execution.recovering"
      | "execution.recovered",
    data: Record<string, unknown>,
  ) => void;
}

export class SandboxRecoveryCoordinator {
  private currentSandboxId: string | null;
  private recoveryState: SandboxRecoveryState = "sandbox_available";
  private resetCount = 0;
  private lastRecoveryAt: number | null = null;
  private workspaceRestoredCount = 0;
  private readonly adapter: SandboxLifecycleAdapter;
  private readonly idempotencyLedger: ToolIdempotencyLedger;
  private readonly processTracker: ProcessTracker;
  private readonly emitter: RecoveryEventEmitter;

  constructor(opts: {
    initialSandboxId: string | null;
    adapter: SandboxLifecycleAdapter;
    idempotencyLedger: ToolIdempotencyLedger;
    processTracker: ProcessTracker;
    emitter?: RecoveryEventEmitter;
  }) {
    this.currentSandboxId = opts.initialSandboxId;
    this.adapter = opts.adapter;
    this.idempotencyLedger = opts.idempotencyLedger;
    this.processTracker = opts.processTracker;
    this.emitter = opts.emitter ?? {};
  }

  getSandboxId(): string | null {
    return this.currentSandboxId;
  }

  getRecoveryState(): SandboxRecoveryState {
    return this.recoveryState;
  }

  getStats() {
    return {
      sandboxId: this.currentSandboxId,
      recoveryState: this.recoveryState,
      resetCount: this.resetCount,
      lastRecoveryAt: this.lastRecoveryAt,
      workspaceRestoredCount: this.workspaceRestoredCount,
    };
  }

  private setState(state: SandboxRecoveryState, detail?: Record<string, unknown>) {
    this.recoveryState = state;
    this.emitter.onStateChange?.(state, detail);
  }

  /**
   * Recover the sandbox environment after a reset without EVER terminating the
   * owning agent execution or aborting any in-flight model API call.
   */
  async recoverSandbox(reason: string): Promise<{
    recovered: boolean;
    sandboxId: string | null;
    recreated: boolean;
    workspaceRestored: boolean;
    error?: string;
  }> {
    const previousSandboxId = this.currentSandboxId;
    this.resetCount += 1;

    this.setState("sandbox_resetting", { previousSandboxId, reason });
    this.emitter.onEvent?.("sandbox.reset_detected", {
      previous_sandbox_id: previousSandboxId,
      reason,
      reset_count: this.resetCount,
    });
    this.emitter.onEvent?.("execution.recovering", {
      previous_sandbox_id: previousSandboxId,
      reason,
    });

    // Mark running processes on the old sandbox as interrupted so we never
    // hallucinate that they completed.
    this.processTracker.markSandboxReset(previousSandboxId);

    // 1. Try reconnecting to the existing sandbox first (e.g. auto-resuming pause).
    if (previousSandboxId) {
      this.setState("sandbox_reconnecting", { sandboxId: previousSandboxId });
      this.emitter.onEvent?.("sandbox.reconnecting", { sandbox_id: previousSandboxId });
      try {
        const reconnected = await this.adapter.reconnectSandbox(previousSandboxId);
        if (reconnected) {
          this.currentSandboxId = reconnected.sandboxId;
          this.lastRecoveryAt = Date.now();
          this.setState("sandbox_available", { sandboxId: reconnected.sandboxId, reconnected: true });
          this.emitter.onEvent?.("execution.recovered", {
            sandbox_id: reconnected.sandboxId,
            mode: "reconnected",
            workspace_restored: false,
          });
          return {
            recovered: true,
            sandboxId: reconnected.sandboxId,
            recreated: false,
            workspaceRestored: false,
          };
        }
      } catch {
        // Fall through to replacement sandbox creation.
      }
    }

    // 2. Recreate replacement sandbox.
    this.setState("sandbox_recreating", { previousSandboxId });
    let replacement: SandboxHandle;
    try {
      replacement = await this.adapter.createReplacementSandbox();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.setState("sandbox_unavailable", { error: errMsg });
      return {
        recovered: false,
        sandboxId: null,
        recreated: false,
        workspaceRestored: false,
        error: errMsg,
      };
    }

    this.currentSandboxId = replacement.sandboxId;
    this.emitter.onEvent?.("sandbox.recreated", {
      previous_sandbox_id: previousSandboxId,
      new_sandbox_id: replacement.sandboxId,
    });

    // 3. Restore workspace from verified backup into the replacement sandbox.
    this.setState("workspace_restoring", { sandboxId: replacement.sandboxId });
    this.emitter.onEvent?.("workspace.restoring", { sandbox_id: replacement.sandboxId });

    let workspaceRestored = false;
    try {
      const restore = await this.adapter.restoreWorkspace(replacement.sandboxId);
      workspaceRestored = restore.ok && restore.restored;
      if (workspaceRestored) {
        this.workspaceRestoredCount += 1;
      }
      this.emitter.onEvent?.("workspace.restored", {
        sandbox_id: replacement.sandboxId,
        ok: restore.ok,
        restored: restore.restored,
        snapshot_id: restore.snapshotId ?? null,
        restored_files: restore.restoredFiles ?? 0,
        error: restore.error ?? null,
      });
    } catch (err) {
      this.emitter.onEvent?.("workspace.restored", {
        sandbox_id: replacement.sandboxId,
        ok: false,
        restored: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    this.lastRecoveryAt = Date.now();
    this.setState("sandbox_available", {
      sandboxId: replacement.sandboxId,
      recreated: true,
      workspaceRestored,
    });
    this.emitter.onEvent?.("execution.recovered", {
      sandbox_id: replacement.sandboxId,
      mode: "recreated",
      workspace_restored: workspaceRestored,
    });

    return {
      recovered: true,
      sandboxId: replacement.sandboxId,
      recreated: true,
      workspaceRestored,
    };
  }

  /**
   * Reconcile a sandbox tool call interrupted by a sandbox reset.
   * Guarantees:
   *   - Completed tools in the idempotency ledger are replayed, never duplicated.
   *   - Idempotent read tools retry safely once on the recovered sandbox.
   *   - Non-idempotent tools check optional verification; otherwise return an
   *     honest structured interruption result so the model decides how to verify
   *     or continue — NEVER blindly duplicating mutations and NEVER stopping the agent.
   */
  async reconcileInterruptedTool(input: {
    executionId: string;
    toolCallId: string;
    toolName: string;
    args: unknown;
    resetError: string;
    retryExecutor: (newSandboxId: string) => Promise<unknown>;
  }): Promise<ToolReconciliationOutcome> {
    // 0. Check idempotency ledger first — if already completed, replay cached result.
    const check = this.idempotencyLedger.check(
      input.executionId,
      input.toolCallId,
      input.toolName,
      input.args,
    );
    if (!check.execute && check.reason === "already_completed") {
      this.setState("tool_reconciling", { toolCallId: input.toolCallId, action: "replayed_cached" });
      this.emitter.onEvent?.("tool.reconciled", {
        tool_call_id: input.toolCallId,
        tool_name: input.toolName,
        action: "replayed_cached",
        outcome: "completed_before_reset",
      });
      this.setState("agent_continuing", { toolCallId: input.toolCallId });
      return {
        action: "replayed_cached",
        sandboxId: this.currentSandboxId,
        sandboxRecovered: true,
        workspaceRestored: false,
        result: check.cachedResult ?? "",
        ok: true,
        recoveryState: "agent_continuing",
      };
    }

    // 1. Recover the sandbox (reconnect or recreate + restore workspace).
    const recovery = await this.recoverSandbox(input.resetError);

    this.setState("tool_reconciling", {
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      sandboxRecovered: recovery.recovered,
    });

    if (!recovery.recovered || !recovery.sandboxId) {
      const unavailableResult = {
        ok: false,
        status: "sandbox_unavailable",
        reconciled: true,
        tool_name: input.toolName,
        tool_call_id: input.toolCallId,
        error: {
          code: "SANDBOX_UNAVAILABLE",
          message:
            `The E2B sandbox reset during '${input.toolName}' and could not be recovered immediately ` +
            `(${recovery.error ?? input.resetError}). Execution continues without terminating — ` +
            "you may proceed with non-sandbox steps or report the sandbox blocker honestly.",
        },
      };
      this.emitter.onEvent?.("tool.reconciled", {
        tool_call_id: input.toolCallId,
        tool_name: input.toolName,
        action: "reported_sandbox_unavailable",
        sandbox_recovered: false,
      });
      this.setState("sandbox_unavailable", { toolCallId: input.toolCallId });
      return {
        action: "reported_sandbox_unavailable",
        sandboxId: null,
        sandboxRecovered: false,
        workspaceRestored: false,
        result: unavailableResult,
        ok: false,
        recoveryState: "sandbox_unavailable",
      };
    }

    const safety = classifyToolRetrySafety(input.toolName, input.args);

    // 2. Idempotent read-only tool -> safe to retry ONCE on the recovered sandbox.
    if (safety === "idempotent_read") {
      try {
        const retriedResult = await input.retryExecutor(recovery.sandboxId);
        this.emitter.onEvent?.("tool.reconciled", {
          tool_call_id: input.toolCallId,
          tool_name: input.toolName,
          action: "retried_safe_read",
          sandbox_id: recovery.sandboxId,
          workspace_restored: recovery.workspaceRestored,
          ok: true,
        });
        this.setState("agent_continuing", { toolCallId: input.toolCallId });
        return {
          action: "retried_safe_read",
          sandboxId: recovery.sandboxId,
          sandboxRecovered: true,
          workspaceRestored: recovery.workspaceRestored,
          result: retriedResult,
          ok: true,
          recoveryState: "agent_continuing",
        };
      } catch (retryErr) {
        const errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        const failedRetryResult = {
          ok: false,
          status: "reconcile_retry_failed",
          reconciled: true,
          sandbox_id: recovery.sandboxId,
          workspace_restored: recovery.workspaceRestored,
          error: {
            code: "TOOL_RETRY_FAILED_AFTER_SANDBOX_RECOVERY",
            message: `Sandbox recovered (${recovery.sandboxId}), but retrying '${input.toolName}' failed: ${errMsg}`,
          },
        };
        this.emitter.onEvent?.("tool.reconciled", {
          tool_call_id: input.toolCallId,
          tool_name: input.toolName,
          action: "retried_safe_read",
          sandbox_id: recovery.sandboxId,
          ok: false,
          error: errMsg,
        });
        this.setState("agent_continuing", { toolCallId: input.toolCallId });
        return {
          action: "retried_safe_read",
          sandboxId: recovery.sandboxId,
          sandboxRecovered: true,
          workspaceRestored: recovery.workspaceRestored,
          result: failedRetryResult,
          ok: false,
          recoveryState: "agent_continuing",
        };
      }
    }

    // 3. Non-idempotent tool -> check optional outcome verification before deciding.
    if (this.adapter.verifyToolOutcome) {
      try {
        const verified = await this.adapter.verifyToolOutcome(input.toolName, input.args, recovery.sandboxId);
        if (verified.verified) {
          this.emitter.onEvent?.("tool.reconciled", {
            tool_call_id: input.toolCallId,
            tool_name: input.toolName,
            action: "replayed_cached",
            outcome: "verified_in_restored_workspace",
            sandbox_id: recovery.sandboxId,
          });
          this.setState("agent_continuing", { toolCallId: input.toolCallId });
          return {
            action: "replayed_cached",
            sandboxId: recovery.sandboxId,
            sandboxRecovered: true,
            workspaceRestored: recovery.workspaceRestored,
            result: verified.result ?? { ok: true, verified_after_sandbox_recovery: true },
            ok: true,
            recoveryState: "agent_continuing",
          };
        }
      } catch {
        // Verification failed — fall through to honest uncertain interruption notice.
      }
    }

    // Never blindly duplicate a non-idempotent operation! Return an honest
    // structured reconciliation result so the model can inspect state and continue.
    const interruptedResult = {
      ok: false,
      status: "interrupted_by_sandbox_reset",
      reconciled: true,
      outcome_uncertain: true,
      sandbox_recovered: true,
      new_sandbox_id: recovery.sandboxId,
      workspace_restored: recovery.workspaceRestored,
      tool_name: input.toolName,
      tool_call_id: input.toolCallId,
      note:
        `The E2B sandbox reset while '${input.toolName}' was running. A replacement sandbox (${recovery.sandboxId}) ` +
        `is now available${recovery.workspaceRestored ? " with your workspace restored from backup" : ""}. ` +
        "Because this operation may not be idempotent, it was NOT blindly re-executed. " +
        "Inspect the workspace/state if needed, then continue the task from here.",
    };

    this.emitter.onEvent?.("tool.reconciled", {
      tool_call_id: input.toolCallId,
      tool_name: input.toolName,
      action: "reported_interrupted_uncertain",
      sandbox_id: recovery.sandboxId,
      workspace_restored: recovery.workspaceRestored,
    });
    this.setState("agent_continuing", { toolCallId: input.toolCallId });
    return {
      action: "reported_interrupted_uncertain",
      sandboxId: recovery.sandboxId,
      sandboxRecovered: true,
      workspaceRestored: recovery.workspaceRestored,
      result: interruptedResult,
      ok: false,
      recoveryState: "agent_continuing",
    };
  }
}
