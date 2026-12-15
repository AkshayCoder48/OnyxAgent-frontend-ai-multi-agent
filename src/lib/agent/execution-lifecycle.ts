/**
 * UNIFIED EXECUTION LIFECYCLE, ATOMIC CHECKPOINTING, TOOL IDEMPOTENCY,
 * BOUNDED RETRY, MULTI-SIGNAL HEALTH & AUTONOMOUS RECOVERY ENGINE.
 *
 * Implements Onyx Agent Master PRD §§3, 4, 6, 7, 11, 12, 13, 24, 25, 27, 30, 31
 * as pure, deterministic, unit-testable primitives shared by the foreground
 * runtime, ExecutionHub, detached-run restoration, and server-side controller.
 */

// ---------------------------------------------------------------------------
// 1. Explicit Lifecycle State Machine (PRD §4)
// ---------------------------------------------------------------------------

export const EXECUTION_LIFECYCLE_STATES = [
  "QUEUED",
  "INITIALIZING",
  "RUNNING",
  "CHECKPOINTING",
  "WAITING_FOR_TOOL",
  "WAITING_FOR_PROVIDER",
  "WAITING_FOR_USER",
  "PAUSED",
  "RECONNECTING",
  "RECOVERING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;

export type ExecutionLifecycleState = (typeof EXECUTION_LIFECYCLE_STATES)[number];

export const TERMINAL_LIFECYCLE_STATES: ReadonlySet<ExecutionLifecycleState> = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

export const ACTIVE_LIFECYCLE_STATES: ReadonlySet<ExecutionLifecycleState> = new Set([
  "QUEUED",
  "INITIALIZING",
  "RUNNING",
  "CHECKPOINTING",
  "WAITING_FOR_TOOL",
  "WAITING_FOR_PROVIDER",
  "WAITING_FOR_USER",
  "PAUSED",
  "RECONNECTING",
  "RECOVERING",
]);

const ALLOWED_TRANSITIONS: Readonly<Record<ExecutionLifecycleState, ReadonlySet<ExecutionLifecycleState>>> = {
  QUEUED: new Set(["INITIALIZING", "RUNNING", "PAUSED", "RECOVERING", "FAILED", "CANCELLED"]),
  INITIALIZING: new Set(["RUNNING", "WAITING_FOR_PROVIDER", "WAITING_FOR_TOOL", "PAUSED", "RECONNECTING", "RECOVERING", "FAILED", "CANCELLED"]),
  RUNNING: new Set(["CHECKPOINTING", "WAITING_FOR_TOOL", "WAITING_FOR_PROVIDER", "WAITING_FOR_USER", "PAUSED", "RECONNECTING", "RECOVERING", "COMPLETED", "FAILED", "CANCELLED"]),
  CHECKPOINTING: new Set(["RUNNING", "WAITING_FOR_TOOL", "WAITING_FOR_PROVIDER", "WAITING_FOR_USER", "PAUSED", "RECONNECTING", "RECOVERING", "COMPLETED", "FAILED", "CANCELLED"]),
  WAITING_FOR_TOOL: new Set(["RUNNING", "CHECKPOINTING", "WAITING_FOR_USER", "PAUSED", "RECONNECTING", "RECOVERING", "FAILED", "CANCELLED"]),
  WAITING_FOR_PROVIDER: new Set(["RUNNING", "CHECKPOINTING", "WAITING_FOR_TOOL", "PAUSED", "RECONNECTING", "RECOVERING", "COMPLETED", "FAILED", "CANCELLED"]),
  WAITING_FOR_USER: new Set(["RUNNING", "CHECKPOINTING", "PAUSED", "RECONNECTING", "RECOVERING", "COMPLETED", "FAILED", "CANCELLED"]),
  PAUSED: new Set(["RUNNING", "INITIALIZING", "RECONNECTING", "RECOVERING", "CANCELLED", "FAILED"]),
  RECONNECTING: new Set(["RUNNING", "WAITING_FOR_TOOL", "WAITING_FOR_PROVIDER", "WAITING_FOR_USER", "PAUSED", "RECOVERING", "COMPLETED", "FAILED", "CANCELLED"]),
  RECOVERING: new Set(["INITIALIZING", "RUNNING", "CHECKPOINTING", "PAUSED", "COMPLETED", "FAILED", "CANCELLED"]),
  COMPLETED: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set(),
};

export function isTerminalLifecycleState(state: ExecutionLifecycleState): boolean {
  return TERMINAL_LIFECYCLE_STATES.has(state);
}

export function isActiveLifecycleState(state: ExecutionLifecycleState): boolean {
  return ACTIVE_LIFECYCLE_STATES.has(state);
}

export function canTransitionLifecycle(
  from: ExecutionLifecycleState,
  to: ExecutionLifecycleState,
): boolean {
  if (from === to) return true;
  if (TERMINAL_LIFECYCLE_STATES.has(from)) return false;
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false;
}

export function transitionLifecycle(
  from: ExecutionLifecycleState,
  to: ExecutionLifecycleState,
): { ok: boolean; state: ExecutionLifecycleState; rejectedReason?: string } {
  if (from === to) return { ok: true, state: to };
  if (TERMINAL_LIFECYCLE_STATES.has(from)) {
    return {
      ok: false,
      state: from,
      rejectedReason: `Cannot transition from terminal state ${from} to ${to}`,
    };
  }
  if (!ALLOWED_TRANSITIONS[from]?.has(to)) {
    return {
      ok: false,
      state: from,
      rejectedReason: `Disallowed lifecycle transition ${from} -> ${to}`,
    };
  }
  return { ok: true, state: to };
}

/** Map legacy runner / hub status strings onto the unified 13-state model. */
export function normalizeLifecycleState(
  rawState: string | null | undefined,
  rawStage?: string | null,
): ExecutionLifecycleState {
  const s = (rawState ?? "").trim().toLowerCase();
  const stage = (rawStage ?? "").trim().toLowerCase();

  if (s === "queued" || stage === "queued") return "QUEUED";
  if (s === "initializing" || s === "starting") return "INITIALIZING";
  if (s === "checkpointing" || stage === "checkpointing") return "CHECKPOINTING";
  if (s === "waiting_for_tool" || s === "waiting_tool" || s === "executing_tools" || stage === "tool") {
    return "WAITING_FOR_TOOL";
  }
  if (s === "waiting_for_provider" || s === "waiting_provider" || stage === "provider") {
    return "WAITING_FOR_PROVIDER";
  }
  if (stage === "thinking") {
    return "RUNNING";
  }
  if (
    s === "waiting_for_user" ||
    s === "awaiting_approval" ||
    stage === "awaiting_approval" ||
    stage === "waiting_for_user"
  ) {
    return "WAITING_FOR_USER";
  }
  if (s === "paused" || stage === "paused") return "PAUSED";
  if (s === "reconnecting" || stage.includes("reconnect")) return "RECONNECTING";
  if (s === "recovering" || stage.includes("recover") || stage.includes("restor")) return "RECOVERING";
  if (s === "completed" || s === "done" || s === "synced") return "COMPLETED";
  if (s === "cancelled" || s === "canceled" || s === "stopped" || s === "cancel_requested") {
    return "CANCELLED";
  }
  if (s === "failed" || s === "error" || s === "interrupted") return "FAILED";
  return "RUNNING";
}

/** Map unified lifecycle state back onto the compact legacy ExecutionHub status. */
export function lifecycleToHubStatus(
  state: ExecutionLifecycleState,
): "running" | "completed" | "failed" | "stopped" {
  switch (state) {
    case "COMPLETED":
      return "completed";
    case "FAILED":
      return "failed";
    case "CANCELLED":
      return "stopped";
    default:
      return "running";
  }
}

export interface LifecycleDisplayInfo {
  label: string;
  tone: "active" | "warning" | "paused" | "success" | "error" | "muted";
  isTerminal: boolean;
}

export function getLifecycleDisplay(state: ExecutionLifecycleState): LifecycleDisplayInfo {
  switch (state) {
    case "QUEUED":
      return { label: "Queued", tone: "muted", isTerminal: false };
    case "INITIALIZING":
      return { label: "Initializing", tone: "active", isTerminal: false };
    case "RUNNING":
      return { label: "Running", tone: "active", isTerminal: false };
    case "CHECKPOINTING":
      return { label: "Saving checkpoint", tone: "active", isTerminal: false };
    case "WAITING_FOR_TOOL":
      return { label: "Running tool", tone: "active", isTerminal: false };
    case "WAITING_FOR_PROVIDER":
      return { label: "Waiting for model", tone: "active", isTerminal: false };
    case "WAITING_FOR_USER":
      return { label: "Waiting for input", tone: "warning", isTerminal: false };
    case "PAUSED":
      return { label: "Paused", tone: "paused", isTerminal: false };
    case "RECONNECTING":
      return { label: "Reconnecting", tone: "warning", isTerminal: false };
    case "RECOVERING":
      return { label: "Recovering workspace", tone: "warning", isTerminal: false };
    case "COMPLETED":
      return { label: "Completed", tone: "success", isTerminal: true };
    case "FAILED":
      return { label: "Failed", tone: "error", isTerminal: true };
    case "CANCELLED":
      return { label: "Stopped", tone: "muted", isTerminal: true };
  }
}

// ---------------------------------------------------------------------------
// 2. Persistent Execution Record & Fast Client Cache (PRD §§3, 5, 6, 30)
// ---------------------------------------------------------------------------

export interface WorkspaceBackupSnapshotRef {
  snapshotId: string;
  provider: string;
  sha256: string;
  fileCount: number;
  byteLength: number;
  verifiedAt: number;
  status: "idle" | "backing_up" | "verified" | "restoring" | "restored" | "failed";
  error?: string | null;
}

export interface PersistentExecutionRecord {
  executionId: string;
  runId: string | null;
  taskId: string | null;
  conversationId: string;
  messageId: string | null;
  mode: "foreground" | "background";
  lifecycleState: ExecutionLifecycleState;
  stage: string | null;
  provider: string | null;
  model: string | null;
  sandboxId: string | null;
  startedAt: number;
  updatedAt: number;
  lastHeartbeatAt: number | null;
  lastEventSeq: number;
  lastCheckpointSeq: number;
  completedTools: number;
  pendingTools: number;
  retryCount: number;
  recoveryAttempts: number;
  failureStage: string | null;
  failureMessage: string | null;
  stopRequestedAt: number | null;
  workspaceBackup: WorkspaceBackupSnapshotRef | null;
}

const EXEC_RECORD_PREFIX = "onyx:exec-record:v1:";
const EXEC_RECORD_INDEX_KEY = "onyx:exec-record:index:v1";

function safeStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // SSR / restricted storage
  }
  return null;
}

