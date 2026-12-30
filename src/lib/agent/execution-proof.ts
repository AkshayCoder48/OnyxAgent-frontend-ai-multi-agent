"use client";

/**
 * EXECUTION-PROOF TELEMETRY & DIAGNOSTICS STORE (PRD §8 & §28).
 *
 * Strictly non-sensitive, dev-mode diagnostics fed from real runtime signals:
 *   · recordProofEvent(ev)        — observed SSE events from E2B runner
 *   · recordProofStatus(st)       — polled agent_status.json proof fields
 *   · recordProofDiagnostics(d)   — unified lifecycle, sandbox, checkpoint,
 *                                   backup, recovery, and latency metrics
 *
 * Security rule (PRD §28 / §33): all strings pass through `redactSecrets` so
 * API keys, bearer tokens, or credentials can NEVER appear in diagnostics.
 */
import { create } from "zustand";
import {
  normalizeLifecycleState,
  type ExecutionLifecycleState,
} from "@/lib/agent/execution-lifecycle";
import type { TurnPerfBreakdown } from "@/lib/agent/turn-perf";

/** Runner-vocabulary stream event shape (dev diagnostics panel input).
 *  The browser-owned runtime no longer produces these — the store keeps the
 *  ring buffer so the panel renders a clean idle state. */
export interface SandboxStreamEvent {
  run_id?: string | null;
  i: number;
  ts: number;
  type: string;
  data?: Record<string, unknown> | null;
}

/** Legacy agent-status snapshot shape (dev diagnostics panel input). */
export interface SandboxAgentStatus {
  state?: string;
  status?: string;
  stage?: string;
  round?: number;
  total_rounds?: number;
  max_rounds?: number;
  current_tool?: string;
  finished_at?: number | null;
  error?: string | null;
  error_code?: string;
  run_id?: string;
  started_at?: number;
  completed_at?: number;
  last_progress_at?: number;
  last_heartbeat_at?: number;
  last_update?: number;
  last_token_at?: number | null;
  last_event_id?: number;
  runner_pid?: number;
  provider_request_id?: string;
  exec_id?: string;
  cancel_reason?: string;
  /** idle | connecting | streaming | non_stream | failed. */
  provider_stream?: string;
  first_token_at?: number | null;
  prompt_preview?: string | null;
  degraded?: boolean;
}

export interface ProofEventRow {
  i: number;
  type: string;
  ts: number;
  detail: string;
}

export interface ExecutionDiagnosticsSnapshot {
  executionId: string | null;
  conversationId: string | null;
  lifecycleState: ExecutionLifecycleState | null;
  provider: string | null;
  model: string | null;
  sandboxId: string | null;
  checkpointSeq: number;
  completedToolsCount: number;
  pendingToolsCount: number;
  retryCount: number;
  recoveryAttempts: number;
  failureStage: string | null;
  failureReason: string | null;
  backupStatus: "unconfigured" | "idle" | "backing_up" | "verified" | "failed";
  lastVerifiedBackupId: string | null;
  latency: TurnPerfBreakdown | null;
}

const DEFAULT_DIAGNOSTICS: ExecutionDiagnosticsSnapshot = {
  executionId: null,
  conversationId: null,
  lifecycleState: null,
  provider: null,
  model: null,
  sandboxId: null,
  checkpointSeq: 0,
  completedToolsCount: 0,
  pendingToolsCount: 0,
  retryCount: 0,
  recoveryAttempts: 0,
  failureStage: null,
  failureReason: null,
  backupStatus: "idle",
  lastVerifiedBackupId: null,
  latency: null,
};

const SECRET_PATTERN =
  /(Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|e2b|hf|pk|rk|api|ghp|gho|xoxb|AIza)[_-]?[A-Za-z0-9_-]{12,})/gi;

export function redactSecrets(input: string): string {
  if (!input) return "";
  return input.replace(SECRET_PATTERN, "[REDACTED]");
}

interface ProofState {
  runId: string | null;
  /** Last 60 observed stream events (the SSE bridge's actual deliveries). */
  events: ProofEventRow[];
  /** Latest agent_status.json snapshot (v7+ proof fields included). */
  status: SandboxAgentStatus | null;
  /** Wall-clock of the last status poll recorded. */
  statusAt: number | null;
  /** Structured PRD §28 execution diagnostics snapshot. */
  diagnostics: ExecutionDiagnosticsSnapshot;
  recordEvent: (ev: SandboxStreamEvent) => void;
  recordStatus: (st: SandboxAgentStatus) => void;
  recordDiagnostics: (patch: Partial<ExecutionDiagnosticsSnapshot>) => void;
  reset: (runId: string | null) => void;
}

const RING_LIMIT = 60;

