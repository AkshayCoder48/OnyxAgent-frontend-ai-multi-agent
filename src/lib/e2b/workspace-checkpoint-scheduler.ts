/**
 * Workspace Checkpoint Scheduler (PRD §4 automatic persistence + §5
 * save-on-stop + §17 structured lifecycle events).
 *
 * Server-side, one loop per workspace key:
 *   - PERIODIC: every ONYX_WORKSPACE_CHECKPOINT_INTERVAL_MS (default 5 min)
 *     the live sandbox's /home/user tree is archived and committed to the
 *     configured storage adapter (HF dataset by default). Unchanged
 *     workspaces are byte-identical archives → createVerifiedSnapshot
 *     dedups them into a no-op, so quiet sandboxes cost nothing but the
 *     tar build.
 *   - OWNERSHIP: every tick renews the workspace's owner heartbeat; a
 *     different sandbox with a fresh lease refuses to activate over a
 *     newer active version (createVerifiedSnapshot enforces it), so an
 *     older sandbox can never replace a newer workspace (PRD §13).
 *   - FINAL: finalWorkspaceCheckpoint() runs a one-shot snapshot at
 *     save-on-stop moments (pre-pause, pre-rotate, exec finalization).
 *
 * SERVERLESS CAVEAT (documented, deliberate): a module-level interval only
 * runs while a serverless instance is warm. The pause path (pre_pause), the
 * rotation path (pre_rotate), the exec-finalize hook, and the manual backup
 * action all provide save-on-stop coverage on cold instances; the periodic
 * loop narrows the recovery point to ≤ one interval while warm. A sandbox
 * can die without ANY callback — which is exactly why periodic checkpoints
 * are mandatory (PRD §5) rather than a replacement for them.
 */

import type { Sandbox } from "@e2b/code-interpreter";
import {
  backupSandboxWorkspace, scheduleSnapshotGcIfDue,
  resolveConfiguredBackupAdapter,
  sanitizeWorkspaceKey,
  type BackupTrigger,
  type WorkspaceBackupStorageAdapter,
} from "./workspace-backup";

export interface CheckpointEventLogFields {
  event: string;
  workspace_key: string;
  /** Backup trigger (post_job / periodic / pre_pause / …). */
  trigger?: string;
  sandbox_id?: string;
  snapshot_id?: string | null;
  error?: string;
  no_op?: boolean;
}

/** PRD §17 — structured lifecycle events (server console; no secrets, no
 *  file contents). */
export function logCheckpointEvent(fields: CheckpointEventLogFields) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...fields }));
}

interface LoopState {
  timer: ReturnType<typeof setInterval>;
  workspaceKey: string;
  sandboxId: string;
  heartbeatAt: number;
  consecutiveFailures: number;
  lastSnapshotId: string | null;
  /** Adapter captured at loop start (BYOK request scope) — interval
   *  ticks fire outside AsyncLocalStorage, so they resolve env-only
   *  unless we carry the request adapter forward. */
  adapter: WorkspaceBackupStorageAdapter | null;
}

/** One loop per workspace key. Module-level (per serverless instance). */
const loops = new Map<string, LoopState>();

export function checkpointIntervalMs(): number {
  const raw = Number(process.env.ONYX_WORKSPACE_CHECKPOINT_INTERVAL_MS ?? 300_000);
  return Number.isFinite(raw) && raw >= 30_000 ? Math.floor(raw) : 300_000;
}

/** Compute the workspace key the same way the route layer does (keep the
 *  two in lockstep — restore-on-create and the loop must target the same
 *  object namespace). */
export function workspaceKeyFor(mode: "shared" | "separate", conversationId: string | null): string {
  return sanitizeWorkspaceKey(
    mode === "separate" && conversationId ? `conv_${conversationId}` : "shared_workspace",
  );
}

/** Run one checkpoint now (shared by the loop + the final hook). When a
 *  caller captured an adapter (BYOK request scope), the tick uses THAT —
 *  interval callbacks fire outside the AsyncLocalStorage request scope. */
export async function runWorkspaceCheckpoint(
  sandbox: Sandbox,
  workspaceKey: string,
  trigger: BackupTrigger,
  capturedAdapter?: WorkspaceBackupStorageAdapter | null,
): Promise<{
  ok: boolean;
  snapshotId: string | null;
  noOp?: boolean;
  wipedWorkspace?: boolean;
  error?: string;
}> {
  const adapter = capturedAdapter ?? resolveConfiguredBackupAdapter();
  if (!adapter) {
    return { ok: false, snapshotId: null, error: "Workspace backup storage is not configured." };
  }
  logCheckpointEvent({
    event: "filesystem_snapshot_started",
    workspace_key: workspaceKey,
    sandbox_id: sandbox.sandboxId,
  });
  const result = await backupSandboxWorkspace(sandbox, workspaceKey, trigger, adapter);
  // SNAPSHOT RECYCLING (Workspace Persistence PRD §4.3): throttled GC —
  // no-ops when not due (default 1h), never concurrent with a push (the GC
  // takes the same workspace push lock as the backup above).
  try {
    scheduleSnapshotGcIfDue(adapter, workspaceKey);
  } catch {
    // best-effort — GC failure must never affect the checkpoint loop
  }
  logCheckpointEvent({
    event: result.ok ? "filesystem_snapshot_completed" : "filesystem_snapshot_failed",
    workspace_key: workspaceKey,
    sandbox_id: sandbox.sandboxId,
    snapshot_id: result.snapshotId,
    no_op: result.noOp ?? undefined,
    ...(result.ok ? {} : { error: result.error }),
  });
  return {
    ok: result.ok,
    snapshotId: result.snapshotId,
    noOp: result.noOp,
    wipedWorkspace: result.wipedWorkspace,
    error: result.error,
  };
}

