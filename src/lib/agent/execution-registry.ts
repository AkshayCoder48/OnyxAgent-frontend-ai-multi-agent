/**
 * CENTRALIZED EXECUTION REGISTRY — PRD Part F (§12–§13).
 *
 * WHY THIS EXISTS: visual compaction must not conceal actual orchestration
 * problems. Duplicate tool executions and unproductive loops are caught at
 * the SOURCE — a module-level registry every dispatch goes through — not in
 * the UI layer.
 *
 * WHAT IT TRACKS (PRD §12): every real execution carries
 *   - tool_call_id  (the idempotency key — a provider tool-call id)
 *   - task_id       (the agent turn / generation this execution belongs to)
 *   - execution_id  (a stable id for THIS registry record)
 *   - session_id    (the chat session / conversation scope)
 *   - parent_task_id (subagent / detached-run parent, when applicable)
 *   - tool name, arguments hash, status, result, retry count
 *   - creation / start / completion timestamps
 *
 * SAFEGUARDS IMPLEMENTED HERE (PRD §12.1–§12.8):
 *   1. Never execute an already-completed tool_call_id again — the recorded
 *      result is replayed to the caller instead.
 *   2. Never dispatch a tool call that is already running — a second
 *      dispatcher waits on the in-flight record and receives the same
 *      result when it lands.
 *   3. Uncertain executions are reconciled BEFORE retrying (the recorded
 *      result, when present, wins over a blind re-dispatch).
 *   4. Successful results are preserved when result delivery fails — the
 *      registry keeps the result so a re-request reads it, never re-runs.
 *   5. Foreground/background handoffs cannot duplicate: claims are keyed by
 *      tool_call_id + task_id, independent of which surface dispatched.
 *   6. Replayed events are deduplicated (seenEvent) so a re-connecting
 *      stream can never inflate execution history or counts.
 *   7. SSE reconnections cannot create duplicate execution records — the
 *      record for a tool_call_id is created at most once.
 *   8. Execution history survives task resumption (snapshot/restore).
 *
 * Different tool-call IDs stay INDEPENDENT even when their tool names and
 * arguments are identical — deduplication is keyed on the call id, never on
 * the payload (PRD §12, final paragraph).
 *
 * NO-PROGRESS LOOP DETECTION (PRD §13) lives here too — thresholds are
 * DETECTION thresholds, not unconditional execution restrictions:
 *   - 3 consecutive identical calls (same tool + same args hash),
 *   - 4 consecutive executions without meaningful progress,
 *   - 3 identical failed retries before requiring a different approach.
 * Before surfacing a verdict the detector inspects the previous execution
 * results (did they reach the model? did they succeed?) and returns a
 * HISTORY NOTE the agent receives alongside the nudge — legitimate
 * iterative development, debugging, testing and file inspection are never
 * silently suppressed (the calls still ran; the agent is only TOLD).
 *
 * Pure state + pure functions — no React, no DOM — importable from the
 * runtime (browser) and from tests (node).
 */

import { nanoid } from "nanoid";

// ── record shape ───────────────────────────────────────────────────────────

/** Lifecycle states of a real execution (PRD §9 — every execution has a
 *  REAL status; "completed" is only ever set by an actual result).
 *  PRD 3 (2026-12-30, retry continuity): "retrying" marks a FAILED record
 *  whose OPERATION is being re-attempted under a fresh tool-call id — the
 *  UI surfaces a retry indicator on the failed card while the new attempt
 *  runs, and the old record settles honestly when the attempt lands. */
