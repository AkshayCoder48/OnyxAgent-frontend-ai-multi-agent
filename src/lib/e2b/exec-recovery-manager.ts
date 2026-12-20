// ============================================================================
// E2B Execution Checkpoint Mirror & Automatic Recovery Manager
//
// ARCHITECTURAL BOUNDARY (NON-NEGOTIABLE):
//   - AI orchestration AND model API calls ALWAYS remain inside E2B
//     (headless_runner.py).
//   - This module NEVER runs an agent loop and NEVER calls any LLM API.
//   - Its sole responsibilities are:
//       1. Mirroring E2B execution checkpoints (checkpoint.json, history.json,
//          tool_ledger.json, meta.json, events.jsonl, and run.json) outside the
//          sandbox strictly for durability & recovery if the E2B sandbox is
//          permanently destroyed or reset.
//       2. Coordinating E2B sandbox recovery:
//            - Temporary interruption (paused / disconnected): reconnect to
//              existing sandbox, extend timeout, reuse live runner in place or
//              relaunch runner from checkpoint inside the SAME sandbox.
//            - Permanent sandbox loss (destroyed / expired / reset): provision
//              a replacement E2B sandbox, restore verified workspace backup,
//              restore persisted execution checkpoint files into
//              /home/user/.onyx/exec/<exec_id>/, and relaunch headless_runner.py
//              inside the replacement E2B sandbox to continue the SAME logical
//              execution from its last verified checkpoint.
//       3. Capturing structured, secret-free diagnostics across Sandbox,
//          Orchestration, Model, Tool, and Cancellation domains.
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { Sandbox } from "@e2b/code-interpreter";
import { buildDetachedSpawnCommand } from "@/lib/e2b/detached-spawn";
import {
  RUNNER_PATH,
  deployHeadlessRunner,
} from "@/lib/e2b/headless-agent";
import { EXEC_ROOT, EXECUTION_TIMEOUTS, redactDeep } from "@/lib/e2b/exec-controller";
import {
  getBackupStatus,
  resolveConfiguredBackupAdapter,
  restoreSandboxWorkspace,
  sanitizeWorkspaceKey,
  type WorkspaceBackupStorageAdapter,
} from "@/lib/e2b/workspace-backup";

// ---------------------------------------------------------------------------
// Structured Diagnostics (Zero Secrets)
// ---------------------------------------------------------------------------

export type DiagnosticCategory =
  | "sandbox"
  | "orchestration"
  | "model"
  | "tool"
  | "cancellation";

export interface ExecutionDiagnosticEntry {
  ts: number;
  category: DiagnosticCategory;
  event: string;
  executionId: string;
  sandboxId?: string | null;
  detail?: Record<string, unknown>;
}

export interface CancellationDiagnosticInput {
  executionId: string;
  abortControllerId: string;
  source:
    | "user_stop"
    | "browser_disconnect"
    | "sse_close"
    | "tool_timeout"
    | "component_unmount"
    | "pagehide"
    | "visibilitychange";
  reason: string;
  affectedOperation: string;
  terminatedAgentLoop: boolean;
  sandboxId?: string | null;
}

const MAX_DIAGNOSTICS_PER_EXEC = 200;

export class ExecutionDiagnosticsLog {
  private entries = new Map<string, ExecutionDiagnosticEntry[]>();

  record(entry: ExecutionDiagnosticEntry): void {
    const safeEntry: ExecutionDiagnosticEntry = {
      ts: entry.ts || Date.now(),
      category: entry.category,
      event: entry.event,
      executionId: entry.executionId,
      sandboxId: entry.sandboxId ?? null,
      detail: entry.detail
        ? (redactDeep(entry.detail) as Record<string, unknown>)
        : undefined,
    };
    const list = this.entries.get(entry.executionId) ?? [];
    list.push(safeEntry);
    if (list.length > MAX_DIAGNOSTICS_PER_EXEC) {
      list.splice(0, list.length - MAX_DIAGNOSTICS_PER_EXEC);
    }
    this.entries.set(entry.executionId, list);
  }

  recordSandbox(
    executionId: string,
    event: string,
    sandboxId: string | null,
    detail?: Record<string, unknown>,
  ): void {
    this.record({ ts: Date.now(), category: "sandbox", event, executionId, sandboxId, detail });
  }

  recordOrchestration(
    executionId: string,
    event: string,
    sandboxId: string | null,
    detail?: Record<string, unknown>,
  ): void {
    this.record({ ts: Date.now(), category: "orchestration", event, executionId, sandboxId, detail });
  }

  recordModel(
    executionId: string,
    event: string,
    sandboxId: string | null,
    detail: { request_id?: string | null; outcome?: string; persisted?: boolean; [k: string]: unknown },
  ): void {
    this.record({ ts: Date.now(), category: "model", event, executionId, sandboxId, detail });
  }

  recordTool(
    executionId: string,
    event: string,
    sandboxId: string | null,
    detail: { tool_call_id?: string | null; tool_name?: string; outcome?: string; [k: string]: unknown },
  ): void {
    this.record({ ts: Date.now(), category: "tool", event, executionId, sandboxId, detail });
  }

  recordCancellation(input: CancellationDiagnosticInput): void {
    this.record({
      ts: Date.now(),
      category: "cancellation",
      event: `cancel.${input.source}`,
      executionId: input.executionId,
      sandboxId: input.sandboxId ?? null,
      detail: {
        abort_controller_id: input.abortControllerId,
        source: input.source,
        reason: input.reason,
        affected_operation: input.affectedOperation,
        terminated_agent_loop: input.terminatedAgentLoop,
      },
    });
  }

  list(executionId: string): ExecutionDiagnosticEntry[] {
    return [...(this.entries.get(executionId) ?? [])];
  }

  clear(executionId?: string): void {
    if (executionId) this.entries.delete(executionId);
    else this.entries.clear();
  }
}

export const globalExecutionDiagnostics = new ExecutionDiagnosticsLog();

// ---------------------------------------------------------------------------
// External Durable Checkpoint Mirror (Strictly Persistence & Recovery)
// ---------------------------------------------------------------------------