/** Start (or renew the owner of) the periodic checkpoint loop for a
 *  workspace. Called whenever a sandbox is created/recovered for it. */
export function ensureWorkspaceCheckpointLoop(
  sandbox: Sandbox,
  workspaceKey: string,
  capturedAdapter?: WorkspaceBackupStorageAdapter | null,
): void {
  // BYOK adapters ride the request scope; capture it for the loop. When no
  // adapter resolves, persistence is disabled for this deployment.
  const adapter = capturedAdapter ?? resolveConfiguredBackupAdapter();
  if (!adapter) return;
  const existing = loops.get(workspaceKey);
  if (existing) {
    // Ownership renewal: the freshest sandbox wins the heartbeat lease —
    // and its adapter (BYOK keys may have been rotated in Settings).
    existing.sandboxId = sandbox.sandboxId;
    existing.heartbeatAt = Date.now();
    if (capturedAdapter) existing.adapter = capturedAdapter;
    return;
  }
  const state: LoopState = {
    timer: null as unknown as ReturnType<typeof setInterval>,
    workspaceKey,
    sandboxId: sandbox.sandboxId,
    heartbeatAt: Date.now(),
    consecutiveFailures: 0,
    lastSnapshotId: null,
    adapter,
  };
  state.timer = setInterval(() => {
    void (async () => {
      try {
        const result = await runWorkspaceCheckpoint(sandbox, workspaceKey, "periodic", state.adapter);
        if (result.ok) {
          state.consecutiveFailures = 0;
          state.lastSnapshotId = result.snapshotId;
          state.heartbeatAt = Date.now();
        } else if (!/not configured/.test(result.error ?? "")) {
          state.consecutiveFailures += 1;
        }
        // EXEC-MIRROR SYNC (AI Runner Stability PRD §4/§9): keep the
        // server-side recovery bundle fresh for every ACTIVE execution —
        // tab-closed runs used to stop mirroring, so a mid-run sandbox
        // death could not be recovered (no bundle → the task restarted
        // from scratch). Best-effort; failures never stop the checkpoint
        // loop itself.
        try {
          const { syncActiveExecMirrors } = await import("@/lib/e2b/exec-recovery-manager");
          void syncActiveExecMirrors(sandbox);
        } catch {
          // best-effort mirror sync
        }
        // CIRCUIT BREAKER: after 5 consecutive failures (dead sandbox,
        // storage outage) stop the loop — restore-on-create and the manual
        // actions still work; a permanently failing timer only wastes
        // serverless time.
        if (state.consecutiveFailures >= 5) {
          logCheckpointEvent({
            event: "filesystem_snapshot_failed",
            workspace_key: workspaceKey,
            sandbox_id: state.sandboxId,
            error: `checkpoint loop stopped after ${state.consecutiveFailures} consecutive failures`,
          });
          clearInterval(state.timer);
          loops.delete(workspaceKey);
        }
      } catch (err) {
        state.consecutiveFailures += 1;
        logCheckpointEvent({
          event: "filesystem_snapshot_failed",
          workspace_key: workspaceKey,
          sandbox_id: state.sandboxId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }, checkpointIntervalMs());
  // Never keep the serverless instance alive just for checkpoints.
  if (typeof state.timer.unref === "function") state.timer.unref();
  loops.set(workspaceKey, state);
  logCheckpointEvent({
    event: "workspace_initialized",
    workspace_key: workspaceKey,
    sandbox_id: sandbox.sandboxId,
  });
}

/** Save-on-stop one-shot (PRD §5): pre-pause, pre-rotate, exec finalization. */
export async function finalWorkspaceCheckpoint(
  sandbox: Sandbox,
  workspaceKey: string,
): Promise<void> {
  await runWorkspaceCheckpoint(sandbox, workspaceKey, "checkpoint");
}

export function stopWorkspaceCheckpointLoop(workspaceKey: string): void {
  const state = loops.get(workspaceKey);
  if (state) {
    clearInterval(state.timer);
    loops.delete(workspaceKey);
  }
}

/** Test hook: how many loops are live. */
export function activeCheckpointLoops(): number {
  return loops.size;
}