export function persistExecutionRecord(
  record: PersistentExecutionRecord,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null = safeStorage(),
): void {
  if (!storage || !record.conversationId) return;
  try {
    const key = `${EXEC_RECORD_PREFIX}${record.conversationId}`;
    const existingRaw = storage.getItem(key);
    if (existingRaw) {
      try {
        const existing = JSON.parse(existingRaw) as Partial<PersistentExecutionRecord>;
        if (
          existing &&
          existing.executionId === record.executionId &&
          existing.lifecycleState &&
          isTerminalLifecycleState(existing.lifecycleState) &&
          !isTerminalLifecycleState(record.lifecycleState)
        ) {
          return; // Terminal immutability: never resurrect a finished execution
        }
      } catch {
        // overwrite corrupted record
      }
    }
    storage.setItem(key, JSON.stringify(record));
    const idxRaw = storage.getItem(EXEC_RECORD_INDEX_KEY);
    const idx: string[] = idxRaw ? (JSON.parse(idxRaw) as string[]) : [];
    const nextIdx = [record.conversationId, ...idx.filter((id) => id !== record.conversationId)].slice(0, 40);
    storage.setItem(EXEC_RECORD_INDEX_KEY, JSON.stringify(nextIdx));
  } catch {
    // best-effort fast cache
  }
}