export type ExecutionState =
  | "queued"
  | "running"
  | "retrying"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface ExecutionRecord {
  /** Execution id — stable for THIS registry record (nanoid). */
  executionId: string;
  /** The provider tool-call id — the idempotency key. */
  toolCallId: string;
  /** The agent turn / generation this execution belongs to. */
  taskId: string;
  /** Chat session / conversation scope. */
  sessionId: string | null;
  /** Subagent / detached-run parent task, when applicable. */
  parentTaskId: string | null;
  toolName: string;
  /** Stable hash of the arguments (never the raw args). */
  argsHash: string;
  state: ExecutionState;
  /** The recorded result (preserved when delivery fails — §12.4). */
  result: unknown;
  /** How many times this call was re-issued by the provider. */
  retryCount: number;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

/** Stable hash for arguments — deterministic key ordering, bounded size. */
export function hashArgs(args: Record<string, unknown> | undefined | null): string {
  if (!args || typeof args !== "object") return "∅";
  try {
    const stable = JSON.stringify(args, (_k, v) =>
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.keys(v as Record<string, unknown>)
            .sort()
            .reduce<Record<string, unknown>>((acc, key) => {
              acc[key] = (v as Record<string, unknown>)[key];
              return acc;
            }, {})
        : v,
    );
    // Bounded digest: a 32-bit FNV-1a over the stable string — collision
    // risk is irrelevant for loop detection (it only triggers a nudge).
    let h = 0x811c9dc5;
    for (let i = 0; i < stable.length; i++) {
      h ^= stable.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  } catch {
    return "∅";
  }
}

// ── the registry ───────────────────────────────────────────────────────────

/**
 * The centralized registry. A module-level singleton (`executionRegistry`)
 * serves the whole app; the class exists so tests can build isolated
 * instances.
 */
export class ExecutionRegistry {
  /** tool_call_id → record. One record per real execution (§12.7). */
  private byToolCallId = new Map<string, ExecutionRecord>();
  /** task_id → ordered execution records (the task's true history). */
  private byTask = new Map<string, ExecutionRecord[]>();
  /** event-id dedup set — replayed events are seen exactly once (§12.6). */
  private seenEventKeys = new Set<string>();
  /** In-flight waiters: tool_call_id → resolvers. */
  private waiters = new Map<string, Array<(r: ExecutionRecord) => void>>();
  /** Bounded: keep the most recent N records per task. */
  private static readonly MAX_TASK_HISTORY = 500;

  /**
   * THE ATOMIC CLAIM (§12.1–§12.2, §12.5). Call BEFORE dispatching.
   *
   *   ok                  → you own the execution; dispatch it, then
   *                         completeExecution()/failExecution() it.
   *   already_completed   → NEVER execute again. The recorded result is
   *                         attached — replay it to the model (§12.4).
   *   already_running     → NEVER dispatch again. waitForResult() returns
   *                         the in-flight execution's result when it lands.
   */
  claimExecution(input: {
    toolCallId: string;
    taskId: string;
    toolName: string;
    args?: Record<string, unknown> | null;
    sessionId?: string | null;
    parentTaskId?: string | null;
    /** True when the provider re-issued an id it already used (retry). */
    isRetry?: boolean;
  }):
    | { ok: true; record: ExecutionRecord; /** PRD 3: the FAILED record this claim retries (marked "retrying"), when the signature matched. */ retryOf: ExecutionRecord | null }
    | {
        ok: false;
        reason: "already_completed" | "already_running";
        record: ExecutionRecord;
      } {
    const existing = this.byToolCallId.get(input.toolCallId);
    if (existing && existing.taskId !== input.taskId) {
      // ID-REUSING GATEWAYS (2026-12-21 bug-hunt): kilo-style gateways
      // re-issue ids like "call_0_0" across rounds AND turns — the id is
      // NOT unique per call (documented in browser-tool-bridge.ts). A
      // record from a DIFFERENT task must never be replayed into this one
      // (the old turn's result would silently masquerade as this turn's
      // answer). Supersede it: the old task's history keeps its record
      // (settled honestly below if still in flight), and this claim
      // creates a FRESH execution.
      if (existing.state === "running" || existing.state === "queued") {
        this.settleExecution(input.toolCallId, "cancelled", {
          error: {
            code: "SUPERSEDED",
            message: "The provider re-issued this tool-call id for a new task.",
          },
        });
      }
      // fall through: a fresh record is created for THIS task below.
    } else if (existing) {
      if (input.isRetry) existing.retryCount += 1;
      if (existing.state === "completed" || existing.state === "failed") {
        return { ok: false, reason: "already_completed", record: existing };
      }
      // queued / running records never re-dispatch (§12.2).
      if (existing.state === "running" || existing.state === "queued") {
        return { ok: false, reason: "already_running", record: existing };
      }
      // cancelled / timed_out → the caller may re-claim the id (an
      // interrupted task resuming): revive the record as a fresh run.
      existing.state = "running";
      existing.startedAt = Date.now();
      existing.completedAt = null;
      return { ok: true, record: existing, retryOf: null };
    }

    const record: ExecutionRecord = {
      executionId: `exec-${nanoid(10)}`,
      toolCallId: input.toolCallId,
      taskId: input.taskId,
      sessionId: input.sessionId ?? null,
      parentTaskId: input.parentTaskId ?? null,
      toolName: input.toolName,
      argsHash: hashArgs(input.args),
      state: "running",
      result: undefined,
      retryCount: input.isRetry ? 1 : 0,
      createdAt: Date.now(),
      startedAt: Date.now(),
      completedAt: null,
    };
    this.byToolCallId.set(input.toolCallId, record);
    this.pushToTask(record);
    // PRD 3 (retry continuity): a fresh claim that matches a FAILED call's
    // signature within the same task is a RETRY of that failed operation —
    // surface it on the failed record (the new record executes normally).
    const retryOf = this.markMatchingFailedAsRetrying(
      input.taskId,
      input.toolName,
      record.argsHash,
      input.toolCallId,
    );
    return { ok: true, record, retryOf };
  }

  private pushToTask(record: ExecutionRecord): void {
    const list = this.byTask.get(record.taskId) ?? [];
    if (!list.includes(record)) list.push(record);
    if (list.length > ExecutionRegistry.MAX_TASK_HISTORY) {
      const evicted = list.splice(0, list.length - ExecutionRegistry.MAX_TASK_HISTORY);
      for (const r of evicted) this.byToolCallId.delete(r.toolCallId);
    }
    this.byTask.set(record.taskId, list);
  }

  /** PRD 3 (retry continuity): mark a FAILED record as being re-attempted
   *  (a fresh claim with the same tool + args re-issued it). The record
   *  stays in the task history with state "retrying" so the UI can show a
   *  retry indicator on the failed card; it settles to completed/failed
   *  normally when the new attempt lands (the NEW record carries the
   *  outcome). No-ops for unknown ids or non-failed states. */
  markRetrying(toolCallId: string): ExecutionRecord | null {
    const record = this.byToolCallId.get(toolCallId);
    if (!record || record.state !== "failed") return null;
    record.state = "retrying";
    return record;
  }

  /** PRD 3: when a FRESH claim arrives whose (toolName + argsHash) matches a
   *  FAILED record in the SAME task, mark that failed record "retrying" —
   *  the caller gets the fresh record as usual (it will execute), and the
   *  failed attempt's card gains its retry indicator. Returns the marked
   *  record (null when nothing matched). */
  private markMatchingFailedAsRetrying(
    taskId: string,
    toolName: string,
    argsHash: string,
    excludeToolCallId: string,
  ): ExecutionRecord | null {
    const list = this.byTask.get(taskId);
    if (!list) return null;
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i]!;
      if (
        r.toolCallId !== excludeToolCallId &&
        r.state === "failed" &&
        r.toolName === toolName &&
        r.argsHash === argsHash
      ) {
        r.state = "retrying";
        return r;
      }
    }
    return null;
  }

  /** Record the outcome of an owned execution (§12.1: only actual results
   *  establish completion — dispatching a request is NOT completion). */
  settleExecution(
    toolCallId: string,
    state: "completed" | "failed" | "cancelled" | "timed_out",
    result?: unknown,
  ): ExecutionRecord | null {
    const record = this.byToolCallId.get(toolCallId);
    if (!record) return null;
    record.state = state;
    record.result = result;
    record.completedAt = Date.now();
    // PRD 3 (retry continuity): settle any "retrying" records this attempt
    // was retrying — the failed-then-retried operation's OLD card follows
    // the new attempt's outcome (completed → completed; failed → failed),
    // never stuck on "retrying" forever.
    const siblings = this.byTask.get(record.taskId);
    if (siblings) {
      for (const r of siblings) {
        if (
          r !== record &&
          r.state === "retrying" &&
          r.toolName === record.toolName &&
          r.argsHash === record.argsHash
        ) {
          r.state = state;
          r.completedAt = record.completedAt;
        }
      }
    }
    // Wake anyone waiting on the in-flight result (§12.2).
    const waiters = this.waiters.get(toolCallId);
    if (waiters) {
      this.waiters.delete(toolCallId);
      for (const w of waiters) w(record);
    }
    return record;
  }

  /** The record for a tool-call id (null when unknown). */
  getRecord(toolCallId: string): ExecutionRecord | null {
    return this.byToolCallId.get(toolCallId) ?? null;
  }

  /** The task's true execution history, in dispatch order. */
  taskHistory(taskId: string): readonly ExecutionRecord[] {
    return this.byTask.get(taskId) ?? [];
  }

  /**
   * §12.2 — wait for an in-flight execution's result instead of
   * dispatching a duplicate. Resolves with the settled record (or null
   * after the timeout — the caller then reconciles before retrying, §12.3).
   */
  waitForResult(toolCallId: string, timeoutMs = 30_000): Promise<ExecutionRecord | null> {
    const record = this.byToolCallId.get(toolCallId);
    if (!record) return Promise.resolve(null);
    if (record.state !== "running" && record.state !== "queued") {
      return Promise.resolve(record);
    }
    return new Promise((resolve) => {
      const list = this.waiters.get(toolCallId) ?? [];
      list.push(resolve);
      this.waiters.set(toolCallId, list);
      window_safe_setTimeout(() => {
        const current = this.byToolCallId.get(toolCallId);
        const waiters = this.waiters.get(toolCallId);
        if (waiters) {
          this.waiters.set(
            toolCallId,
            waiters.filter((w) => w !== resolve),
          );
        }
        // Timed out while still in flight → resolve with the live record
        // (state running) so the caller can reconcile (§12.3), or the
        // settled record if it landed in the meantime.
        resolve(current ?? record);
      }, timeoutMs);
    });
  }

  // ── replayed-event dedup (§12.6) ──────────────────────────────────────

  /**
   * True the FIRST time a key is seen; false for every replay. SSE
   * reconnections replay their whole backlog — replays must never
   * re-execute anything nor inflate history/counts.
   */
  seenEvent(key: string): boolean {
    if (this.seenEventKeys.has(key)) return false;
    this.seenEventKeys.add(key);
    // Bound the set: the same key never needs to be remembered twice, but a
    // runaway stream must not grow it without limit.
    if (this.seenEventKeys.size > 5_000) {
      this.seenEventKeys.delete(this.seenEventKeys.values().next().value!);
    }
    return true;
  }

  // ── task snapshot / restore (§12.8 — resumption) ───────────────────────

  /** A serializable snapshot of a task's execution history. */
  snapshotTask(taskId: string): ExecutionRecord[] {
    return this.taskHistory(taskId).map((r) => ({ ...r }));
  }

  /** Restore a task's history (after resumption / handoff). Idempotent. */
  restoreTask(taskId: string, records: readonly ExecutionRecord[]): void {
    for (const r of records) {
      const existing = this.byToolCallId.get(r.toolCallId);
      if (existing) continue; // already known — never duplicated
      const copy = { ...r };
      this.byToolCallId.set(copy.toolCallId, copy);
      this.pushToTask(copy);
    }
  }

  /** End-of-turn cleanup: any in-flight records for the task are settled
   *  honestly as cancelled (an interrupted task must not leave phantom
   *  "running" executions in its history). */
  cancelInFlight(taskId: string): ExecutionRecord[] {
    const cancelled: ExecutionRecord[] = [];
    for (const r of this.taskHistory(taskId)) {
      if (r.state === "running" || r.state === "queued") {
        this.settleExecution(r.toolCallId, "cancelled", {
          error: { code: "TASK_INTERRUPTED", message: "The task was interrupted before this tool finished." },
        });
        cancelled.push(r);
      }
    }
    return cancelled;
  }

  /** Test/escape hatch — clears everything. */
  clear(): void {
    this.byToolCallId.clear();
    this.byTask.clear();
    this.seenEventKeys.clear();
    this.waiters.clear();
  }
}

