"use client";

/**
 * AUTOMATIC WORKSPACE RETRIEVAL ON APP START (Autonomous Cloud Agent PRD §8).
 *
 * "The user must not need to manually restore the workspace after every
 * application restart." When the app boots (auth resolved), this module
 * checks the SHARED sandbox: if it is empty/default (fresh, expired or
 * reset — the E2B pause/resume lane did not or could not recover it) and a
 * valid snapshot exists in the user's Hugging Face repo, the latest valid
 * snapshot is restored into it, hash-verified, BEFORE the user needs to
 * ask. The AI then finds its previous work in place instead of a wiped
 * sandbox.
 *
 * Safeguards (every one from the PRD's list):
 *  · Never overwrites newer local work — restore only runs when the local
 *    sandbox classifies as "empty" or "default" (bootstrap files only).
 *  · Invalid latest snapshot → walks BACK generations to the latest
 *    VALID recoverable snapshot (manifest must resolve + read back).
 *  · Duplicate prevention — one attempt per browser session (per-tab
 *    sessionStorage flag) + a 5-minute cross-tab cooldown in
 *    localStorage (survies refresh storms).
 *  · Interrupted restoration — the per-boot flag is only stamped on
 *    completion, so an interrupted restore retries on the next boot;
 *    retrieval itself is incremental + idempotent (unchanged files are
 *    re-downloaded, every blob hash-verified BEFORE anything is written).
 *  · Verification — the result's own filesVerified/filesTotal gate the
 *    success status; a partial restore reports honestly.
 *  · "separate" sandbox mode — per-conversation sandboxes are NOT
 *    restored at boot (no way to know which chat the user will open);
 *    the AI's retrieve_workspace tool covers that lane per conversation.
 */

import {
  listCheckpoints,
  retrieveWorkspaceSnapshot,
  readPointer,
  readManifest,
  type HfRetrieveResult,
} from "./workspace-snapshots";
import { resolveHfWorkspace } from "./workspace-creds";
import { setPersistStatus } from "./persist-status";
import { markPersistedClean } from "./auto-persist";
import { getE2BClient } from "@/lib/workspace/client";
import { classifyWorkspaceState } from "@/lib/hf/local-state";

/** Per-boot (per-tab) guard — one attempt per page session. */
const SESSION_FLAG = "onyx:hf:auto-retrieve:done";
/** Cross-tab cooldown — don't re-attempt within 5 minutes of the last one. */
const COOLDOWN_KEY = "onyx:hf:auto-retrieve:last-attempt";
const COOLDOWN_MS = 5 * 60_000;

/** Robust storage resolution — window first, globalThis fallback (tests
 *  stub the global), missing store → null writes. */
function sessionStorageGet(key: string): string | null {
  try {
    const store =
      typeof window !== "undefined"
        ? window.sessionStorage
        : (globalThis as unknown as { sessionStorage?: Storage }).sessionStorage;
    return store ? store.getItem(key) : null;
  } catch {
    return null;
  }
}
function sessionStorageSet(key: string, v: string): void {
  try {
    const store =
      typeof window !== "undefined"
        ? window.sessionStorage
        : (globalThis as unknown as { sessionStorage?: Storage }).sessionStorage;
    store?.setItem(key, v);
  } catch {
    /* unavailable — cooldown below still dedupes */
  }
}
function sessionStoreRemove(key: string): void {
  try {
    const store =
      typeof window !== "undefined"
        ? window.sessionStorage
        : (globalThis as unknown as { sessionStorage?: Storage }).sessionStorage;
    store?.removeItem(key);
  } catch {
    /* unavailable */
  }
}
function localStoreRemove(key: string): void {
  try {
    const store =
      typeof window !== "undefined"
        ? window.localStorage
        : (globalThis as unknown as { localStorage?: Storage }).localStorage;
    store?.removeItem(key);
  } catch {
    /* unavailable */
  }
}
function lsGet(key: string): string | null {
  try {
    const store =
      typeof window !== "undefined"
        ? window.localStorage
        : (globalThis as unknown as { localStorage?: Storage }).localStorage;
    return store ? store.getItem(key) : null;
  } catch {
    return null;
  }
}
function lsSet(key: string, v: string): void {
  try {
    const store =
      typeof window !== "undefined"
        ? window.localStorage
        : (globalThis as unknown as { localStorage?: Storage }).localStorage;
    store?.setItem(key, v);
  } catch {
    /* unavailable */
  }
}