export function loadExecutionRecordForConversation(
  conversationId: string,
  storage: Pick<Storage, "getItem"> | null = safeStorage(),
): PersistentExecutionRecord | null {
  if (!storage || !conversationId) return null;
  try {
    const raw = storage.getItem(`${EXEC_RECORD_PREFIX}${conversationId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistentExecutionRecord>;
    if (!parsed || typeof parsed.executionId !== "string" || parsed.conversationId !== conversationId) {
      return null;
    }
    return parsed as PersistentExecutionRecord;
  } catch {
    return null;
  }
}

export function listCachedExecutionRecords(
  storage: Pick<Storage, "getItem"> | null = safeStorage(),
): PersistentExecutionRecord[] {
  if (!storage) return [];
  try {
    const idxRaw = storage.getItem(EXEC_RECORD_INDEX_KEY);
    const ids: string[] = idxRaw ? (JSON.parse(idxRaw) as string[]) : [];
    const out: PersistentExecutionRecord[] = [];
    for (const id of ids) {
      const rec = loadExecutionRecordForConversation(id, storage);
      if (rec) out.push(rec);
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 3. Atomic Checkpoint Manager with Integrity Verification (PRD §7)
// ---------------------------------------------------------------------------

export interface ExecutionCheckpointPayload {
  version: 1;
  checkpointSeq: number;
  executionId: string;
  conversationId: string;
  timestamp: number;
  lifecycleState: ExecutionLifecycleState;
  round: number;
  objective: string;
  contentOffset: number;
  lastEventSeq: number;
  completedToolIds: string[];
  pendingToolIds: string[];
  modifiedFiles: string[];
  todoSummary: Array<{ id: string; title: string; status: string }>;
  sandboxId: string | null;
  workspaceBackupId: string | null;
}

export interface SignedCheckpoint {
  payload: ExecutionCheckpointPayload;
  checksum: string;
}

/** Deterministic FNV-1a 64-bit hex integrity checksum (works synchronously in
 *  browser + Node without SubtleCrypto async overhead; cryptographic SHA-256
 *  is used for workspace tar archives on the server). */
export function computeCheckpointChecksum(payload: ExecutionCheckpointPayload): string {
  const canonical = JSON.stringify(payload);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function verifySignedCheckpoint(candidate: unknown): candidate is SignedCheckpoint {
  if (!candidate || typeof candidate !== "object") return false;
  const c = candidate as Partial<SignedCheckpoint>;
  if (!c.payload || typeof c.checksum !== "string") return false;
  const p = c.payload as Partial<ExecutionCheckpointPayload>;
  if (
    p.version !== 1 ||
    typeof p.checkpointSeq !== "number" ||
    typeof p.executionId !== "string" ||
    typeof p.conversationId !== "string" ||
    !Array.isArray(p.completedToolIds)
  ) {
    return false;
  }
  return computeCheckpointChecksum(c.payload) === c.checksum;
}

export interface CheckpointStoreAdapter {
  read(key: string): string | null;
  write(key: string, value: string): void;
}

/**
 * Atomic dual-slot checkpoint manager:
 *   - Writes to `:staging`, validates round-trip integrity, then promotes
 *     existing `:current` -> `:prev` before updating `:current`.
 *   - If `:current` is corrupted or truncated, `loadLatestValid()` falls back
 *     transparently to `:prev` (last known-good checkpoint).
 */
export class AtomicCheckpointManager {
  private readonly prefix: string;
  private readonly store: CheckpointStoreAdapter;

  constructor(store: CheckpointStoreAdapter, prefix = "onyx:ckpt:v1:") {
    this.store = store;
    this.prefix = prefix;
  }

  private keys(executionId: string) {
    return {
      current: `${this.prefix}${executionId}:current`,
      prev: `${this.prefix}${executionId}:prev`,
    };
  }

  save(payload: ExecutionCheckpointPayload): { ok: boolean; checksum: string } {
    const checksum = computeCheckpointChecksum(payload);
    const signed: SignedCheckpoint = { payload, checksum };
    const serialized = JSON.stringify(signed);

    // Verify serialization round-trip BEFORE replacing current valid checkpoint.
    const parsed = JSON.parse(serialized) as unknown;
    if (!verifySignedCheckpoint(parsed)) {
      return { ok: false, checksum };
    }

    const { current, prev } = this.keys(payload.executionId);
    const existingCurrent = this.store.read(current);
    if (existingCurrent) {
      try {
        const parsedCurrent = JSON.parse(existingCurrent) as unknown;
        if (verifySignedCheckpoint(parsedCurrent)) {
          this.store.write(prev, existingCurrent);
        }
      } catch {
        // Existing current was already corrupt — keep previous known-good intact!
      }
    }
    this.store.write(current, serialized);
    return { ok: true, checksum };
  }

  loadLatestValid(executionId: string): {
    checkpoint: ExecutionCheckpointPayload | null;
    source: "current" | "previous_fallback" | "none";
    corruptedCurrent: boolean;
  } {
    const { current, prev } = this.keys(executionId);
    const rawCurrent = this.store.read(current);
    let corruptedCurrent = false;
    if (rawCurrent) {
      try {
        const parsed = JSON.parse(rawCurrent) as unknown;
        if (verifySignedCheckpoint(parsed)) {
          return { checkpoint: parsed.payload, source: "current", corruptedCurrent: false };
        }
        corruptedCurrent = true;
      } catch {
        corruptedCurrent = true;
      }
    }
    const rawPrev = this.store.read(prev);
    if (rawPrev) {
      try {
        const parsed = JSON.parse(rawPrev) as unknown;
        if (verifySignedCheckpoint(parsed)) {
          return {
            checkpoint: parsed.payload,
            source: "previous_fallback",
            corruptedCurrent,
          };
        }
      } catch {
        // Both slots corrupted
      }
    }
    return { checkpoint: null, source: "none", corruptedCurrent };
  }
}

export function createBrowserCheckpointAdapter(): CheckpointStoreAdapter | null {
  const s = safeStorage();
  if (!s) return null;
  return {
    read: (k) => {
      try {
        return s.getItem(k);
      } catch {
        return null;
      }
    },
    write: (k, v) => {
      try {
        s.setItem(k, v);
      } catch {
        // best-effort
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Tool Execution Idempotency Ledger (PRD §13)
// ---------------------------------------------------------------------------

export interface ToolExecutionEntry {
  idempotencyKey: string;
  toolCallId: string;
  toolName: string;
  argsDigest: string;
  status: "pending" | "dispatched" | "completed" | "failed";
  startedAt: number;
  completedAt: number | null;
  result?: string;
  error?: string | null;
  attempts: number;
  replayedCount: number;
}

export function computeArgsDigest(args: unknown): string {
  const canonical = stableStringify(args);
  let hash = 2166136261;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function makeToolIdempotencyKey(
  executionId: string,
  toolCallId: string,
  toolName: string,
  args: unknown,
): string {
  return `${executionId}:${toolCallId}:${toolName}:${computeArgsDigest(args)}`;
}

/**
 * Prevents blind duplicate re-execution of already-completed tools on stream
 * replay, reconnect, or recovery.
 */
export class ToolIdempotencyLedger {
  private readonly entries = new Map<string, ToolExecutionEntry>();

  constructor(initial?: ToolExecutionEntry[]) {
    for (const e of initial ?? []) {
      this.entries.set(e.idempotencyKey, { ...e });
    }
  }

  check(
    executionId: string,
    toolCallId: string,
    toolName: string,
    args: unknown,
  ):
    | { execute: true; key: string }
    | { execute: false; key: string; reason: "already_completed" | "in_flight"; cachedResult?: string } {
    const key = makeToolIdempotencyKey(executionId, toolCallId, toolName, args);
    const existing = this.entries.get(key);
    if (!existing) return { execute: true, key };
    if (existing.status === "completed") {
      existing.replayedCount += 1;
      return {
        execute: false,
        key,
        reason: "already_completed",
        cachedResult: existing.result,
      };
    }
    if (existing.status === "dispatched") {
      return { execute: false, key, reason: "in_flight" };
    }
    return { execute: true, key };
  }

  markDispatched(
    executionId: string,
    toolCallId: string,
    toolName: string,
    args: unknown,
    now = Date.now(),
  ): ToolExecutionEntry {
    const key = makeToolIdempotencyKey(executionId, toolCallId, toolName, args);
    const prev = this.entries.get(key);
    const entry: ToolExecutionEntry = {
      idempotencyKey: key,
      toolCallId,
      toolName,
      argsDigest: computeArgsDigest(args),
      status: "dispatched",
      startedAt: prev?.startedAt ?? now,
      completedAt: null,
      attempts: (prev?.attempts ?? 0) + 1,
      replayedCount: prev?.replayedCount ?? 0,
    };
    this.entries.set(key, entry);
    return entry;
  }

  markCompleted(key: string, result: string, now = Date.now()): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.status = "completed";
    entry.completedAt = now;
    entry.result = result;
    entry.error = null;
  }

  markFailed(key: string, error: string, now = Date.now()): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.status = "failed";
    entry.completedAt = now;
    entry.error = error;
  }

  list(): ToolExecutionEntry[] {
    return [...this.entries.values()];
  }

  completedIds(): string[] {
    return [...this.entries.values()]
      .filter((e) => e.status === "completed")
      .map((e) => e.toolCallId);
  }

  pendingIds(): string[] {
    return [...this.entries.values()]
      .filter((e) => e.status === "pending" || e.status === "dispatched")
      .map((e) => e.toolCallId);
  }
}

// ---------------------------------------------------------------------------
// 5. Bounded Retry Classification & Exponential Backoff (PRD §25)
// ---------------------------------------------------------------------------

export type ErrorCategory =
  | "rate_limit"
  | "server_transient"
  | "network_transient"
  | "timeout"
  | "sandbox_transient"
  | "auth_error"
  | "invalid_request"
  | "not_found"
  | "quota_exhausted"
  | "user_cancelled"
  | "unknown";

export interface ClassifiedExecutionError {
  retryable: boolean;
  category: ErrorCategory;
  reason: string;
}

export function classifyExecutionError(input: {
  httpStatus?: number | null;
  message?: string | null;
  code?: string | null;
  abortedByUser?: boolean;
}): ClassifiedExecutionError {
  if (input.abortedByUser) {
    return { retryable: false, category: "user_cancelled", reason: "Cancelled by user" };
  }
  const status = typeof input.httpStatus === "number" ? input.httpStatus : null;
  const msg = String(input.message ?? "").toLowerCase();
  const code = String(input.code ?? "").toLowerCase();

  if (code === "cancelled" || code === "user_cancelled") {
    return { retryable: false, category: "user_cancelled", reason: "Cancelled by user" };
  }
  if (status === 401 || status === 403 || /invalid api key|unauthorized|forbidden|authentication/i.test(msg)) {
    return { retryable: false, category: "auth_error", reason: "Authentication or authorization rejected" };
  }
  if (status === 400 || status === 422 || /invalid_arguments|invalid schema|malformed/i.test(msg)) {
    return { retryable: false, category: "invalid_request", reason: "Invalid request or schema" };
  }
  if (status === 404 && /model.*not found|endpoint not found/i.test(msg)) {
    return { retryable: false, category: "not_found", reason: "Model or endpoint not found" };
  }
  if (/insufficient_quota|billing|payment required|credits exhausted/i.test(msg) || status === 402) {
    return { retryable: false, category: "quota_exhausted", reason: "Provider credits or quota exhausted" };
  }
  if (status === 429 || status === 529 || /rate limit|too many requests|overloaded/i.test(msg)) {
    return { retryable: true, category: "rate_limit", reason: "Provider rate limited" };
  }
  if ((status !== null && status >= 500 && status <= 599) || /bad gateway|service unavailable|internal server error/i.test(msg)) {
    return { retryable: true, category: "server_transient", reason: `Transient server error (${status ?? "5xx"})` };
  }
  if (/sandbox.*not found|sandbox.*not running|envd|pausing|resuming/i.test(msg)) {
    return { retryable: true, category: "sandbox_transient", reason: "Transient sandbox interruption" };
  }
  if (/timeout|timed out|etimedout|deadline/i.test(msg) || status === 408 || status === 504) {
    return { retryable: true, category: "timeout", reason: "Request timed out" };
  }
  if (/econnreset|econnrefused|fetch failed|network|socket hang up|stream.*closed|broken pipe/i.test(msg)) {
    return { retryable: true, category: "network_transient", reason: "Transient network drop" };
  }
  return { retryable: false, category: "unknown", reason: "Non-retryable failure" };
}

export function parseRetryAfterMs(headerValue: string | number | null | undefined, now = Date.now()): number | null {
  if (headerValue == null) return null;
  if (typeof headerValue === "number" && Number.isFinite(headerValue) && headerValue >= 0) {
    return Math.round(headerValue * 1000);
  }
  const s = String(headerValue).trim();
  if (!s) return null;
  const asNum = Number(s);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.round(asNum * 1000);
  }
  const parsedDate = Date.parse(s);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - now);
  }
  return null;
}

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  jitterRatio: 0.25,
};

export function computeBoundedRetry(opts: {
  attempt: number;
  error: ClassifiedExecutionError;
  retryAfterHeader?: string | number | null;
  policy?: Partial<RetryPolicy>;
  random?: () => number;
  now?: number;
}): { shouldRetry: boolean; delayMs: number; reason: string } {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...(opts.policy ?? {}) };
  if (!opts.error.retryable) {
    return { shouldRetry: false, delayMs: 0, reason: opts.error.reason };
  }
  if (opts.attempt >= policy.maxAttempts) {
    return {
      shouldRetry: false,
      delayMs: 0,
      reason: `Retry budget exhausted (${opts.attempt}/${policy.maxAttempts})`,
    };
  }
  const retryAfterMs = parseRetryAfterMs(opts.retryAfterHeader, opts.now);
  if (retryAfterMs !== null) {
    return {
      shouldRetry: true,
      delayMs: Math.min(policy.maxDelayMs, Math.max(250, retryAfterMs)),
      reason: "Honoring Retry-After header",
    };
  }
  const exp = policy.baseDelayMs * Math.pow(2, Math.max(0, opts.attempt - 1));
  const capped = Math.min(policy.maxDelayMs, exp);
  const rand = (opts.random ?? Math.random)();
  const jitter = capped * policy.jitterRatio * (rand * 2 - 1);
  const delayMs = Math.max(200, Math.min(policy.maxDelayMs, Math.round(capped + jitter)));
  return { shouldRetry: true, delayMs, reason: opts.error.reason };
}

// ---------------------------------------------------------------------------
// 6. Multi-Signal Stale Execution Health Detector (PRD §12)
// ---------------------------------------------------------------------------

export interface ExecutionHealthSignals {
  lifecycleState: ExecutionLifecycleState;
  now: number;
  lastHeartbeatAt: number | null;
  lastEventAt: number | null;
  runnerAlive: boolean | null;
  sandboxReachable: boolean;
  sandboxPaused: boolean;
  consecutiveMissedHeartbeats: number;
  inLongToolExecution?: boolean;
  heartbeatStaleMs?: number;
  maxMissedHeartbeats?: number;
}

export interface ExecutionHealthVerdict {
  verdict: "healthy" | "degraded_reconnecting" | "paused" | "stale_needs_recovery" | "terminal";
  reasons: string[];
}

export function evaluateExecutionHealth(signals: ExecutionHealthSignals): ExecutionHealthVerdict {
  if (isTerminalLifecycleState(signals.lifecycleState)) {
    return { verdict: "terminal", reasons: [`State is terminal (${signals.lifecycleState})`] };
  }
  if (signals.lifecycleState === "PAUSED" || signals.sandboxPaused) {
    return { verdict: "paused", reasons: ["Sandbox or execution is paused"] };
  }
  if (signals.lifecycleState === "RECOVERING") {
    return { verdict: "healthy", reasons: ["Recovery already in progress"] };
  }

  const staleThresholdMs =
    (signals.heartbeatStaleMs ?? 45_000) * (signals.inLongToolExecution ? 3 : 1);
  const maxMissed = signals.maxMissedHeartbeats ?? 3;

  const heartbeatAge =
    signals.lastHeartbeatAt !== null ? Math.max(0, signals.now - signals.lastHeartbeatAt) : null;
  const eventAge =
    signals.lastEventAt !== null ? Math.max(0, signals.now - signals.lastEventAt) : null;

  const heartbeatStale = heartbeatAge !== null && heartbeatAge > staleThresholdMs;
  const eventsRecent = eventAge !== null && eventAge < staleThresholdMs;
  const reasons: string[] = [];

  if (!signals.sandboxReachable) {
    reasons.push("Sandbox unreachable");
    if (signals.consecutiveMissedHeartbeats >= maxMissed) {
      return { verdict: "stale_needs_recovery", reasons };
    }
    return { verdict: "degraded_reconnecting", reasons };
  }

  // Never declare dead on a single missed heartbeat or while events/process prove life.
  if (signals.runnerAlive === true || eventsRecent) {
    if (heartbeatStale) {
      reasons.push(`Heartbeat lagged (${Math.round((heartbeatAge ?? 0) / 1000)}s) but process/events active`);
      return { verdict: "degraded_reconnecting", reasons };
    }
    return { verdict: "healthy", reasons: ["Heartbeat and process healthy"] };
  }

  if (signals.runnerAlive === false && signals.consecutiveMissedHeartbeats >= maxMissed) {
    reasons.push("Runner process exited without terminal state");
    reasons.push(`${signals.consecutiveMissedHeartbeats} consecutive missed checks`);
    return { verdict: "stale_needs_recovery", reasons };
  }

  if (heartbeatStale && signals.consecutiveMissedHeartbeats >= maxMissed) {
    reasons.push(`Heartbeat stale (${Math.round((heartbeatAge ?? 0) / 1000)}s) and no recent events`);
    return { verdict: "stale_needs_recovery", reasons };
  }

  return {
    verdict: heartbeatStale ? "degraded_reconnecting" : "healthy",
    reasons: heartbeatStale ? ["Waiting for next heartbeat confirmation"] : ["Within health grace window"],
  };
}

// ---------------------------------------------------------------------------
// 7. Centralized Autonomous Recovery Planner & Context Builder (PRD §§11, 24)
// ---------------------------------------------------------------------------

export type RecoveryAction =
  | "none_terminal"
  | "settle_cancelled"
  | "resume_stream"
  | "resume_paused_sandbox"
  | "restore_workspace_and_relaunch"
  | "relaunch_from_checkpoint"
  | "fail_exhausted";

export interface RecoveryDecision {
  action: RecoveryAction;
  nextState: ExecutionLifecycleState;
  reason: string;
}

export function planRecoveryAction(input: {
  lifecycleState: ExecutionLifecycleState;
  stopRequested: boolean;
  health: ExecutionHealthVerdict;
  sandboxExists: boolean;
  sandboxPaused: boolean;
  hasVerifiedWorkspaceBackup: boolean;
  recoveryAttempts: number;
  maxRecoveryAttempts?: number;
}): RecoveryDecision {
  const maxAttempts = input.maxRecoveryAttempts ?? 3;

  if (input.stopRequested || input.lifecycleState === "CANCELLED") {
    return {
      action: "settle_cancelled",
      nextState: "CANCELLED",
      reason: "Explicit user stop requested — never auto-recover",
    };
  }
  if (input.lifecycleState === "COMPLETED") {
    return {
      action: "none_terminal",
      nextState: "COMPLETED",
      reason: "Execution already completed — never regenerate",
    };
  }
  if (input.lifecycleState === "FAILED") {
    return {
      action: "none_terminal",
      nextState: "FAILED",
      reason: "Execution already in terminal failed state",
    };
  }
  if (input.sandboxPaused || input.lifecycleState === "PAUSED") {
    return {
      action: "resume_paused_sandbox",
      nextState: "RECONNECTING",
      reason: "Sandbox is paused — reconnect to auto-resume in place",
    };
  }
  if (input.health.verdict === "healthy" || input.health.verdict === "degraded_reconnecting") {
    return {
      action: "resume_stream",
      nextState: input.health.verdict === "healthy" ? "RUNNING" : "RECONNECTING",
      reason: "Execution still alive — reconnect stream and replay missing events",
    };
  }
  if (input.recoveryAttempts >= maxAttempts) {
    return {
      action: "fail_exhausted",
      nextState: "FAILED",
      reason: `Recovery budget exhausted (${input.recoveryAttempts}/${maxAttempts})`,
    };
  }
  if (!input.sandboxExists) {
    return {
      action: input.hasVerifiedWorkspaceBackup
        ? "restore_workspace_and_relaunch"
        : "relaunch_from_checkpoint",
      nextState: "RECOVERING",
      reason: input.hasVerifiedWorkspaceBackup
        ? "Original sandbox lost — create replacement, restore verified backup, continue from checkpoint"
        : "Original sandbox lost — create replacement and continue from checkpoint",
    };
  }
  return {
    action: "relaunch_from_checkpoint",
    nextState: "RECOVERING",
    reason: "Sandbox alive but runner stalled/exited — relaunch from last valid checkpoint",
  };
}

/** Build structured recovery context injected into a recovered run so it
 *  continues cleanly from the last checkpoint without repeating finished work. */
export function buildRecoveryContext(input: {
  checkpoint: ExecutionCheckpointPayload;
  completedTools: ToolExecutionEntry[];
  workspaceRestoredFromBackup?: string | null;
}): string {
  const lines: string[] = [
    "[AUTONOMOUS RECOVERY CONTEXT — INTERNAL SYSTEM CONTINUATION]",
    `Objective: ${input.checkpoint.objective}`,
    `Resuming after round ${input.checkpoint.round} (checkpoint #${input.checkpoint.checkpointSeq}).`,
  ];
  if (input.workspaceRestoredFromBackup) {
    lines.push(`Workspace restored and verified from backup snapshot: ${input.workspaceRestoredFromBackup}`);
  }
  if (input.completedTools.length > 0) {
    lines.push("Completed tool executions (DO NOT re-run these unless verifying changed state):");
    for (const t of input.completedTools.slice(-20)) {
      const summary = (t.result ?? "").replace(/\s+/g, " ").slice(0, 220);
      lines.push(`- ${t.toolName} (${t.toolCallId}): ${summary || "completed"}`);
    }
  }
  if (input.checkpoint.modifiedFiles.length > 0) {
    lines.push(`Files modified before interruption: ${input.checkpoint.modifiedFiles.slice(-25).join(", ")}`);
  }
  if (input.checkpoint.todoSummary.length > 0) {
    lines.push("Current task checklist:");
    for (const td of input.checkpoint.todoSummary) {
      lines.push(`- [${td.status}] ${td.title}`);
    }
  }
  lines.push("Continue from the next uncompleted step. Do not restart or repeat completed work.");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 8. Manual Stop vs Completion Race Reconciler (PRD §27)
// ---------------------------------------------------------------------------

export function reconcileStopVsCompletion(input: {
  currentState: ExecutionLifecycleState;
  stopRequestedAt: number | null;
  completedAt: number | null;
  hasFinalOutput: boolean;
}): { finalState: ExecutionLifecycleState; preservePartialWork: boolean } {
  if (input.currentState === "COMPLETED") {
    return { finalState: "COMPLETED", preservePartialWork: true };
  }
  if (input.stopRequestedAt !== null) {
    if (input.completedAt !== null && input.completedAt < input.stopRequestedAt && input.hasFinalOutput) {
      return { finalState: "COMPLETED", preservePartialWork: true };
    }
    return { finalState: "CANCELLED", preservePartialWork: true };
  }
  if (input.completedAt !== null) {
    return { finalState: "COMPLETED", preservePartialWork: true };
  }
  return { finalState: input.currentState, preservePartialWork: true };
}