export interface MirroredExecutionBundle {
  executionId: string;
  conversationId: string | null;
  sandboxMode: "shared" | "separate";
  lastSandboxId: string | null;
  workspaceKey: string;
  /** Stored server-side ONLY to relaunch headless_runner.py inside a
   *  replacement E2B sandbox. NEVER returned to clients or logged. */
  runConfig: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
  checkpoint: Record<string, unknown> | null;
  history: unknown[] | null;
  toolLedger: Record<string, unknown> | null;
  eventsJsonl: string;
  lastEventSeq: number;
  cancelledByUser: boolean;
  recoveryAttempts: number;
  maxRecoveryAttempts: number;
  lastRecoveryAt: number | null;
  recoveryHistory: Array<{
    attempt: number;
    ts: number;
    mode: string;
    previousSandboxId: string | null;
    newSandboxId: string | null;
    lastCompletedStep: string | null;
    workspaceRestored: boolean;
  }>;
  updatedAt: number;
}

export interface SanitizedExecutionMirrorSummary {
  executionId: string;
  conversationId: string | null;
  lastSandboxId: string | null;
  hasRunConfig: boolean;
  hasCheckpoint: boolean;
  lastCompletedStep: string | null;
  agentIteration: number;
  modelRequestId: string | null;
  completedToolsCount: number;
  historyLength: number;
  lastEventSeq: number;
  cancelledByUser: boolean;
  recoveryAttempts: number;
  maxRecoveryAttempts: number;
  updatedAt: number;
}

const VALID_EXEC_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const DEFAULT_MAX_RECOVERY_ATTEMPTS = 4;
const MAX_MIRROR_BUNDLES = 200;
const DEFAULT_MIRROR_SYNC_THROTTLE_MS = 2_000;

export function extractCheckpointPayload(
  raw: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  if (raw.payload && typeof raw.payload === "object") {
    return raw.payload as Record<string, unknown>;
  }
  return raw;
}

export class ExecCheckpointMirrorStore {
  private bundles = new Map<string, MirroredExecutionBundle>();
  private lastSyncAt = new Map<string, number>();
  private diskDir: string | null;

  constructor(opts?: { diskDir?: string | null }) {
    if (opts && "diskDir" in opts) {
      this.diskDir = opts.diskDir ?? null;
    } else {
      const envDir = process.env.ONYX_EXEC_MIRROR_DIR?.trim();
      this.diskDir = envDir || path.join(os.tmpdir(), "onyx-exec-mirror");
    }
  }

  private diskFilePath(executionId: string): string | null {
    if (!this.diskDir || !VALID_EXEC_ID_RE.test(executionId)) return null;
    return path.join(this.diskDir, `${executionId}.json`);
  }

