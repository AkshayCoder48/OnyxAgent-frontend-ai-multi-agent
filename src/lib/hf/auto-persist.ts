"use client";

/**
 * Automatic workspace persistence (PRD §8).
 *
 * finalizeWorkspaceCheckpoint() is THE shared lifecycle hook. It is fired by
 * the execution lifecycle itself — never by another AI response — from:
 *
 *   • executionHub.finishExecution()  → covers normal completion, LLM/tool
 *     errors, foreground user-Stop, runner crashes, and every detached-run
 *     landing (they all funnel through finishExecution).
 *   • stopDetachedRun()               → user Stop on a live background run
 *     (that path settles outside the hub).
 *   • sandbox rotation (idle only)   → before an old sandbox is replaced.
 *
 * Semantics:
 *   • single-flight — concurrent triggers coalesce into one push;
 *   • dirty-gated — skipped entirely when no file tool has mutated the
 *     workspace since the last successful persist (fsVersion counter);
 *   • no-throw — a failed auto-persist never breaks the execution lifecycle;
 *   • fresh AbortSignal — the run's aborted signal must NOT abort the
 *     final checkpoint (a push triggered BY a Stop must complete).
 */

import { getWorkspaceFsVersion } from "@/lib/tools/workspace-snapshot";
import { pushWorkspaceSnapshot, type HfPushResult, type PushSource } from "./workspace-snapshots";
import { resolveHfWorkspace, stampHfLastPushed } from "./workspace-creds";
import { getE2BClient } from "@/lib/workspace/client";
import {
  setPersistStatus,
  shouldToastFailure,
  type PersistStatus,
} from "./persist-status";

/** Fire the user-visible failure surface for a lost-work outcome. Never
 *  throws; the toast is best-effort (the persisted status record is the
 *  durable surface — the model + Files panel read that regardless). */
async function surfacePersistFailure(s: PersistStatus): Promise<void> {
  if (!shouldToastFailure(s)) return;
  try {
    const { toast } = await import("sonner");
    if (s.status === "not_configured") {
      toast.error("Workspace auto-save is OFF — files are NOT being saved", {
        description:
          "No Hugging Face token is configured. Files in this sandbox will be LOST when it resets. Add a write-enabled token in Settings → API Keys → Hugging Face, or use Push Workspace in the Files panel.",
        duration: 12000,
      });
    } else {
      toast.error("Workspace auto-save failed", {
        description: `${s.detail ?? s.status}. Latest files are not checkpointed yet — the next run retries automatically, or use Push Workspace in the Files panel now.`,
        duration: 10000,
      });
    }
  } catch {
    /* sonner unavailable (tests/SSR) — the status record still stands */
  }
}

const LAST_FS_VERSION_KEY = "onyx:hf:last-fs-version";

/** localStorage access that tolerates non-browser environments (tests,
 *  SSR) — an unavailable store simply reads as dirty + skips the marker. */
function lsGet(key: string): string | null {
  try {
    const store = typeof window !== "undefined" ? window.localStorage : (globalThis as unknown as { localStorage?: Storage }).localStorage;
    return store ? store.getItem(key) : null;
  } catch {
    return null;
  }
}
function lsSet(key: string, value: string): void {
  try {
    const store = typeof window !== "undefined" ? window.localStorage : (globalThis as unknown as { localStorage?: Storage }).localStorage;
    store?.setItem(key, value);
  } catch {
    /* unavailable — next trigger re-pushes (safe direction) */
  }
}

let inflight: Promise<HfPushResult | null> | null = null;

/** True while an automatic persistence pass is running (UI locks on it). */
export function isAutoPersisting(): boolean {
  return inflight !== null;
}

/** Mark the workspace as persisted (clean) — called after a successful
 *  push by auto-persist AND by the push_workspace tool, so the next
 *  lifecycle trigger skips a duplicate snapshot. */
export function markPersistedClean(): void {
  lsSet(LAST_FS_VERSION_KEY, String(getWorkspaceFsVersion()));
}

/** True when the workspace has been mutated since the last successful
 *  persist. The fsVersion counter is per-tab; a fresh tab (counter reset)
 *  always reads as dirty until its first persist — the safe direction. */
export function workspaceDirtySinceLastPersist(): boolean {
  try {
    const last = Number(lsGet(LAST_FS_VERSION_KEY) ?? "NaN");
    return getWorkspaceFsVersion() !== last;
  } catch {
    return true;
  }
}

export interface FinalizeCheckpointOptions {
  userId?: string;
  conversationId?: string | null;
  source: PushSource;
  reason?: string;
}

/** SHARED PUSH GATE (2026-12-21 bug-hunt): every workspace snapshot push
 *  (lifecycle auto-persist AND the AI's explicit push_workspace call) is
 *  serialized through this queue. Concurrent pushes both read the same
 *  checkpoints.json / pointer.json, compute snapshots from the
 *  pre-first-commit state, and the second commit resurrects rows the first
 *  recorded (or drops the interleaved snapshot) while both flip the active
 *  pointer — last writer wins and the loser's blobs look unreferenced to
 *  GC. The workspace *lock* is display-only; THIS is the enforcement. */