/** window-safe setTimeout (the registry also runs in node tests / workers). */
function window_safe_setTimeout(fn: () => void, ms: number): void {
  const t = setTimeout(fn, ms);
  // Node's Timeout handle is not a number in some environments; unref when
  // possible so a pending wait never holds the process open in tests.
  try {
    (t as unknown as { unref?: () => void }).unref?.();
  } catch {
    /* not a node timer */
  }
}

/** The app-wide singleton. */
export const executionRegistry = new ExecutionRegistry();

// ── no-progress loop detection (PRD §13) ───────────────────────────────────

/** Detection thresholds (PRD §13 suggested initials). */
export const LOOP_THRESHOLDS = {
  /** N consecutive identical calls (same tool + args hash). */
  consecutiveIdenticalCalls: 3,
  /** N consecutive executions without meaningful progress. */
  consecutiveNoProgress: 4,
  /** N identical FAILED retries before requiring a different approach. */
  consecutiveIdenticalFailures: 3,
} as const;

export interface LoopVerdict {
  tripped: boolean;
  /** Which threshold tripped (null when not tripped). */
  reason: "identical_calls" | "no_progress" | "identical_failures" | null;
  /** The offending consecutive run (oldest → newest). */
  run: readonly ExecutionRecord[];
  /**
   * A history note for the agent: what already ran, with what outcome —
   * "Provide relevant history to the agent" (§13.5). The agent is told;
   * nothing is silently suppressed.
   */
  historyNote: string | null;
}

