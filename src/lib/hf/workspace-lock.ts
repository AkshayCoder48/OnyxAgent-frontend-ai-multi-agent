"use client";

/**
 * WORKSPACE LOCK STATE (MASTER PRD Part 10 — filesystem stale-lock fix).
 *
 * THE BUG: the filesystem sidebar showed "Workspace is locked while the AI
 * is working…" forever after the AI stopped, because "locked" was derived
 * from ONE generic is-working boolean (any hub execution with status
 * "running" OR any persisted detached-run row "starting"/"running") with
 * no liveness bound. A run that finished while the browser was closed —
 * or a hub record leaked by a crashed run loop — kept the workspace
 * permanently inaccessible.
 *
 * THE FIX (§15.1–§15.3): locks are now FIRST-CLASS RECORDS with ownership
 * (workspace/conversation/task/execution ids, owner, reason, acquired-at)
 * and a LEASE. A lock is VALID only while its owning activity is
 * genuinely live:
 *
 *   owner "user-operation" — the manual push/retrieve/restore lease
 *     (no lease; explicitly released in `finally`).
 *   owner "auto-persist"  — an automatic persistence pass in flight
 *     (bounded lease: these are short by construction).
 *   owner "agent-turn"    — a FOREGROUND hub execution. The hub registry
 *     is in-memory and driven by THIS page; a record still "running"
 *     past the foreground lease is a leaked record (the run loop died
 *     without its terminal event), not a working AI.
 *   owner "detached-run"  — a background run. Genuinely live while its
 *     adoption heartbeat is fresh (the adopt loop stamps `updatedAt`
 *     every ~2s poll). A persisted row whose heartbeat is older than the
 *     detached lease has NOT been confirmed active by this session — the
 *     lock lapses (when the conversation is opened, adoption resumes and
 *     re-takes the lock; the run itself is never cancelled by this
 *     module). This is the "safe stale-lock recovery" trade-off: a
 *     genuinely active, currently-adopted background run NEVER loses its
 *     lock.
 *
 * Separation of concerns (§15): the lock is derived from the real lane
 * states — AI generation, tool execution, background jobs, auto-persist —
 * and is deliberately NOT the sandbox state (a paused sandbox is not a
 * lock) nor the generation state (a streaming text turn without running
 * tools does not lock the filesystem).
 */

import { useSyncExternalStore, useMemo } from "react";
import type { ExecutionSummary } from "@/lib/agent/execution-hub";
import { useRunningExecutions } from "@/lib/agent/execution-hub";
import { useDetachedRunStore } from "@/stores/detached-run-store";
import type { DetachedRunView } from "@/stores/detached-run-store";
import type { WorkspaceLeaseState } from "./workspace-lease-state";
import {
  getWorkspaceLeaseState,
  subscribeWorkspaceLease,
} from "./workspace-lease-state";

/** Who holds the lock. */
export type WorkspaceLockOwner =
  | "agent-turn"
  | "detached-run"
  | "auto-persist"
  | "user-operation";

/** A first-class lock record (§15.1). */
export interface WorkspaceLockRecord {
  /** The sandbox/workspace id, when known (detached runs carry it). */
  workspaceId: string | null;
  /** The conversation whose workspace is locked. */
  conversationId: string | null;
  /** The hub execution id, when the owner is a tracked execution. */
  executionId: string | null;
  /** The detached run id, when the owner is a background run. */
  taskId: string | null;
  owner: WorkspaceLockOwner;
  /** Human-readable reason shown in tooltips. */
  reason: string;
  /** When the owning activity started (ms epoch). */
  acquiredAt: number;
  /** Lease deadline (ms epoch) — after it the record is STALE, not valid. */
  expiresAt: number | null;
  status: "active" | "stale";
}

/** A foreground hub execution older than this with no terminal event is a
 * leaked record — its lock lapses (the execution itself is untouched). */
export const FOREGROUND_EXECUTION_LEASE_MS = 60 * 60_000;

/** A detached run whose adoption heartbeat is older than this is NOT
 * confirmed active by this session — its lock lapses until adoption
 * resumes (the run itself is untouched). */
export const DETACHED_HEARTBEAT_LEASE_MS = 10 * 60_000;

/** Auto-persist passes are short by construction; this is a safety net. */
export const AUTO_PERSIST_LEASE_MS = 3 * 60_000;

export interface WorkspaceLockInputs {
  /** Live hub execution summaries (status "running" considered). */
  hubExecutions: readonly ExecutionSummary[];
  /** Persisted detached-run views (starting/running considered). */
  detachedRuns: readonly DetachedRunView[];
  /** The manual user-operation lease (push/retrieve/restore…). */
  userLease?: WorkspaceLeaseState | null;
  /** True while an automatic persistence pass is in flight. */
  autoPersisting?: boolean;
  /** Current time (injectable for tests). */
  now?: number;
}

/** True while a run status means "possibly executing". */
function isRunStatusLive(status: string): boolean {
  return status === "starting" || status === "running";
}