let pushGateTail: Promise<unknown> = Promise.resolve();
export function withPushGate<T>(fn: () => Promise<T>): Promise<T> {
  const run = pushGateTail.then(fn, fn);
  pushGateTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Fire-and-forget safe: always resolves (never rejects). Returns the push
 * result, or null when there was nothing to do (not configured / clean).
 */
export async function finalizeWorkspaceCheckpoint(
  opts: FinalizeCheckpointOptions,
): Promise<HfPushResult | null> {
  // Single-flight: concurrent triggers (Stop + finishExecution firing in
  // the same tick) share ONE push instead of racing.
  if (inflight) return inflight;
  const run = withPushGate(() => doFinalize(opts)).finally(() => {
    inflight = null;
  });
  inflight = run;
  return run;
}

async function doFinalize(opts: FinalizeCheckpointOptions): Promise<HfPushResult | null> {
  try {
    // 1. Dirty gate — no file tool ran since the last persist → skip.
    if (!workspaceDirtySinceLastPersist()) {
      setPersistStatus({ at: Date.now(), lane: "auto", ok: true, status: "skipped:not_dirty" });
      return null;
    }

    // 2. Resolve identities + credentials.
    const [{ settingsService }, { useAuthStore }] = await Promise.all([
      import("@/lib/services"),
      import("@/stores"),
    ]);
    const userId = opts.userId ?? useAuthStore.getState().user?.id;
    if (!userId) {
      setPersistStatus({
        at: Date.now(), lane: "auto", ok: false, status: "not_configured",
        detail: "No signed-in user — the automatic checkpoint cannot resolve credentials.",
      });
      return null;
    }

    const e2bKey = await settingsService.getDecryptedSandboxKey(userId);
    if (!e2bKey) {
      setPersistStatus({
        at: Date.now(), lane: "auto", ok: false, status: "not_configured",
        detail: "No E2B sandbox key — the automatic checkpoint cannot reach the workspace.",
      });
      return null;
    }

    const hfWs = await resolveHfWorkspace(userId);
    if (!hfWs) {
      // HF not configured. Previously this was "quietly off" — the exact
      // silent lane that lost user files (2026-12-22 report: "AI not pushing
      // workspace after creating files"). Record it + toast so the user
      // KNOWS their files are not being saved.
      const status: PersistStatus = {
        at: Date.now(), lane: "auto", ok: false, status: "not_configured",
        detail: "No Hugging Face token configured (Settings → API Keys → Hugging Face).",
      };
      setPersistStatus(status);
      void surfacePersistFailure(status);
      return null;
    }

    // 3. Target the SAME sandbox the agent's tools used: per-conversation
    //    in "separate" mode, the shared sandbox otherwise.
    const settings = await settingsService.get(userId);
    // AUTO-COMMIT OPT-OUT (user directive 2026-12-20: "add option to turn
    // off auto Git commit"): with the toggle off, the lifecycle NEVER
    // pushes — the workspace is only saved by an explicit push_workspace
    // call. Read early (before any snapshot work) so opting out costs a
    // settings row, not a workspace scan.
    if (settings.auto_workspace_persist === false) {
      setPersistStatus({ at: Date.now(), lane: "auto", ok: true, status: "skipped:disabled" });
      return null;
    }
    const mode = settings.sandbox_mode === "separate" ? "separate" : "shared";
    const client = getE2BClient(
      e2bKey,
      mode === "separate" ? (opts.conversationId ?? null) : null,
      mode,
    );

    // 4. Push with a FRESH signal — never the run's aborted one.
    const result = await pushWorkspaceSnapshot({
      e2b: client,
      hf: hfWs.hf,
      source: opts.source,
      sessionId: opts.conversationId ?? undefined,
      onStage: (ev) => {
        if (ev.stage === "uploading" || ev.stage === "committing" || ev.stage === "verifying") {
          console.info(`[auto-persist:${opts.source}] ${ev.detail}`);
        }
      },
    });

    // 5. Stamp the clean marker + the "last pushed" display field, and
    //    record the outcome (the model + Files panel read it next turn).
    //    SAFETY-SHAPED outcomes (2026-12-24 loop fix): empty_blocked is a
    //    PROTECTION refusal — the cloud snapshot survives and the empty
    //    sandbox has nothing to lose — so it must NOT read as a failure on
    //    the auto lane. A "failed" record nagged the model's system prompt
    //    ("AUTO-SAVE FAILED — ACTION NEEDED") into re-pushing every turn.
    const finalOk =
      (result.ok && (result.status === "success" || result.status === "already_up_to_date")) ||
      result.status === "empty_blocked";
    setPersistStatus({
      at: Date.now(),
      lane: "auto",
      ok: finalOk,
      status: result.status,
      detail: result.errors?.[0]?.message,
      filesChanged: result.filesChanged,
      snapshotId: result.snapshotId,
    });
    if (!finalOk) void surfacePersistFailure({
      at: Date.now(), lane: "auto", ok: false, status: result.status,
      detail: result.errors?.[0]?.message, filesChanged: result.filesChanged, snapshotId: result.snapshotId,
    });
    if (finalOk) {
      lsSet(LAST_FS_VERSION_KEY, String(getWorkspaceFsVersion()));
      await stampHfLastPushed(userId);
    }
    return result;
  } catch (e) {
    // Never break the execution lifecycle — log, record, surface.
    const detail = e instanceof Error ? e.message : "unknown error";
    console.warn(`[auto-persist:${opts.source}] automatic checkpoint failed: ${detail}`);
    const status: PersistStatus = {
      at: Date.now(), lane: "auto", ok: false, status: "error", detail,
    };
    setPersistStatus(status);
    void surfacePersistFailure(status);
    return null;
  }
}