  private persistToDisk(bundle: MirroredExecutionBundle): void {
    const filePath = this.diskFilePath(bundle.executionId);
    if (!filePath || !this.diskDir) return;
    try {
      fs.mkdirSync(this.diskDir, { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(bundle), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {
      // Serverless / read-only FS environments rely on in-memory mirror gracefully.
    }
  }

  private loadFromDisk(executionId: string): MirroredExecutionBundle | null {
    const filePath = this.diskFilePath(executionId);
    if (!filePath) return null;
    try {
      if (!fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as MirroredExecutionBundle;
      if (parsed && parsed.executionId === executionId) {
        this.bundles.set(executionId, parsed);
        return parsed;
      }
    } catch {
      // Ignore corrupt/unreadable mirror files
    }
    return null;
  }

  private evictIfNeeded(): void {
    if (this.bundles.size <= MAX_MIRROR_BUNDLES) return;
    let oldestId: string | null = null;
    let oldestTs = Infinity;
    for (const [id, b] of this.bundles.entries()) {
      if (b.updatedAt < oldestTs) {
        oldestTs = b.updatedAt;
        oldestId = id;
      }
    }
    if (oldestId) {
      this.bundles.delete(oldestId);
      this.lastSyncAt.delete(oldestId);
    }
  }

  saveInitialRun(opts: {
    executionId: string;
    conversationId?: string | null;
    sandboxMode?: "shared" | "separate";
    sandboxId: string;
    runConfig: Record<string, unknown>;
    meta?: Record<string, unknown> | null;
    maxRecoveryAttempts?: number;
  }): MirroredExecutionBundle {
    if (!VALID_EXEC_ID_RE.test(opts.executionId)) {
      throw new Error(`Invalid executionId: ${opts.executionId}`);
    }
    const existing = this.getBundle(opts.executionId);
    const mode = opts.sandboxMode ?? "shared";
    const convId = opts.conversationId ?? (typeof opts.runConfig.conversation_id === "string" ? opts.runConfig.conversation_id : null);
    const workspaceKey = sanitizeWorkspaceKey(
      mode === "separate" && convId ? `conv_${convId}` : "shared_workspace",
    );
    const bundle: MirroredExecutionBundle = {
      executionId: opts.executionId,
      conversationId: convId,
      sandboxMode: mode,
      lastSandboxId: opts.sandboxId,
      workspaceKey,
      runConfig: { ...opts.runConfig, exec_id: opts.executionId, sandbox_id: opts.sandboxId },
      meta: opts.meta ?? existing?.meta ?? null,
      checkpoint: existing?.checkpoint ?? null,
      history: existing?.history ?? null,
      toolLedger: existing?.toolLedger ?? null,
      eventsJsonl: existing?.eventsJsonl ?? "",
      lastEventSeq: existing?.lastEventSeq ?? 0,
      cancelledByUser: false,
      recoveryAttempts: existing?.recoveryAttempts ?? 0,
      maxRecoveryAttempts: opts.maxRecoveryAttempts ?? existing?.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS,
      lastRecoveryAt: existing?.lastRecoveryAt ?? null,
      recoveryHistory: existing?.recoveryHistory ?? [],
      updatedAt: Date.now(),
    };
    this.bundles.set(opts.executionId, bundle);
    this.evictIfNeeded();
    this.persistToDisk(bundle);
    globalExecutionDiagnostics.recordOrchestration(opts.executionId, "mirror.initial_saved", opts.sandboxId, {
      workspaceKey,
      maxRecoveryAttempts: bundle.maxRecoveryAttempts,
    });
    return bundle;
  }

  getBundle(executionId: string): MirroredExecutionBundle | null {
    if (!VALID_EXEC_ID_RE.test(executionId)) return null;
    return this.bundles.get(executionId) ?? this.loadFromDisk(executionId);
  }

  hasRecoverableBundle(executionId: string): boolean {
    const b = this.getBundle(executionId);
    if (!b || b.cancelledByUser) return false;
    const metaState = String(b.meta?.state ?? "");
    if (metaState === "completed" || metaState === "cancelled") return false;
    return Boolean(b.runConfig);
  }

  updateBundle(
    executionId: string,
    patch: Partial<Omit<MirroredExecutionBundle, "executionId">>,
  ): MirroredExecutionBundle | null {
    const current = this.getBundle(executionId);
    if (!current) return null;
    const next: MirroredExecutionBundle = {
      ...current,
      ...patch,
      executionId,
      updatedAt: Date.now(),
    };
    this.bundles.set(executionId, next);
    this.persistToDisk(next);
    return next;
  }

  markUserCancelled(executionId: string, sandboxId?: string | null): void {
    const current = this.getBundle(executionId);
    if (current) {
      this.updateBundle(executionId, {
        cancelledByUser: true,
        meta: { ...(current.meta ?? {}), state: "cancelled", cancel_requested: true },
      });
    }
    globalExecutionDiagnostics.recordCancellation({
      executionId,
      abortControllerId: `user_cancel_${executionId}`,
      source: "user_stop",
      reason: "Explicit user cancellation via exec_cancel",
      affectedOperation: "e2b_orchestration_loop",
      terminatedAgentLoop: true,
      sandboxId: sandboxId ?? current?.lastSandboxId ?? null,
    });
  }

  /**
   * Snapshot live execution files from inside E2B into the external mirror.
   * Throttled by default so frequent SSE/status polls stay fast while still
   * keeping checkpoint.json, history.json, tool_ledger.json, and events.jsonl
   * fresh outside the sandbox.
   */
  async syncFromSandbox(
    sandbox: Pick<Sandbox, "sandboxId" | "files">,
    executionId: string,
    opts?: { force?: boolean; throttleMs?: number },
  ): Promise<MirroredExecutionBundle | null> {
    if (!VALID_EXEC_ID_RE.test(executionId)) return null;
    const now = Date.now();
    const throttleMs = opts?.throttleMs ?? DEFAULT_MIRROR_SYNC_THROTTLE_MS;
    const prevSync = this.lastSyncAt.get(executionId) ?? 0;
    if (!opts?.force && now - prevSync < throttleMs) {
      return this.getBundle(executionId);
    }
    this.lastSyncAt.set(executionId, now);

    const dir = `${EXEC_ROOT}/${executionId}`;
    const readText = async (p: string): Promise<string | null> => {
      try {
        return await sandbox.files.read(p, { format: "text" });
      } catch {
        return null;
      }
    };
    const parseJson = <T>(raw: string | null): T | null => {
      if (!raw) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    };

    const [metaRaw, ckptRaw, historyRaw, ledgerRaw, eventsRaw, runRaw] = await Promise.all([
      readText(`${dir}/meta.json`),
      readText(`${dir}/checkpoint.json`),
      readText(`${dir}/history.json`),
      readText(`${dir}/tool_ledger.json`),
      readText(`${dir}/events.jsonl`),
      this.getBundle(executionId)?.runConfig ? Promise.resolve(null) : readText(`${dir}/run.json`),
    ]);

    const meta = parseJson<Record<string, unknown>>(metaRaw);
    const checkpoint = parseJson<Record<string, unknown>>(ckptRaw);
    const history = parseJson<unknown[]>(historyRaw);
    const toolLedger = parseJson<Record<string, unknown>>(ledgerRaw);
    const runConfig = parseJson<Record<string, unknown>>(runRaw);

    if (!meta && !checkpoint && !history && !toolLedger && !eventsRaw && !runConfig) {
      return this.getBundle(executionId);
    }

    let lastEventSeq = this.getBundle(executionId)?.lastEventSeq ?? 0;
    if (eventsRaw) {
      for (const line of eventsRaw.split("\n")) {
        const t = line.trim();
        if (!t) continue;
        try {
          const ev = JSON.parse(t) as { i?: number };
          if (typeof ev.i === "number" && ev.i > lastEventSeq) {
            lastEventSeq = ev.i;
          }
        } catch {
          // ignore torn trailing line
        }
      }
    }

    const existing = this.getBundle(executionId);
    if (!existing) {
      const convId =
        typeof meta?.conversation_id === "string"
          ? meta.conversation_id
          : typeof runConfig?.conversation_id === "string"
            ? runConfig.conversation_id
            : null;
      const created: MirroredExecutionBundle = {
        executionId,
        conversationId: convId,
        sandboxMode: "shared",
        lastSandboxId: sandbox.sandboxId,
        workspaceKey: sanitizeWorkspaceKey("shared_workspace"),
        runConfig: runConfig ?? null,
        meta,
        checkpoint,
        history: Array.isArray(history) ? history : null,
        toolLedger,
        eventsJsonl: eventsRaw ?? "",
        lastEventSeq,
        cancelledByUser: String(meta?.state ?? "") === "cancelled",
        recoveryAttempts: typeof meta?.recovery_attempts === "number" ? meta.recovery_attempts : 0,
        maxRecoveryAttempts: DEFAULT_MAX_RECOVERY_ATTEMPTS,
        lastRecoveryAt: null,
        recoveryHistory: [],
        updatedAt: Date.now(),
      };
      this.bundles.set(executionId, created);
      this.evictIfNeeded();
      this.persistToDisk(created);
      return created;
    }

    const updated = this.updateBundle(executionId, {
      lastSandboxId: sandbox.sandboxId,
      ...(runConfig && !existing.runConfig ? { runConfig } : {}),
      ...(meta ? { meta } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(Array.isArray(history) ? { history } : {}),
      ...(toolLedger ? { toolLedger } : {}),
      ...(eventsRaw !== null ? { eventsJsonl: eventsRaw, lastEventSeq } : {}),
      ...(String(meta?.state ?? "") === "cancelled" ? { cancelledByUser: true } : {}),
    });
    return updated;
  }

  getSanitizedSummary(executionId: string): SanitizedExecutionMirrorSummary | null {
    const b = this.getBundle(executionId);
    if (!b) return null;
    const payload = extractCheckpointPayload(b.checkpoint);
    return {
      executionId: b.executionId,
      conversationId: b.conversationId,
      lastSandboxId: b.lastSandboxId,
      hasRunConfig: Boolean(b.runConfig),
      hasCheckpoint: Boolean(payload),
      lastCompletedStep:
        typeof payload?.last_completed_step === "string"
          ? payload.last_completed_step
          : typeof payload?.stage === "string"
            ? payload.stage
            : null,
      agentIteration:
        typeof payload?.agent_iteration === "number"
          ? payload.agent_iteration
          : typeof payload?.round === "number"
            ? payload.round
            : 0,
      modelRequestId:
        typeof payload?.model_request_id === "string" ? payload.model_request_id : null,
      completedToolsCount: b.toolLedger ? Object.keys(b.toolLedger).length : 0,
      historyLength: Array.isArray(b.history) ? b.history.length : 0,
      lastEventSeq: b.lastEventSeq,
      cancelledByUser: b.cancelledByUser,
      recoveryAttempts: b.recoveryAttempts,
      maxRecoveryAttempts: b.maxRecoveryAttempts,
      updatedAt: b.updatedAt,
    };
  }

  clear(executionId?: string): void {
    if (executionId) {
      this.bundles.delete(executionId);
      this.lastSyncAt.delete(executionId);
      const fp = this.diskFilePath(executionId);
      if (fp) {
        try {
          if (fs.existsSync(fp)) fs.unlinkSync(fp);
        } catch {
          // ignore
        }
      }
    } else {
      this.bundles.clear();
      this.lastSyncAt.clear();
    }
  }
}

export const globalExecCheckpointMirror = new ExecCheckpointMirrorStore();

/** AI Runner Stability PRD §4.5 — RECOVERY LEASE: a short-lived, in-memory
 *  claim that prevents two concurrent recoveries of the SAME execution
 *  (e.g. two open tabs both seeing a dead sandbox) from each creating a
 *  replacement sandbox + runner. Best-effort by design (per serverless
 *  instance); the pgrep idempotent-launch check and the recovery budget
 *  remain the cross-instance guards. */
const recoveryLeases = new Map<string, number>();

export function claimRecoveryLease(executionId: string, ttlMs = 90_000): boolean {
  const now = Date.now();
  const held = recoveryLeases.get(executionId) ?? 0;
  if (held > now) return false; // another recovery is in flight
  recoveryLeases.set(executionId, now + ttlMs);
  return true;
}

export function releaseRecoveryLease(executionId: string): void {
  recoveryLeases.delete(executionId);
}

/** AI Runner Stability PRD §4/§9 — SERVER-SIDE MIRROR SYNC: reads every
 *  exec dir in the sandbox and mirrors each NON-TERMINAL execution into the
 *  checkpoint mirror store. Piggybacked on the periodic workspace
 *  checkpoint loop so a run keeps mirroring its committed state even with
 *  the user's tab CLOSED (previously the mirror only advanced on
 *  client-driven exec_get/exec_events — a closed tab meant no bundle, and
 *  recovery after a sandbox death failed with no_persisted_checkpoint). */
export async function syncActiveExecMirrors(
  sandbox: Pick<Sandbox, "sandboxId" | "files" | "commands">,
): Promise<string[]> {
  const synced: string[] = [];
  try {
    const listing = await sandbox.commands.run(
      `for d in ${EXEC_ROOT}/*/meta.json; do [ -f "$d" ] || continue; ` +
        `id=$(basename "$(dirname "$d")"); ` +
        `state=$(grep -oE '"state": *"[a-z_]+"' "$d" 2>/dev/null | head -1 | grep -oE '[a-z_]+"$' | tr -d '"'); ` +
        `case "$state" in completed|failed|cancelled|dead_letter|paused|interrupted) ;; *) echo "$id";; esac; done; true`,
      { timeoutMs: 15_000 },
    );
    const ids = (listing.stdout ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => VALID_EXEC_ID_RE.test(l))
      .slice(0, 20);
    for (const id of ids) {
      const bundle = await globalExecCheckpointMirror.syncFromSandbox(sandbox, id, {
        force: true,
      });
      if (bundle) synced.push(id);
    }
  } catch {
    // best-effort — the client-driven syncs still work
  }
  return synced;
}

// ---------------------------------------------------------------------------
// Automatic E2B Sandbox Recovery Manager
// ---------------------------------------------------------------------------

export type RecoveryMode =
  | "reconnected_live"
  | "relaunched_in_same_sandbox"
  | "restored_in_replacement_sandbox"
  | "already_completed"
  | "failed";

export interface RecoverExecutionParams {
  executionId: string;
  lastSandboxId?: string | null;
  conversationId?: string | null;
  sandboxMode?: "shared" | "separate";
  /** Optional fallback run config if server restarted and lost in-memory mirror
   *  (e.g. serverless cold start). Never logged or returned. */
  fallbackRunConfig?: Record<string, unknown> | null;
  /** Optional mirror store override (primarily for deterministic testing). */
  mirrorStore?: ExecCheckpointMirrorStore;
  /** Optional diagnostics log override. */
  diagnostics?: ExecutionDiagnosticsLog;
  /** Optional backup adapter override (defaults to resolveConfiguredBackupAdapter). */
  backupAdapter?: WorkspaceBackupStorageAdapter | null;
  /** Optional max attempts override (defaults to bundle.maxRecoveryAttempts or 4). */
  maxRecoveryAttempts?: number;
  /** Backoff settings for bounded recovery. */
  backoffBaseMs?: number;
  maxBackoffMs?: number;
  /** Skip sleeping during backoff (useful for fast deterministic unit tests). */
  skipBackoffSleep?: boolean;
  /** Connect to an existing sandbox (auto-resumes paused E2B sandboxes). */
  connectSandbox: (sandboxId: string) => Promise<Sandbox | null>;
  /** Provision a replacement E2B sandbox when the original is permanently gone. */
  createReplacementSandbox: () => Promise<Sandbox>;
  /** Optional custom runner deploy hook (defaults to deployHeadlessRunner). */
  deployRunner?: (sandbox: Sandbox) => Promise<boolean>;
}

export interface RecoverExecutionResult {
  recovered: boolean;
  mode: RecoveryMode;
  executionId: string;
  sandboxId: string | null;
  previousSandboxId: string | null;
  resumedInPlace?: boolean;
  resumedFromCheckpoint?: boolean;
  runnerAlive?: boolean;
  terminal?: boolean;
  exhausted?: boolean;
  recoveryAttempt: number;
  maxRecoveryAttempts: number;
  backoffDelayMs?: number;
  lastCompletedStep?: string | null;
  workspaceRestored?: boolean;
  restoredFileCount?: number;
  snapshotId?: string | null;
  reason?: string;
  error?: string;
  preservedState?: {
    lastCompletedStep: string | null;
    agentIteration: number;
    completedToolsCount: number;
    historyLength: number;
  } | null;
  diagnostics: ExecutionDiagnosticEntry[];
}

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);

export function computeRecoveryBackoffMs(
  attempt: number,
  baseMs = 1_500,
  maxMs = 20_000,
): number {
  const safeAttempt = Math.max(1, Math.trunc(attempt));
  return Math.min(maxMs, Math.round(baseMs * Math.pow(2, safeAttempt - 1)));
}

async function probeRunnerAlive(sandbox: Sandbox, dir: string): Promise<boolean> {
  try {
    const probe = await sandbox.commands.run(
      `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
      { timeoutMs: EXECUTION_TIMEOUTS.statusRetrievalMs },
    );
    return (probe.stdout ?? "").trim() === "1";
  } catch {
    // FAIL-OPEN (AI Runner Reliability PRD §8.4): a probe that could NOT
    // run (envd busy under a heavy tool, connect flakiness) must never be
    // classified as "runner dead" — the old `return false` spawned
    // DUPLICATE runners on the same exec dir. Absence of evidence is not
    // evidence of death: treat an errored probe as alive and let the
    // pgrep-verified idempotent-launch guard handle the true-dead case.
    return true;
  }
}

async function readSandboxJson(sandbox: Sandbox, filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await sandbox.files.read(filePath, { format: "text" });
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function fileExistsInSandbox(sandbox: Sandbox, filePath: string): Promise<boolean> {
  try {
    await sandbox.files.read(filePath, { format: "text" });
    return true;
  } catch {
    return false;
  }
}

async function extendSandboxWindow(sandbox: Sandbox): Promise<void> {
  try {
    await sandbox.setTimeout(EXECUTION_TIMEOUTS.sandboxLifetimeMs);
  } catch {
    await sandbox.setTimeout(60 * 60 * 1000).catch(() => {});
  }
}

/**
 * Restore mirrored execution artifacts + launch headless_runner.py v17 inside
 * the target E2B sandbox in checkpoint-resume mode.
 */
async function hydrateAndLaunchInSandbox(opts: {
  sandbox: Sandbox;
  executionId: string;
  previousSandboxId: string | null;
  bundle: MirroredExecutionBundle;
  recoveryAttempt: number;
  deployRunner: (sandbox: Sandbox) => Promise<boolean>;
  diagnostics: ExecutionDiagnosticsLog;
}): Promise<{ started: boolean; error?: string }> {
  const { sandbox, executionId, previousSandboxId, bundle, recoveryAttempt, deployRunner, diagnostics } = opts;
  const dir = `${EXEC_ROOT}/${executionId}`;

  await extendSandboxWindow(sandbox);
  await sandbox.files.makeDir(dir).catch(() => {});

  // FRESHNESS GUARD (Handoff Consistency, PRD §7.1 — the "stale handoff"
  // corruption): the mirror only advances while a stream is open; the
  // sandbox's OWN state files are the live truth. When the sandbox state
  // is NEWER than the mirror bundle (same-sandbox relaunch after the tab
  // closed, or a mirror that lagged a busy runner), DO NOT overwrite it —
  // the old behavior replayed an older checkpoint and re-executed tools
  // the (overwritten) ledger no longer knew about.
  let hydrateState = true;
  let prevMeta = bundle.meta ?? {};
  try {
    const liveCkpt = await readSandboxJson(sandbox, `${dir}/checkpoint.json`);
    const liveMeta = await readSandboxJson(sandbox, `${dir}/meta.json`);
    const stampOf = (raw: Record<string, unknown> | null) =>
      Number(extractCheckpointPayload(raw)?.saved_at ?? 0);
    const liveCkptStamp = stampOf(liveCkpt);
    const bundleCkptStamp = stampOf(bundle.checkpoint ?? null);
    const liveMetaStamp = Number(liveMeta?.updated_at ?? 0);
    const bundleMetaStamp = Number((bundle.meta as Record<string, unknown> | undefined)?.updated_at ?? 0);
    const sandboxIsFresher =
      (liveCkpt !== null && (bundle.checkpoint === undefined || liveCkptStamp > bundleCkptStamp + 500)) ||
      (liveMeta !== null && liveMetaStamp > bundleMetaStamp + 5_000);
    if (sandboxIsFresher) {
      hydrateState = false;
      if (liveMeta) prevMeta = liveMeta;
      diagnostics.recordOrchestration(executionId, "recovery.fresher_sandbox_state_kept", sandbox.sandboxId, {
        liveCkptStamp,
        bundleCkptStamp,
        liveMetaStamp,
        bundleMetaStamp,
      });
    }
  } catch {
    // Unreadable sandbox state → hydrate from the mirror as before.
  }

  // Restore mirrored execution state files (only when the mirror is NOT
  // stale relative to the sandbox — see the freshness guard above)
  const writes: Promise<unknown>[] = [];
  if (hydrateState) {
    if (bundle.checkpoint) {
      writes.push(sandbox.files.write(`${dir}/checkpoint.json`, JSON.stringify(bundle.checkpoint)));
    }
    if (Array.isArray(bundle.history) && bundle.history.length > 0) {
      writes.push(sandbox.files.write(`${dir}/history.json`, JSON.stringify(bundle.history)));
    }
    if (bundle.toolLedger) {
      writes.push(sandbox.files.write(`${dir}/tool_ledger.json`, JSON.stringify(bundle.toolLedger)));
    }
    if (bundle.eventsJsonl) {
      writes.push(sandbox.files.write(`${dir}/events.jsonl`, bundle.eventsJsonl));
    }
  }
  const nextFence = (typeof prevMeta.fencing_token === "number" ? prevMeta.fencing_token : 0) + 1;
  const resumedMeta = {
    ...prevMeta,
    exec_id: executionId,
    conversation_id: bundle.conversationId ?? prevMeta.conversation_id ?? "",
    sandbox_id: sandbox.sandboxId,
    previous_sandbox_id: previousSandboxId,
    state: "recovering",
    stage: "Continuing execution",
    fencing_token: nextFence,
    recovery_attempts: recoveryAttempt,
    lease_owner: sandbox.sandboxId,
    lease_expires_at: Date.now() + EXECUTION_TIMEOUTS.workerLeaseMs,
    heartbeat_at: Date.now(),
    updated_at: Date.now(),
  };
  writes.push(sandbox.files.write(`${dir}/meta.json`, JSON.stringify(resumedMeta)));

  const resumeConfig: Record<string, unknown> = {
    ...(bundle.runConfig ?? {}),
    exec_id: executionId,
    sandbox_id: sandbox.sandboxId,
    previous_sandbox_id: previousSandboxId ?? "",
    resume_from_checkpoint: true,
    recovery_attempt: recoveryAttempt,
  };
  writes.push(sandbox.files.write(`${dir}/run.json`, JSON.stringify(resumeConfig)));

  await Promise.all(writes);
  await deployRunner(sandbox);

  const spawnCmd = buildDetachedSpawnCommand({
    cwd: "/home/user",
    argv: ["python3", RUNNER_PATH, `${dir}/run.json`],
    logPath: `${dir}/runner.log`,
  });

  try {
    const res = await sandbox.commands.run(
      `chmod 600 ${dir}/run.json && ${spawnCmd} && echo started`,
      { cwd: "/home/user", timeoutMs: EXECUTION_TIMEOUTS.statusRetrievalMs },
    );
    const started = (res.stdout ?? "").includes("started") && (res.exitCode ?? 0) === 0;
    diagnostics.recordOrchestration(executionId, "recovery.runner_launched", sandbox.sandboxId, {
      started,
      recoveryAttempt,
      previousSandboxId,
      resumedFromCheckpoint: Boolean(bundle.checkpoint),
    });
    return started ? { started: true } : { started: false, error: res.stderr || "runner did not report started" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.recordOrchestration(executionId, "recovery.runner_launch_failed", sandbox.sandboxId, {
      error: msg,
      recoveryAttempt,
    });
    return { started: false, error: msg };
  }
}

/**
 * AI Runner Stability PRD §4.5 — recovery entry point with the CONCURRENT-
 * RECOVERY LEASE: while one recovery of an execution is in flight, a second
 * caller (another open tab) gets an honest "already in progress" refusal
 * instead of racing a second replacement sandbox + runner. The lease is
 * released the moment this attempt settles, success or failure.
 */
export async function recoverExecutionInE2B(
  params: RecoverExecutionParams,
): Promise<RecoverExecutionResult> {
  const executionId = String(params.executionId ?? "");
  if (!VALID_EXEC_ID_RE.test(executionId)) {
    // Leave the invalid-id handling to the inner implementation.
    return await recoverExecutionInE2BInner(params);
  }
  if (!claimRecoveryLease(executionId)) {
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: params.lastSandboxId ?? null,
      previousSandboxId: params.lastSandboxId ?? null,
      recoveryAttempt: 0,
      maxRecoveryAttempts:
        params.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS,
      reason: "recovery_in_progress",
      error: "Another recovery of this execution is already in flight.",
      diagnostics: [],
    };
  }
  try {
    return await recoverExecutionInE2BInner(params);
  } finally {
    releaseRecoveryLease(executionId);
  }
}

/**
 * Automatic E2B Recovery Coordinator:
 *   1. Temporary interruption -> reconnect to existing sandbox, reuse live
 *      runner in place OR relaunch runner from checkpoint in the SAME sandbox.
 *   2. Permanent sandbox destruction -> create replacement E2B sandbox, restore
 *      verified workspace backup + mirrored checkpoint files, and resume the
 *      SAME logical execution inside E2B.
 *   3. Exhausted budget -> preserve all completed work and return honest failure.
 */
async function recoverExecutionInE2BInner(
  params: RecoverExecutionParams,
): Promise<RecoverExecutionResult> {
  const {
    executionId,
    conversationId = null,
    sandboxMode = "shared",
    connectSandbox,
    createReplacementSandbox,
  } = params;
  const mirror = params.mirrorStore ?? globalExecCheckpointMirror;
  const diagnostics = params.diagnostics ?? globalExecutionDiagnostics;
  const deployRunner = params.deployRunner ?? deployHeadlessRunner;

  if (!VALID_EXEC_ID_RE.test(executionId)) {
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: null,
      previousSandboxId: params.lastSandboxId ?? null,
      recoveryAttempt: 0,
      maxRecoveryAttempts: 0,
      reason: "invalid_execution_id",
      error: `Invalid execution id: ${executionId}`,
      diagnostics: [],
    };
  }

  let bundle = mirror.getBundle(executionId);
  if (!bundle && params.fallbackRunConfig && params.lastSandboxId) {
    bundle = mirror.saveInitialRun({
      executionId,
      conversationId,
      sandboxMode,
      sandboxId: params.lastSandboxId,
      runConfig: params.fallbackRunConfig,
      maxRecoveryAttempts: params.maxRecoveryAttempts,
    });
  }

  const maxAttempts =
    params.maxRecoveryAttempts ?? bundle?.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS;
  const previousSandboxId = params.lastSandboxId ?? bundle?.lastSandboxId ?? null;
  const ckptPayload = extractCheckpointPayload(bundle?.checkpoint);
  const lastCompletedStep =
    typeof ckptPayload?.last_completed_step === "string"
      ? ckptPayload.last_completed_step
      : typeof ckptPayload?.stage === "string"
        ? ckptPayload.stage
        : null;

  // Guard: never resurrect an explicitly user-cancelled execution.
  if (bundle?.cancelledByUser || String(bundle?.meta?.state ?? "") === "cancelled") {
    diagnostics.recordOrchestration(executionId, "recovery.skipped_user_cancelled", previousSandboxId);
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: previousSandboxId,
      previousSandboxId,
      recoveryAttempt: bundle?.recoveryAttempts ?? 0,
      maxRecoveryAttempts: maxAttempts,
      reason: "cancelled_by_user",
      error: "Execution was cancelled by user — automatic recovery skipped.",
      diagnostics: diagnostics.list(executionId),
    };
  }

  diagnostics.recordSandbox(executionId, "recovery.started", previousSandboxId, {
    attemptSoFar: bundle?.recoveryAttempts ?? 0,
    maxAttempts,
    lastCompletedStep,
  });

  // ── PATH A: TEMPORARY INTERRUPTION — RECONNECT EXISTING SANDBOX FIRST ──
  if (previousSandboxId) {
    let existingSandbox: Sandbox | null = null;
    try {
      existingSandbox = await connectSandbox(previousSandboxId);
    } catch (err) {
      diagnostics.recordSandbox(executionId, "sandbox.reconnect_failed", previousSandboxId, {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (existingSandbox) {
      const dir = `${EXEC_ROOT}/${executionId}`;
      await extendSandboxWindow(existingSandbox);
      diagnostics.recordSandbox(executionId, "sandbox.reconnected", existingSandbox.sandboxId, {
        sameSandbox: existingSandbox.sandboxId === previousSandboxId,
      });

      // Sync latest checkpoint/history/ledger from the reconnected sandbox first!
      bundle = (await mirror.syncFromSandbox(existingSandbox, executionId, { force: true })) ?? bundle;

      const [cancelExists, liveMeta, liveResult, runnerAlive] = await Promise.all([
        fileExistsInSandbox(existingSandbox, `${dir}/cancel`),
        readSandboxJson(existingSandbox, `${dir}/meta.json`),
        readSandboxJson(existingSandbox, `${dir}/result.json`),
        probeRunnerAlive(existingSandbox, dir),
      ]);

      if (cancelExists || String(liveMeta?.state ?? "") === "cancelled") {
        mirror.markUserCancelled(executionId, existingSandbox.sandboxId);
        return {
          recovered: false,
          mode: "failed",
          executionId,
          sandboxId: existingSandbox.sandboxId,
          previousSandboxId,
          recoveryAttempt: bundle?.recoveryAttempts ?? 0,
          maxRecoveryAttempts: maxAttempts,
          reason: "cancelled_by_user",
          error: "Execution was cancelled by user.",
          diagnostics: diagnostics.list(executionId),
        };
      }

      if (liveResult || String(liveMeta?.state ?? "") === "completed") {
        diagnostics.recordOrchestration(executionId, "recovery.already_completed", existingSandbox.sandboxId);
        return {
          recovered: true,
          mode: "already_completed",
          executionId,
          sandboxId: existingSandbox.sandboxId,
          previousSandboxId,
          resumedInPlace: true,
          terminal: true,
          recoveryAttempt: bundle?.recoveryAttempts ?? 0,
          maxRecoveryAttempts: maxAttempts,
          lastCompletedStep,
          diagnostics: diagnostics.list(executionId),
        };
      }

      // Runner is STILL ALIVE inside the reconnected/auto-resumed sandbox -> ZERO recreation!
      if (runnerAlive) {
        diagnostics.recordOrchestration(executionId, "recovery.reconnected_live_runner", existingSandbox.sandboxId, {
          recreatedSandbox: false,
          duplicateRunnerAvoided: true,
        });
        return {
          recovered: true,
          mode: "reconnected_live",
          executionId,
          sandboxId: existingSandbox.sandboxId,
          previousSandboxId,
          resumedInPlace: true,
          runnerAlive: true,
          recoveryAttempt: bundle?.recoveryAttempts ?? 0,
          maxRecoveryAttempts: maxAttempts,
          lastCompletedStep,
          diagnostics: diagnostics.list(executionId),
        };
      }

      // Sandbox is alive, runner process died mid-run -> relaunch inside SAME sandbox from checkpoint
      const currentAttempts = bundle?.recoveryAttempts ?? 0;
      if (currentAttempts >= maxAttempts) {
        diagnostics.recordOrchestration(executionId, "recovery.budget_exhausted", existingSandbox.sandboxId, {
          attempts: currentAttempts,
          maxAttempts,
        });
        return {
          recovered: false,
          mode: "failed",
          executionId,
          sandboxId: existingSandbox.sandboxId,
          previousSandboxId,
          exhausted: true,
          recoveryAttempt: currentAttempts,
          maxRecoveryAttempts: maxAttempts,
          reason: "recovery_budget_exhausted",
          error: `Recovery budget exhausted after ${currentAttempts}/${maxAttempts} attempts. Completed work has been preserved.`,
          preservedState: bundle
            ? {
                lastCompletedStep,
                agentIteration: Number(ckptPayload?.agent_iteration ?? ckptPayload?.round ?? 0),
                completedToolsCount: bundle.toolLedger ? Object.keys(bundle.toolLedger).length : 0,
                historyLength: Array.isArray(bundle.history) ? bundle.history.length : 0,
              }
            : null,
          diagnostics: diagnostics.list(executionId),
        };
      }

      if (bundle?.runConfig) {
        const nextAttempt = currentAttempts + 1;
        const delayMs = computeRecoveryBackoffMs(nextAttempt, params.backoffBaseMs, params.maxBackoffMs);
        if (!params.skipBackoffSleep && delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }

        const launched = await hydrateAndLaunchInSandbox({
          sandbox: existingSandbox,
          executionId,
          previousSandboxId,
          bundle,
          recoveryAttempt: nextAttempt,
          deployRunner,
          diagnostics,
        });

        if (launched.started) {
          mirror.updateBundle(executionId, {
            lastSandboxId: existingSandbox.sandboxId,
            recoveryAttempts: nextAttempt,
            lastRecoveryAt: Date.now(),
            recoveryHistory: [
              ...bundle.recoveryHistory,
              {
                attempt: nextAttempt,
                ts: Date.now(),
                mode: "relaunched_in_same_sandbox",
                previousSandboxId,
                newSandboxId: existingSandbox.sandboxId,
                lastCompletedStep,
                workspaceRestored: false,
              },
            ],
          });
          return {
            recovered: true,
            mode: "relaunched_in_same_sandbox",
            executionId,
            sandboxId: existingSandbox.sandboxId,
            previousSandboxId,
            resumedInPlace: true,
            resumedFromCheckpoint: Boolean(bundle.checkpoint),
            runnerAlive: true,
            recoveryAttempt: nextAttempt,
            maxRecoveryAttempts: maxAttempts,
            backoffDelayMs: delayMs,
            lastCompletedStep,
            diagnostics: diagnostics.list(executionId),
          };
        }
      }
    }
  }

  // ── PATH B: PERMANENT SANDBOX LOSS — PROVISION REPLACEMENT E2B SANDBOX ──
  diagnostics.recordSandbox(executionId, "sandbox.reset_detected", previousSandboxId, {
    classification: "permanent_sandbox_loss",
  });

  if (!bundle || !bundle.runConfig) {
    diagnostics.recordOrchestration(executionId, "recovery.no_persisted_checkpoint", previousSandboxId);
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: null,
      previousSandboxId,
      recoveryAttempt: bundle?.recoveryAttempts ?? 0,
      maxRecoveryAttempts: maxAttempts,
      reason: "no_persisted_checkpoint",
      error: "Original sandbox was lost and no persisted execution checkpoint is available to restore.",
      diagnostics: diagnostics.list(executionId),
    };
  }

  if (TERMINAL_STATES.has(String(bundle.meta?.state ?? ""))) {
    return {
      recovered: String(bundle.meta?.state) === "completed",
      mode: String(bundle.meta?.state) === "completed" ? "already_completed" : "failed",
      executionId,
      sandboxId: previousSandboxId,
      previousSandboxId,
      terminal: true,
      recoveryAttempt: bundle.recoveryAttempts,
      maxRecoveryAttempts: maxAttempts,
      lastCompletedStep,
      diagnostics: diagnostics.list(executionId),
    };
  }

  if (bundle.recoveryAttempts >= maxAttempts) {
    diagnostics.recordOrchestration(executionId, "recovery.budget_exhausted", previousSandboxId, {
      attempts: bundle.recoveryAttempts,
      maxAttempts,
    });
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: null,
      previousSandboxId,
      exhausted: true,
      recoveryAttempt: bundle.recoveryAttempts,
      maxRecoveryAttempts: maxAttempts,
      reason: "recovery_budget_exhausted",
      error: `Sandbox recovery exhausted after ${bundle.recoveryAttempts}/${maxAttempts} attempts. Completed work and checkpoint state have been preserved.`,
      preservedState: {
        lastCompletedStep,
        agentIteration: Number(ckptPayload?.agent_iteration ?? ckptPayload?.round ?? 0),
        completedToolsCount: bundle.toolLedger ? Object.keys(bundle.toolLedger).length : 0,
        historyLength: Array.isArray(bundle.history) ? bundle.history.length : 0,
      },
      diagnostics: diagnostics.list(executionId),
    };
  }

  const nextAttempt = bundle.recoveryAttempts + 1;
  const delayMs = computeRecoveryBackoffMs(nextAttempt, params.backoffBaseMs, params.maxBackoffMs);
  if (!params.skipBackoffSleep && delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }

  // Record the attempt immediately so failed provisions still consume bounded budget.
  mirror.updateBundle(executionId, {
    recoveryAttempts: nextAttempt,
    lastRecoveryAt: Date.now(),
  });

  let replacementSandbox: Sandbox;
  try {
    replacementSandbox = await createReplacementSandbox();
    diagnostics.recordSandbox(executionId, "sandbox.replacement_created", replacementSandbox.sandboxId, {
      previousSandboxId,
      recoveryAttempt: nextAttempt,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.recordSandbox(executionId, "sandbox.replacement_failed", previousSandboxId, {
      error: msg,
      recoveryAttempt: nextAttempt,
    });
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: null,
      previousSandboxId,
      exhausted: nextAttempt >= maxAttempts,
      recoveryAttempt: nextAttempt,
      maxRecoveryAttempts: maxAttempts,
      backoffDelayMs: delayMs,
      reason: "replacement_sandbox_creation_failed",
      error: `Could not create replacement E2B sandbox: ${msg}`,
      preservedState: {
        lastCompletedStep,
        agentIteration: Number(ckptPayload?.agent_iteration ?? ckptPayload?.round ?? 0),
        completedToolsCount: bundle.toolLedger ? Object.keys(bundle.toolLedger).length : 0,
        historyLength: Array.isArray(bundle.history) ? bundle.history.length : 0,
      },
      diagnostics: diagnostics.list(executionId),
    };
  }

  // Restore verified workspace backup into the replacement sandbox before relaunching runner
  let workspaceRestored = false;
  let restoredFileCount = 0;
  let snapshotId: string | null = null;
  const adapter =
    params.backupAdapter !== undefined ? params.backupAdapter : resolveConfiguredBackupAdapter();
  if (adapter) {
    try {
      const status = await getBackupStatus({ adapter, workspaceKey: bundle.workspaceKey });
      if (status.hasVerifiedBackup) {
        const restored = await restoreSandboxWorkspace(replacementSandbox, bundle.workspaceKey, {
          adapter,
          forceOverwrite: true,
        });
        if (restored.ok) {
          workspaceRestored = true;
          restoredFileCount = restored.restoredCount;
          snapshotId = restored.snapshotId;
          diagnostics.recordSandbox(executionId, "workspace.restored", replacementSandbox.sandboxId, {
            snapshotId,
            restoredFileCount,
            verified: restored.verified,
          });
        }
      }
    } catch (err) {
      diagnostics.recordSandbox(executionId, "workspace.restore_warning", replacementSandbox.sandboxId, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Hydrate mirrored execution checkpoint + history + tool_ledger + events + run.json
  // and relaunch headless_runner.py v17 inside the replacement E2B sandbox!
  const launched = await hydrateAndLaunchInSandbox({
    sandbox: replacementSandbox,
    executionId,
    previousSandboxId,
    bundle,
    recoveryAttempt: nextAttempt,
    deployRunner,
    diagnostics,
  });

  if (!launched.started) {
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: replacementSandbox.sandboxId,
      previousSandboxId,
      exhausted: nextAttempt >= maxAttempts,
      recoveryAttempt: nextAttempt,
      maxRecoveryAttempts: maxAttempts,
      backoffDelayMs: delayMs,
      workspaceRestored,
      restoredFileCount,
      snapshotId,
      reason: "replacement_runner_launch_failed",
      error: `Replacement sandbox ${replacementSandbox.sandboxId} created, but runner relaunch failed: ${launched.error ?? "unknown"}`,
      preservedState: {
        lastCompletedStep,
        agentIteration: Number(ckptPayload?.agent_iteration ?? ckptPayload?.round ?? 0),
        completedToolsCount: bundle.toolLedger ? Object.keys(bundle.toolLedger).length : 0,
        historyLength: Array.isArray(bundle.history) ? bundle.history.length : 0,
      },
      diagnostics: diagnostics.list(executionId),
    };
  }

  mirror.updateBundle(executionId, {
    lastSandboxId: replacementSandbox.sandboxId,
    recoveryAttempts: nextAttempt,
    lastRecoveryAt: Date.now(),
    recoveryHistory: [
      ...bundle.recoveryHistory,
      {
        attempt: nextAttempt,
        ts: Date.now(),
        mode: "restored_in_replacement_sandbox",
        previousSandboxId,
        newSandboxId: replacementSandbox.sandboxId,
        lastCompletedStep,
        workspaceRestored,
      },
    ],
  });

  return {
    recovered: true,
    mode: "restored_in_replacement_sandbox",
    executionId,
    sandboxId: replacementSandbox.sandboxId,
    previousSandboxId,
    resumedInPlace: false,
    resumedFromCheckpoint: true,
    runnerAlive: true,
    recoveryAttempt: nextAttempt,
    maxRecoveryAttempts: maxAttempts,
    backoffDelayMs: delayMs,
    lastCompletedStep,
    workspaceRestored,
    restoredFileCount,
    snapshotId,
    diagnostics: diagnostics.list(executionId),
  };
}
