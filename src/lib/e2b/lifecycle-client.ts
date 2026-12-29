"use client";

/**
 * E2B sandbox lifecycle client.
 *
 * AI Runner Stability PRD §2: the pause/autoResume persistency machinery is
 * GONE — E2B is no longer a durable filesystem provider (frozen sandboxes
 * silently resurrecting old crashed files was the bug). What remains:
 *   - KEEPALIVE: extends RUNNING sandboxes' timeout windows while the app
 *     is open (interactive UX — no mid-session recreation).
 *   - LIFECYCLE STATUS: lists the account's sandboxes (Settings UI).
 * Durable files: Hugging Face workspace snapshots. Task continuity: the exec
 * checkpoint lane + exec_recover on a replacement sandbox.
 */

import { useEffect } from "react";
import { frontendProtectedSandboxIds } from "@/lib/agent/detached-active";

/** Module cache for the pagehide beacon: (decrypted key, known sandbox ids).
 *  Refreshed on mount + on visibility regain (the key decrypt is async and
 *  cannot run during unload — it must be pre-warmed). */
let cachedKey: string | null = null;
let cachedSandboxIds: string[] = [];

/** E2B localStorage slot prefix — every workspace sandbox id the browser
 *  knows lives at `e2b-sandbox-id:<apiKey>[:<conversationId>]`. */
const SANDBOX_ID_PREFIX = "e2b-sandbox-id:";

/** All sandbox ids the browser currently knows about (localStorage scan +
 *  the in-module cache). Deduped. */
export function knownSandboxIds(): string[] {
  const ids = new Set<string>(cachedSandboxIds);
  if (typeof window !== "undefined") {
    try {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith(SANDBOX_ID_PREFIX)) {
          const v = window.localStorage.getItem(k);
          if (v) ids.add(v);
        }
      }
    } catch {
      // private mode / quota — the module cache still helps
    }
  }
  return [...ids];
}

/** Clear every persisted sandbox-id slot + rotation clock (fresh-start
 *  flows: Start New Sandbox / reset). The next operation re-resolves a
 *  sandbox through the normal chain — the metadata lookup finds the fresh
 *  RUNNING sandbox, and a killed one can never be reconnected. */
export function clearSandboxIdSlots(): void {
  if (typeof window === "undefined") return;
  try {
    const doomed: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (
        k &&
        (k.startsWith(SANDBOX_ID_PREFIX) || k.startsWith("e2b-sandbox-createdAt:"))
      ) {
        doomed.push(k);
      }
    }
    for (const k of doomed) window.localStorage.removeItem(k);
    cachedSandboxIds = [];
  } catch {
    // private mode — best-effort
  }
}

/** Refresh the module cache (called on mount + visibility regain). */
async function refreshLifecycleCache(): Promise<void> {
  try {
    const [{ settingsService }, { useAuthStore }] = await Promise.all([
      import("@/lib/services"),
      import("@/stores"),
    ]);
    const userId = useAuthStore.getState().user?.id;
    if (!userId) return;
    // EFFECTIVE key (vault → legacy localStorage → ENV sentinel): the
    // server-key (sentinel) configuration gets keepalive too, not just
    // personal-key users.
    const { getEffectiveE2BKey } = await import("./env-key");
    const key = await getEffectiveE2BKey(userId);
    if (key) cachedKey = key;
    cachedSandboxIds = knownSandboxIds();
  } catch {
    // best-effort — keepalive simply skips when no key is available.
  }
}

export interface LifecycleSandbox {
  sandboxId: string;
  state: string;
  startedAt: string;
  ageMs: number;
  scope: string | null;
  conversationId: string | null;
}

/** List the account's sandboxes with lifecycle state (Settings UI). */
export async function fetchLifecycleStatus(apiKey: string): Promise<LifecycleSandbox[]> {
  const res = await fetch("/api/e2b/sandbox", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey, action: "lifecycle_status" }),
  });
  const data = (await res.json().catch(() => ({}))) as { sandboxes?: LifecycleSandbox[] };
  return data.sandboxes ?? [];
}