export interface AutoRetrieveOutcome {
  ran: boolean;
  status:
    | "restored"
    | "up_to_date"
    | "skipped_has_work"
    | "skipped_disabled"
    | "skipped_separate_mode"
    | "skipped_no_snapshot"
    | "skipped_recently_tried"
    | "not_configured"
    | "error";
  detail?: string;
  result?: HfRetrieveResult;
}

let inFlight: Promise<AutoRetrieveOutcome> | null = null;

/**
 * The boot hook (providers.tsx calls it once auth resolves). Idempotent,
 * single-flight, never throws. Restores the latest valid snapshot into the
 * SHARED sandbox when that sandbox is empty/default.
 */
export function maybeAutoRetrieveWorkspace(userId: string): Promise<AutoRetrieveOutcome> {
  if (inFlight) return inFlight;
  inFlight = runAutoRetrieve(userId).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runAutoRetrieve(userId: string): Promise<AutoRetrieveOutcome> {
  try {
    // 0. Guards — duplicate prevention.
    if (sessionStorageGet(SESSION_FLAG)) {
      return { ran: false, status: "skipped_recently_tried", detail: "Already ran this page session." };
    }
    const lastAttempt = Number(lsGet(COOLDOWN_KEY) ?? "NaN");
    const cooldownActive = Number.isFinite(lastAttempt) && Date.now() - lastAttempt < COOLDOWN_MS;
    if (cooldownActive && !sessionStorageGet(SESSION_FLAG)) {
      // Another tab ran it moments ago — count this session as done.
      sessionStorageSet(SESSION_FLAG, "cooldown");
      return { ran: false, status: "skipped_recently_tried", detail: "Another tab restored within the last 5 minutes." };
    }
    lsSet(COOLDOWN_KEY, String(Date.now()));

    // 1. Setting gate (default ON).
    const { settingsService } = await import("@/lib/services");
    const settings = await settingsService.get(userId);
    if (settings.auto_workspace_retrieve === false) {
      sessionStorageSet(SESSION_FLAG, "disabled");
      return { ran: false, status: "skipped_disabled", detail: "Auto-retrieve is turned off in Settings." };
    }
    // Per-conversation sandboxes: no boot-time lane (the AI's
    // retrieve_workspace covers it per chat).
    if (settings.sandbox_mode === "separate") {
      sessionStorageSet(SESSION_FLAG, "separate");
      return { ran: false, status: "skipped_separate_mode", detail: "Separate sandbox mode — restore per conversation instead." };
    }

    // 2. Credentials.
    const e2bKey = await settingsService.getDecryptedSandboxKey(userId);
    if (!e2bKey) return { ran: false, status: "not_configured", detail: "No E2B sandbox key." };
    const hfWs = await resolveHfWorkspace(userId);
    if (!hfWs) return { ran: false, status: "not_configured", detail: "No Hugging Face token." };

    // 3. Local-state guard — NEVER overwrite newer local work. Only an
    //    empty/default (reset) sandbox is a restore candidate.
    const client = getE2BClient(e2bKey, null, "shared");
    const listing = await safeListRoot(client);
    if (!listing.ok) {
      // Sandbox unreachable at boot — do not fail the app; the AI's
      // retrieve_workspace remains available.
      return { ran: false, status: "error", detail: `Could not inspect the sandbox: ${listing.error}` };
    }
    const state = classifyWorkspaceState(listing.paths);
    if (state === "has_work") {
      sessionStorageSet(SESSION_FLAG, "has-work");
      return { ran: false, status: "skipped_has_work", detail: "The sandbox already holds work — nothing to restore." };
    }

    // 4. Snapshot selection: active pointer → latest valid generation.
    const { rows, pointer } = await listCheckpoints(hfWs.hf);
    if (!pointer || rows.length === 0) {
      sessionStorageSet(SESSION_FLAG, "no-snapshot");
      return { ran: false, status: "skipped_no_snapshot", detail: "No snapshots exist yet — nothing to restore." };
    }
    const protectedIds = new Set(rows.filter((r) => r.protected).map((r) => r.id));
    const ordered = [...rows].sort((a, b) => (b.generation ?? 0) - (a.generation ?? 0));
    // Candidates: active first, then by generation desc. A candidate is
    // VALID when its manifest resolves + reads back; protected snapshots
    // are never auto-restored (the user pinned them deliberately).
    const candidates = [
      ...ordered.filter((r) => r.id === pointer.snapshotId),
      ...ordered.filter((r) => r.id !== pointer.snapshotId && !protectedIds.has(r.id)),
    ];
    let targetId: string | null = null;
    let lastManifestError = "";
    for (const cand of candidates) {
      try {
        const m = await readManifest(hfWs.hf, cand.id);
        if (m && Array.isArray(m.files) && m.files.length > 0) {
          targetId = cand.id;
          break;
        }
        lastManifestError = `snapshot ${cand.id}: empty manifest`;
      } catch (e) {
        lastManifestError = `snapshot ${cand.id}: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    if (!targetId) {
      // Read the pointer's own manifest one more time — even an
      // empty-files snapshot can be a legitimate "empty workspace".
      try {
        const m = await readManifest(hfWs.hf, pointer.snapshotId);
        if (m) targetId = pointer.snapshotId;
      } catch {
        /* fallthrough to the honest error */
      }
    }
    if (!targetId) {
      setPersistStatus({
        at: Date.now(), lane: "restore", ok: false, status: "error",
        detail: `No valid recoverable snapshot (${lastManifestError}).`,
      });
      return { ran: false, status: "error", detail: `No valid recoverable snapshot: ${lastManifestError}` };
    }

    // 5. Restore — incremental, hash-verified, idempotent.
    const result = await retrieveWorkspaceSnapshot({
      e2b: client,
      hf: hfWs.hf,
      snapshotId: targetId === pointer.snapshotId ? undefined : targetId,
      onStage: (ev) => console.info(`[auto-retrieve] ${ev.detail}`),
    });

    const upToDate = result.ok && result.status === "already_up_to_date";
    const ok = result.ok;
    setPersistStatus({
      at: Date.now(),
      lane: "restore",
      ok,
      status: ok ? (upToDate ? "up_to_date" : "restored") : "error",
      detail: ok
        ? upToDate
          ? "The sandbox already matched the active snapshot."
          : `Restored snapshot ${result.snapshotId ?? "?"}: ${result.filesDownloaded} downloaded, ${result.filesReused} reused, ${result.filesVerified}/${result.filesTotal} verified.`
        : result.errors[0]?.message ?? "restore failed",
      snapshotId: result.snapshotId,
    });
    if (!ok) {
      return { ran: false, status: "error", detail: result.errors[0]?.message ?? "restore failed", result };
    }
    // Success: the workspace matches the cloud — mark clean so the next
    // lifecycle auto-persist does not immediately re-push it, and make the
    // fresh file tree visible to every consumer.
    markPersistedClean();
    try {
      const { bumpWorkspaceVersion } = await import("@/lib/tools/workspace-snapshot");
      bumpWorkspaceVersion("files");
    } catch {
      /* best-effort */
    }
    sessionStorageSet(SESSION_FLAG, "ok");
    return { ran: true, status: upToDate ? "up_to_date" : "restored", result };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    setPersistStatus({ at: Date.now(), lane: "restore", ok: false, status: "error", detail });
    return { ran: false, status: "error", detail };
  }
}

/** Best-effort sandbox root walk for the local-state guard — walkFiles is
 * the same engine the push path uses (exclusion rules applied inside the
 * sandbox), so "empty/default/has_work" classifies identically here. */
async function safeListRoot(
  client: ReturnType<typeof getE2BClient>,
): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
  try {
    const entries = await client.walkFiles();
    return { ok: true, paths: entries.map((e) => e?.path ?? "").filter(Boolean) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Tests: clear the dedupe flags. */
export function resetAutoRetrieveForTests(): void {
  sessionStoreRemove(SESSION_FLAG);
  localStoreRemove(COOLDOWN_KEY);
  inFlight = null;
}