/** Did this record's result carry meaningful progress? A completed call
 *  with a non-error, non-empty result counts; failures and empty/placeholder
 *  payloads do not. Deterministic + shallow — never a deep dump. */
function recordShowsProgress(r: ExecutionRecord): boolean {
  if (r.state !== "completed") return false;
  if (r.result === undefined || r.result === null) return false;
  if (typeof r.result === "string") return r.result.trim().length > 0;
  if (typeof r.result === "object") {
    const env = r.result as Record<string, unknown>;
    if (env.error) return false;
    // An empty envelope ({}, {ok:false}) is not progress.
    return Object.keys(env).length > 0;
  }
  return true;
}

/** One-line digest of a record for the history note (non-sensitive). */
function digestRecord(r: ExecutionRecord): string {
  const status =
    r.state === "completed"
      ? "succeeded"
      : r.state === "failed"
        ? "failed"
        : r.state;
  const dur =
    r.startedAt != null && r.completedAt != null
      ? ` after ${Math.max(0, Math.round((r.completedAt - r.startedAt) / 100) / 10)}s`
      : "";
  const errNote =
    r.state === "failed" && r.result != null && typeof r.result === "object"
      ? ` (${
          String((r.result as Record<string, unknown>).error ?? "error").slice(0, 120)
        })`
      : "";
  return `- ${r.toolName}${errNote ? "" : ""} → ${status}${dur}${errNote}`;
}