/** KEEPALIVE CADENCE — resets every known sandbox's E2B timeout window
 *  while the app is open. Without it the 1h Hobby-plan window expires on
 *  ACTIVE sessions too and the next `ls -la` pays a full sandbox
 *  recreation + Hugging Face workspace restore (tens of seconds) before
 *  the first byte. Only fires while the document is VISIBLE (a hidden tab
 *  must not hold sandboxes awake); a closed app lets the sandbox expire —
 *  the workspace is restored from Hugging Face on the next open. */
const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000;

async function keepaliveKnownSandboxes(): Promise<void> {
  if (!cachedKey) return;
  const isVisible =
    typeof document === "undefined" || document.visibilityState === "visible";
  // When hidden / backgrounded / in Android floating window, NEVER hold idle
  // sandboxes awake — ONLY extend timeout windows for sandboxes actively
  // running a protected detached execution so E2B doesn't prematurely pause/expire.
  const protectedIds = frontendProtectedSandboxIds();
  const targets = isVisible
    ? knownSandboxIds()
    : knownSandboxIds().filter((id) => protectedIds.has(id));
  for (const sandboxId of targets) {
    try {
      await fetch("/api/e2b/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: cachedKey,
          action: "keepalive",
          sandboxId,
        }),
      });
    } catch {
      // best-effort
    }
  }
}

/**
 * SandboxLifecycleSync — mount ONCE (app providers). Pre-warms the
 * lifecycle caches while visible and runs the keepalive loop that keeps
 * interactive sandboxes from expiring mid-session.
 */
export function SandboxLifecycleSync(): null {
  useEffect(() => {
    // WARM-UP ON OPEN (the "simple tools take 1-3 minutes" fix,
    // 2026-11-05): the pagehide auto-pause freezes every known sandbox,
    // and the old loop's FIRST tick was 4 minutes after mount — so the
    // first tool call after reopening the app paid the full paused-sandbox
    // resume (memory restore of a browser-heavy sandbox) INLINE. Resuming
    // in the background the moment the app opens (and whenever the tab
    // becomes visible again) means the user's first read_file lands on a
    // RUNNING sandbox.
    const warmUp = () => {
      void refreshLifecycleCache().then(() => {
        void keepaliveKnownSandboxes();
      });
    };
    warmUp();
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      void refreshLifecycleCache();
      void keepaliveKnownSandboxes();
    };
    // ── BACKGROUND-TAB RESYNC (PRD §6/§7 — background-tab freeze) ────────
    // Browser timers throttle to ~1/minute in hidden tabs, so a background
    // chat's 2s adopt-watchdog collapses while the cloud execution keeps
    // running. The moment the tab becomes visible (or the page is restored
    // from the bfcache via pageshow), wake every active detached adopt loop
    // to poll IMMEDIATELY — the UI resyncs with the authoritative execution
    // state in ~150ms instead of waiting out the throttled timer. Visibility
    // triggers SYNCHRONIZATION only; it never pauses or aborts execution.
    // (The SSE lane additionally self-nudges on visible — the TAB-FREEZE
    // reconnect in detached-run — this covers the poll watchdog.)
    const resyncVisible = () => {
      if (document.visibilityState !== "visible") return;
      void import("@/lib/agent/detached-run")
        .then(({ wakeDetachedAdopters }) => wakeDetachedAdopters())
        .catch(() => {
          // module unavailable in this surface — nothing to wake
        });
    };
    document.addEventListener("visibilitychange", resyncVisible);
    window.addEventListener("pageshow", resyncVisible);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("storage", refresh);
    // KEEPALIVE LOOP (visible sessions only — see keepaliveKnownSandboxes).
    const keepaliveTimer = setInterval(() => {
      void keepaliveKnownSandboxes();
    }, KEEPALIVE_INTERVAL_MS);
    return () => {
      document.removeEventListener("visibilitychange", resyncVisible);
      window.removeEventListener("pageshow", resyncVisible);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("storage", refresh);
      clearInterval(keepaliveTimer);
    };
  }, []);
  return null;
}