/** Compact one observed event into a redacted panel row. */
function detailFor(ev: SandboxStreamEvent): string {
  const d = (ev.data ?? {}) as Record<string, unknown>;
  let raw = "";
  switch (ev.type) {
    case "provider.request_started":
      raw = `${String(d.model ?? "?")} · stream=${d.stream === true ? "on" : "off"} · tools=${d.tools === true}`;
      break;
    case "provider.stream_connected":
      raw = String(d.content_type ?? "");
      break;
    case "provider.first_token":
      raw = `kind=${String(d.kind ?? "?")}`;
      break;
    case "provider.response_received":
    case "provider.request_failed":
      raw = d.http_status != null ? `HTTP ${String(d.http_status)}` : "";
      break;
    case "provider.request_retry":
      raw = `attempt ${String(d.attempt ?? "?")} · HTTP ${String(d.http_status ?? "—")} · ${String(d.delay_s ?? "?")}s`;
      break;
    case "provider.model_fallback":
      raw = `${String(d.from ?? "?")} → ${String(d.to ?? "?")}`;
      break;
    case "provider.compatibility":
      raw = String(d.mode ?? "");
      break;
    case "provider.continuation_started":
      raw = `round ${String(d.round ?? "?")} · ${String(d.tool_results_in_context ?? "?")} tool results in context`;
      break;
    case "checkpoint.saved":
      raw = `ckpt #${String(d.seq ?? "?")} · round ${String(d.round ?? "?")} · tools=${String(d.completed_tools ?? 0)}`;
      break;
    case "tool.dispatched":
      raw = `${String(d.name ?? "?")} · confirmed`;
      break;
    case "tool.started":
      raw = `${String(d.name ?? "?")} · ${String(d.tool_execution_id ?? "")}`;
      break;
    case "tool.result":
      raw = `${String(d.name ?? "?")} · ${String(d.duration_ms ?? "?")}ms · ${d.replayed ? "replayed" : d.ok === true ? "ok" : "error"}`;
      break;
    case "round.started":
      raw = `round ${String(d.round ?? "?")}/${String(d.total_rounds ?? "?")}`;
      break;
    default:
      raw = "";
  }
  return redactSecrets(raw);
}

export const useExecutionProofStore = create<ProofState>((set) => ({
  runId: null,
  events: [],
  status: null,
  statusAt: null,
  diagnostics: { ...DEFAULT_DIAGNOSTICS },
  recordEvent: (ev) =>
    set((state) => {
      const freshRun = state.runId !== null && ev.run_id != null && ev.run_id !== state.runId;
      const events = freshRun ? [] : [...state.events];
      const diag = freshRun ? { ...DEFAULT_DIAGNOSTICS } : { ...state.diagnostics };
      const d = (ev.data ?? {}) as Record<string, unknown>;

      if (ev.type === "provider.request_started" && typeof d.model === "string") {
        diag.model = redactSecrets(d.model);
        diag.lifecycleState = "WAITING_FOR_PROVIDER";
      } else if (ev.type === "provider.first_token") {
        diag.lifecycleState = "RUNNING";
      } else if (ev.type === "provider.request_retry") {
        diag.retryCount += 1;
      } else if (ev.type === "checkpoint.saved") {
        if (typeof d.seq === "number") diag.checkpointSeq = Math.max(diag.checkpointSeq, d.seq);
        if (typeof d.completed_tools === "number") diag.completedToolsCount = d.completed_tools;
      } else if (ev.type === "tool.started") {
        diag.pendingToolsCount += 1;
        diag.lifecycleState = "WAITING_FOR_TOOL";
      } else if (ev.type === "tool.result") {
        diag.pendingToolsCount = Math.max(0, diag.pendingToolsCount - 1);
        diag.completedToolsCount += 1;
      } else if (ev.type === "run.completed") {
        diag.lifecycleState = "COMPLETED";
        diag.pendingToolsCount = 0;
      } else if (ev.type === "run.cancelled") {
        diag.lifecycleState = "CANCELLED";
        diag.pendingToolsCount = 0;
      } else if (ev.type === "run.failed") {
        diag.lifecycleState = "FAILED";
        diag.failureStage = typeof d.error_code === "string" ? redactSecrets(d.error_code) : "error";
        diag.failureReason = typeof d.error === "string" ? redactSecrets(d.error).slice(0, 200) : null;
      }

      events.push({
        i: ev.i,
        type: ev.type,
        ts: ev.ts,
        detail: detailFor(ev),
      });
      return {
        runId: ev.run_id ?? state.runId,
        events: events.slice(-RING_LIMIT),
        diagnostics: diag,
      };
    }),
  recordStatus: (st) =>
    set((state) => ({
      status: st,
      statusAt: Date.now(),
      runId: st.run_id ?? state.runId,
      diagnostics: {
        ...state.diagnostics,
        lifecycleState: normalizeLifecycleState(st.status, st.stage),
        failureReason: st.error ? redactSecrets(st.error).slice(0, 200) : state.diagnostics.failureReason,
      },
    })),
  recordDiagnostics: (patch) =>
    set((state) => ({
      diagnostics: {
        ...state.diagnostics,
        ...patch,
        ...(patch.failureReason !== undefined
          ? { failureReason: patch.failureReason ? redactSecrets(patch.failureReason).slice(0, 200) : null }
          : {}),
        ...(patch.failureStage !== undefined
          ? { failureStage: patch.failureStage ? redactSecrets(patch.failureStage).slice(0, 80) : null }
          : {}),
      },
    })),
  reset: (runId) =>
    set({
      runId,
      events: [],
      status: null,
      statusAt: null,
      diagnostics: { ...DEFAULT_DIAGNOSTICS },
    }),
}));

/** Imperative recorders for the non-React adoption paths (use-chat). */
export function recordProofEvent(ev: SandboxStreamEvent): void {
  useExecutionProofStore.getState().recordEvent(ev);
}

export function recordProofStatus(st: SandboxAgentStatus): void {
  useExecutionProofStore.getState().recordStatus(st);
}

export function recordProofDiagnostics(patch: Partial<ExecutionDiagnosticsSnapshot>): void {
  useExecutionProofStore.getState().recordDiagnostics(patch);
}
