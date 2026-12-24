"use client";

/**
 * MID-RUN SANDBOX-RESET RECOVERY (2026-12-23, "AI can't survive sandbox
 * resets").
 *
 * auto-retrieve.ts covers APP START (boot). This module covers the OTHER
 * lane: the sandbox dying WHILE THE AGENT IS WORKING. E2B reclaims idle /
 * long-running serverless sandboxes mid-task; the E2B client's dead-sandbox
 * retry then creates a FRESH, EMPTY replacement so tool calls keep
 * succeeding — but every workspace file the agent had created is gone from
 * the sandbox's point of view. Without a restore the rest of the run
 * operates on a wiped workspace: file tools "lose" files, the model gets
 * confused, and the next push trips the mass-delete guard.
 *
 * maybeRestoreAfterSandboxReset() is the hook the E2B client fires after a
 * dead-sandbox recovery creates a replacement sandbox. It:
 *   1. dedupes per (apiKey, conversationId, mode) with a 90s cooldown;
 *   2. resolves the user + credentials (same pattern as auto-persist);
 *   3. respects the Settings opt-out (auto_workspace_retrieve === false);
 *   4. classifies the fresh sandbox (empty / default / has_work) — a
 *      sandbox that already holds work is NEVER overwritten;
 *   5. restores the active snapshot (incremental, hash-verified);
 *   6. records the outcome on the persist-status record (lane "restore")
 *      and bumps the workspace version so file panels refresh.
 *
 * Everything is best-effort: a restore failure NEVER propagates to the
 * caller (the tool call that triggered the recovery must still succeed or
 * fail on its own merits).
 */

import {
  retrieveWorkspaceSnapshot,
  type HfRetrieveResult,
} from "./workspace-snapshots";
import { resolveHfWorkspace } from "./workspace-creds";
import { setPersistStatus } from "./persist-status";
import { getE2BClient } from "@/lib/workspace/client";
import { classifyWorkspaceState } from "./local-state";

/** Cooldown per recovery target — one restore attempt per 90s. */
const COOLDOWN_MS = 90_000;
const lastAttempt = new Map<string, number>();
let inFlight: Promise<RecoveryResult> | null = null;

export interface RecoveryResult {
  attempted: boolean;
  restored: boolean;
  detail?: string;
  result?: HfRetrieveResult;
}

function targetKey(apiKey: string, conversationId: string | null, mode: string): string {
  return `${apiKey.slice(-6)}:${mode}:${conversationId ?? "-"}`;
}

/** Tests: clear the cooldown map. */
export function resetMidrunRecoveryForTests(): void {
  lastAttempt.clear();
  inFlight = null;
}

/**
 * Fire-and-forget restore hook — called by the E2B client right after a
 * dead-sandbox recovery produced a replacement sandbox. Never throws; the
 * returned promise always resolves.
 */
export function maybeRestoreAfterSandboxReset(opts: {
  apiKey: string;
  conversationId?: string | null;
  mode?: "shared" | "separate";
  reason?: string;
}): Promise<RecoveryResult> {
  const key = targetKey(opts.apiKey, opts.conversationId ?? null, opts.mode ?? "shared");
  const last = lastAttempt.get(key) ?? 0;
  if (Date.now() - last < COOLDOWN_MS) {
    return Promise.resolve({ attempted: false, restored: false, detail: "cooldown" });
  }
  if (inFlight) return inFlight;
  inFlight = runRestore(opts, key).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runRestore(
  opts: {
    apiKey: string;
    conversationId?: string | null;
    mode?: "shared" | "separate";
    reason?: string;
  },
  key: string,
): Promise<RecoveryResult> {
  lastAttempt.set(key, Date.now());
  try {
    // Browser-only lane (the client hook only fires there, but tests/SSR
    // import this module too).
    if (typeof window === "undefined") {
      return { attempted: false, restored: false, detail: "non-browser" };
    }

    // 1. Identities + credentials (same resolution order as auto-persist).
    const [{ settingsService }, { useAuthStore }] = await Promise.all([
      import("@/lib/services"),
      import("@/stores"),
    ]);
    const userId = useAuthStore.getState().user?.id;
    if (!userId) {
      return { attempted: false, restored: false, detail: "no signed-in user" };
    }
    const settings = await settingsService.get(userId);
    if (settings.auto_workspace_retrieve === false) {
      return { attempted: false, restored: false, detail: "auto-retrieve disabled in Settings" };
    }
    const e2bKey = await settingsService.getDecryptedSandboxKey(userId);
    if (!e2bKey) {
      return { attempted: false, restored: false, detail: "no E2B key" };
    }
    const hfWs = await resolveHfWorkspace(userId);
    if (!hfWs) {
      return { attempted: false, restored: false, detail: "no Hugging Face token" };
    }

    // 2. The replacement sandbox must be empty/default — NEVER overwrite
    //    a sandbox that already holds work (the server-side rotation backup
    //    may have restored files into it before this hook ran).
    const client = getE2BClient(
      e2bKey,
      opts.conversationId ?? null,
      opts.mode === "separate" ? "separate" : "shared",
    );
    let paths: string[];
    try {
      paths = (await client.walkFiles()).map((e) => e?.path ?? "").filter(Boolean);
    } catch (e) {
      return { attempted: false, restored: false, detail: `sandbox unreachable: ${e instanceof Error ? e.message : String(e)}` };
    }
    const state = classifyWorkspaceState(paths);
    if (state === "has_work") {
      return { attempted: false, restored: false, detail: "replacement sandbox already holds work" };
    }

    // 3. Restore the ACTIVE snapshot (retrieve defaults to the pointer
    //    snapshot when no explicit id is given).
    const result = await retrieveWorkspaceSnapshot({
      e2b: client,
      hf: hfWs.hf,
      onStage: (ev) => console.info(`[midrun-recovery] ${ev.detail}`),
    });
    const restored = result.ok && result.status !== "error";
    setPersistStatus({
      at: Date.now(),
      lane: "restore",
      ok: restored,
      status: restored ? "restored" : "error",
      detail: restored
        ? `Sandbox reset recovered mid-run (${opts.reason ?? "dead sandbox"}): restored ${result.filesDownloaded + result.filesReused} files from snapshot ${result.snapshotId ?? "?"}.`
        : result.errors[0]?.message ?? "mid-run restore failed",
      snapshotId: result.snapshotId,
    });
    if (restored) {
      // Make the restored tree visible to every consumer (file panels,
      // dirty-tracking) and toast so the user KNOWS the run survived.
      try {
        const { bumpWorkspaceVersion } = await import("@/lib/tools/workspace-snapshot");
        bumpWorkspaceVersion("files");
      } catch {
        /* best-effort */
      }
      try {
        const { toast } = await import("sonner");
        toast.success("Sandbox reset detected — workspace restored", {
          description: `${result.filesDownloaded + result.filesReused} files recovered from the latest snapshot. The run continues.`,
          duration: 8000,
        });
      } catch {
        /* sonner unavailable — status record still stands */
      }
    }
    return { attempted: true, restored, result };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    setPersistStatus({ at: Date.now(), lane: "restore", ok: false, status: "error", detail });
    return { attempted: true, restored: false, detail };
  }
}