/**
 * Derive the CURRENT workspace lock state (§15.2/§15.3). Returns the
 * ACTIVE lock record when a valid lock exists (ANY active lane locks —
 * a stale sibling lane never masks a genuinely active one), the STALE
 * record when lanes were found but all their leases lapsed (the UI must
 * NOT show a locked message for it), or null when nothing holds the
 * workspace.
 */
export function deriveWorkspaceLock(inputs: WorkspaceLockInputs): WorkspaceLockRecord | null {
  const now = inputs.now ?? Date.now();
  let staleCandidate: WorkspaceLockRecord | null = null;
  const rememberStale = (record: WorkspaceLockRecord | null) => {
    if (record && record.status === "stale" && !staleCandidate) staleCandidate = record;
  };

  // 1) A manual user operation holds the workspace outright (no lease —
  //    it is released in a `finally` by withWorkspaceLease).
  if (inputs.userLease?.held && inputs.userLease.op) {
    return {
      workspaceId: null,
      conversationId: null,
      executionId: null,
      taskId: null,
      owner: "user-operation",
      reason: `Filesystem operation in progress (${inputs.userLease.op})`,
      acquiredAt: inputs.userLease.acquiredAt ?? now,
      expiresAt: null,
      status: "active",
    };
  }

  // 2) An automatic persistence pass (short, bounded lease).
  if (inputs.autoPersisting) {
    return {
      workspaceId: null,
      conversationId: null,
      executionId: null,
      taskId: null,
      owner: "auto-persist",
      reason: "Saving workspace snapshot",
      acquiredAt: now,
      expiresAt: now + AUTO_PERSIST_LEASE_MS,
      status: "active",
    };
  }

  // 3) A background (detached) run — genuinely live while its adoption
  //    heartbeat is fresh. Stale rows (finished while the browser was
  //    closed, or never landed) must never keep the workspace locked.
  for (const run of inputs.detachedRuns) {
    if (!run || !isRunStatusLive(run.status)) continue;
    const heartbeatAt = typeof run.updatedAt === "number" ? run.updatedAt : run.startedAt;
    const stale = now - heartbeatAt > DETACHED_HEARTBEAT_LEASE_MS;
    const record: WorkspaceLockRecord = {
      workspaceId: run.sandboxId ?? null,
      conversationId: null,
      executionId: null,
      taskId: run.runId ?? null,
      owner: "detached-run",
      reason: stale
        ? "Background run status is stale — recovering"
        : "The AI is working in the background",
      acquiredAt: run.startedAt,
      expiresAt: heartbeatAt + DETACHED_HEARTBEAT_LEASE_MS,
      status: stale ? "stale" : "active",
    };
    if (!stale) return record;
    rememberStale(record);
  }

  // 4) A foreground hub execution — in-memory, driven by this page; past
  //    the foreground lease it is a leaked record, not a working AI.
  for (const exec of inputs.hubExecutions) {
    if (!exec || exec.status !== "running") continue;
    const expiresAt = exec.startedAt + FOREGROUND_EXECUTION_LEASE_MS;
    const stale = now > expiresAt;
    const record: WorkspaceLockRecord = {
      workspaceId: null,
      conversationId: exec.conversationId ?? null,
      executionId: exec.id,
      taskId: null,
      owner: "agent-turn",
      reason: stale ? "Execution status is stale — recovering" : "The AI is working",
      acquiredAt: exec.startedAt,
      expiresAt,
      status: stale ? "stale" : "active",
    };
    if (!stale) return record;
    rememberStale(record);
  }

  // 5) Nothing active — surface the stale record (for recovery context)
  //    or nothing at all (the normal filesystem interface).
  return staleCandidate;
}

/** True only when a VALID (active) lock holds the workspace. */
export function isWorkspaceLocked(inputs: WorkspaceLockInputs): boolean {
  return deriveWorkspaceLock(inputs)?.status === "active";
}

// ── React binding ───────────────────────────────────────────────────────────

/**
 * The live workspace lock state for the filesystem / checkpoints UI
 * (§15.3): re-renders when a lane starts/stops or the manual lease
 * changes. Only an ACTIVE lock justifies locked UI — a STALE record is
 * surfaced with its "recovering" reason so the interface never shows a
 * FALSE "workspace is locked" message.
 */
export function useWorkspaceLock(): WorkspaceLockRecord | null {
  const hubExecutions = useRunningExecutions();
  // PERF/STABILITY: select the stable `runs` RECORD, derive the array in
  // useMemo — a selector returning Object.values(...) allocates a fresh
  // array per snapshot and re-renders forever (Maximum update depth).
  const runsRecord = useDetachedRunStore((s) => s.runs);
  const detachedRuns = useMemo(
    () => Object.values(runsRecord ?? {}),
    [runsRecord],
  );
  const userLease = useSyncExternalStore(subscribeWorkspaceLease, getWorkspaceLeaseState);
  // `now` defaults to Date.now() inside the (non-hook) derivation.
  return deriveWorkspaceLock({
    hubExecutions,
    detachedRuns,
    userLease,
  });
}