/**
 * §13 — inspect the tail of a task's execution history for no-progress
 * loops. The verdict carries the history note; the CALLER decides what to
 * do with it (the runtime injects it as guidance to the agent — legitimate
 * iteration is never blocked, only narrated).
 */
export function detectNoProgressLoop(
  history: readonly ExecutionRecord[],
  thresholds: typeof LOOP_THRESHOLDS = LOOP_THRESHOLDS,
): LoopVerdict {
  const clean: LoopVerdict = { tripped: false, reason: null, run: [], historyNote: null };
  if (history.length === 0) return clean;

  // Work from the TAIL backwards — a loop is about the most recent
  // consecutive run.
  const tail = history.slice(
    -Math.max(
      thresholds.consecutiveIdenticalCalls,
      thresholds.consecutiveNoProgress,
      thresholds.consecutiveIdenticalFailures,
    ),
  );

  // 1) N consecutive identical calls (same tool + args hash).
  const last = tail[tail.length - 1]!;
  const identicalRun: ExecutionRecord[] = [last];
  for (let i = tail.length - 2; i >= 0; i--) {
    const r = tail[i]!;
    if (r.toolName === last.toolName && r.argsHash === last.argsHash) {
      identicalRun.unshift(r);
    } else break;
  }
  if (
    identicalRun.length >= thresholds.consecutiveIdenticalCalls &&
    identicalRun.every((r) => r.state !== "completed" || !recordShowsProgress(r) || true)
  ) {
    // Identical calls are only a loop when they did NOT make visible
    // progress: a run whose members all succeeded with real results is
    // legitimate repetition (e.g. polling) — only flag when at least one
    // of the identical calls failed or returned nothing meaningful.
    const anyStalled = identicalRun.some((r) => !recordShowsProgress(r));
    if (anyStalled) {
      return {
        tripped: true,
        reason: "identical_calls",
        run: identicalRun,
        historyNote: buildHistoryNote(identicalRun, thresholds.consecutiveIdenticalCalls),
      };
    }
  }

  // 2) N consecutive executions without meaningful progress.
  const noProgressRun: ExecutionRecord[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const r = tail[i]!;
    if (!recordShowsProgress(r)) noProgressRun.unshift(r);
    else break;
  }
  if (noProgressRun.length >= thresholds.consecutiveNoProgress) {
    return {
      tripped: true,
      reason: "no_progress",
      run: noProgressRun,
      historyNote: buildHistoryNote(noProgressRun, thresholds.consecutiveNoProgress),
    };
  }

  // 3) N identical failed retries.
  const failedRun: ExecutionRecord[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const r = tail[i]!;
    if (r.state === "failed" && r.toolName === last.toolName && r.argsHash === last.argsHash) {
      failedRun.unshift(r);
    } else break;
  }
  if (failedRun.length >= thresholds.consecutiveIdenticalFailures) {
    return {
      tripped: true,
      reason: "identical_failures",
      run: failedRun,
      historyNote: buildHistoryNote(failedRun, thresholds.consecutiveIdenticalFailures),
    };
  }

  return clean;
}

function buildHistoryNote(run: readonly ExecutionRecord[], n: number): string {
  const lines = run.map(digestRecord).join("\n");
  return (
    `The last ${run.length} executions show no meaningful progress ` +
    `(threshold: ${n}). Recent history:\n${lines}\n\n` +
    `Before repeating the same call again: inspect these results, verify ` +
    `they reached you, check whether the workspace changed, and try a ` +
    `DIFFERENT approach if the same one keeps failing.`
  );
}
