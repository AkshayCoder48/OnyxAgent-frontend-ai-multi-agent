"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, useEffect, type ReactNode } from "react";
import { Toaster } from "sonner";
import { ThemeProvider } from "@/components/theme";
import { ExperimentalUiSync } from "@/components/experimental/experimental-ui";
import { TooltipProvider } from "@/components/ui";
import { GlobalErrorCapture } from "@/components/dev/global-error-capture";
import { applyPersistedAppearance } from "@/lib/appearance";
import { applyPersistedStreamingAnim } from "@/lib/streaming-motion";
import { SandboxLifecycleSync } from "@/lib/e2b/lifecycle-client";
import { useAuthStore } from "@/stores/auth-store";
import { isLegacyClassicUrl } from "@/lib/agent/provider-url";
import { hydrateModelPrefFromRows } from "@/lib/agent/model-pref";

interface ProvidersProps {
  children: ReactNode;
}

/**
 * AUTH BOOTSTRAP ON EVERY PAGE (the "key saved under the wrong user" fix).
 * The auth store's init() — which resolves the REAL user id (last-user-id →
 * Dexie users row) and unlocks the vault — used to run only where a useAuth
 * consumer happened to mount (chat page, some settings sections). A direct
 * load / refresh of Settings → E2B mounted none of them, so the store kept
 * the transient "local-user" with authResolved=false: the saved E2B key
 * landed on a phantom user row (or died on Dexie "Invalid key provided"),
 * the handoff prewarm then read the wrong user — no key → no pagehide
 * handoff → every running turn auto-cancelled on refresh. Mounting init()
 * here (the root providers wrap EVERY route) resolves the user everywhere
 * before any save can happen.
 */
function AuthInitializer() {
  useEffect(() => {
    void useAuthStore.getState().init();
  }, []);
  return null;
}

/**
 * LEGACY-ROW HEALER — the write-war winner against stale pre-migration tabs
 * (the "coming back changes my gen endpoint to text.pollinations" fix).
 *
 * Pre-migration app bundles (still running in old browser tabs) actively
 * DAMAGE the provider table: their mount effects re-seed a keyless row on
 * text.pollinations.ai AND their migrateLegacyPollinationsGateway runs the
 * OPPOSITE direction — it finds the row named "Pollinations" on
 * gen.pollinations.ai and FLIPS it onto the legacy host. Coming back to
 * such a tab therefore re-breaks the row the current app just healed.
 *
 * This root controller makes the CURRENT bundle win deterministically:
 *   · on boot (once the real user resolves) — sweep once;
 *   · on EVERY window focus/visibility return — sweep again, so any damage
 *     a ghost tab did while we were backgrounded is healed within
 *     milliseconds of the user returning to THIS tab.
 *
 * The sweep itself is migrateLegacyPollinationsGateway (new direction):
 * repoint-to-gen with the connected key + live models, delete when not
 * connected, and purge duplicate ghost rows. Cheap when nothing matches
 * (one indexed Dexie read).
 */
function LegacyRowHealer() {
  useEffect(() => {
    let stopped = false;

    const sweep = async () => {
      if (stopped || typeof document === "undefined") return;
      if (document.visibilityState === "hidden") return; // nothing to heal while hidden
      const { user, authResolved } = useAuthStore.getState();
      if (!authResolved || !user) return;
      try {
        // Quick pre-check: any row on the legacy host at all? (Keeps the
        // common no-op sweep to a single Dexie read with no dynamic-import
        // churn. Host-based, not name-based — renamed rows are just as
        // dead and must be healed too.)
        const { aiProviderService } = await import("@/lib/services");
        const rows = await aiProviderService.list(user.id);
        const damaged = rows.some((p) => isLegacyClassicUrl(p.base_url));
        if (!damaged) return;
        const { migrateLegacyPollinationsGateway } = await import("@/lib/agent/pollinations-healer");
        await migrateLegacyPollinationsGateway(user.id);
        console.info(
          "[healer] repointed a legacy text.pollinations.ai provider row back to the gen gateway",
        );
      } catch {
        // best-effort — every AI turn re-runs the same guard lazily anyway
      }
    };

    const unsubAuth = useAuthStore.subscribe((s, prev) => {
      if (s.authResolved && s.authResolved !== prev.authResolved) void sweep();
    });

    const onFocus = () => void sweep();
    const onVisible = () => {
      if (document.visibilityState === "visible") void sweep();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);

    // Initial sweep (covers the case where auth resolved before mount).
    void sweep();

    return () => {
      stopped = true;
      unsubAuth();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return null;
}

/**
 * MODEL-PREF HYDRATOR — restores the user's picked model on EVERY route
 * (the "a non-chat route uses a fixed model instead of my selected model"
 * fix).
 *
 * The persisted model preference (onyx:selected-model) used to be re-applied
 * ONLY by ChatControls' mount effect — a chat-page-only component. On any
 * other route (projects, subagent dashboards, a fresh tab,
 * …) the chat store booted as {null, null}, so the resolution
 * chains saw "no selection" and silently fell to the first active
 * provider's FIRST catalog model (in the alphabetical Pollinations catalog:
 * community/CloudCompile/dots-studio-dots-3-note-preview:free). The user's
 * pick was never lost — it was never RESTORED off the chat page.
 *
 * This root controller hydrates the persisted pick into the chat store:
 *   · once auth resolves (boot), and
 *   · on every window focus / visibility return (cheap Dexie read + an
 *     idempotent guarded write).
 *
 * hydrateModelPrefFromRows never overwrites an explicit in-store selection
 * and never resurrects a deleted/healed provider row through the stale
 * preference — the same semantics the chat page's restore always had.
 */
function ModelPrefHydrator() {
  useEffect(() => {
    let stopped = false;

    const hydrate = async () => {
      if (stopped || typeof document === "undefined") return;
      if (document.visibilityState === "hidden") return;
      const { user, authResolved } = useAuthStore.getState();
      if (!authResolved || !user) return;
      try {
        const { aiProviderService } = await import("@/lib/services");
        const rows = await aiProviderService.list(user.id);
        hydrateModelPrefFromRows(rows);
      } catch {
        // best-effort — provider resolution re-runs the same hydration
        // against its own provider list at resolution time anyway
      }
    };

    const unsubAuth = useAuthStore.subscribe((s, prev) => {
      if (s.authResolved && s.authResolved !== prev.authResolved) void hydrate();
    });

    const onFocus = () => void hydrate();
    const onVisible = () => {
      if (document.visibilityState === "visible") void hydrate();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);

    void hydrate(); // initial (covers auth resolved before mount)

    return () => {
      stopped = true;
      unsubAuth();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return null;
}

/** Apply the persisted appearance (background + font) on app mount. */
function ColorSchemeInitializer() {
  useEffect(() => {
    // APPEARANCE ENGINE (Appearance PRD §1–§2): one default theme; the
    // only persisted customization is the background colour + font size.
    // This also WIPES the legacy brand/scheme preset keys, so users coming
    // from the old multi-preset system land on the unified default.
    applyPersistedAppearance();
    applyPersistedStreamingAnim();
  }, []);
  return null;
}

/**
 * AUTO WORKSPACE RETRIEVAL ON APP START (Autonomous Cloud Agent PRD §8 —
 * "the user must not need to manually restore the workspace after every
 * application restart"). Once auth resolves, the latest valid HF snapshot
 * is restored into the SHARED sandbox — but ONLY when that sandbox is
 * empty/default (fresh/expired/reset; the E2B pause-resume lane didn't or
 * couldn't recover it). Never clobbers a sandbox that already holds work;
 * single attempt per page session + 5-minute cross-tab cooldown; a
 * restored workspace is marked clean so the next lifecycle stop doesn't
 * immediately re-push it. See lib/hf/auto-retrieve.ts for the full
 * safeguard list.
 */
function AutoWorkspaceRetrieve() {
  useEffect(() => {
    let stopped = false;
    const run = async () => {
      if (stopped || typeof document === "undefined") return;
      const { user, authResolved } = useAuthStore.getState();
      if (!authResolved || !user) return;
      try {
        const { maybeAutoRetrieveWorkspace } = await import("@/lib/hf/auto-retrieve");
        const outcome = await maybeAutoRetrieveWorkspace(user.id);
        if (outcome.status === "restored") {
          const { toast } = await import("sonner");
          toast.success("Workspace restored", {
            description: "The latest snapshot was restored into the sandbox after the restart.",
          });
        } else if (outcome.status === "error") {
          console.warn(`[auto-retrieve] ${outcome.detail ?? "failed"}`);
        } else {
          console.info(`[auto-retrieve] ${outcome.status}: ${outcome.detail ?? ""}`);
        }
      } catch (e) {
        // Never break boot — the AI's retrieve_workspace remains available.
        console.warn("[auto-retrieve] boot restore failed", e);
      }
    };
    const unsubAuth = useAuthStore.subscribe((s, prev) => {
      if (s.authResolved && s.authResolved !== prev.authResolved) void run();
    });
    void run(); // covers auth resolved before mount
    return () => {
      stopped = true;
      unsubAuth();
    };
  }, []);
  return null;
}

export function Providers({ children }: ProvidersProps) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 5 * 60 * 1000,
            gcTime: 30 * 60 * 1000,
            refetchOnWindowFocus: false,
            refetchOnReconnect: "always",
            retry: 1,
          },
          mutations: {
            retry: 0,
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <ColorSchemeInitializer />
        <ExperimentalUiSync />
        {/* Auth bootstrap FIRST (see AuthInitializer note above). */}
        <AuthInitializer />
        {/* LEGACY-ROW HEALER — wins the write war against stale
            pre-migration tabs that flip the gen Pollinations row back onto
            the retired text.pollinations.ai host (see its doc comment). */}
        <LegacyRowHealer />
        {/* MODEL-PREF HYDRATOR — restores the user's picked model on every
            route so non-chat surfaces never fall back to a "fixed" first
            catalog model (see its doc comment). */}
        <ModelPrefHydrator />
        {/* E2B lifecycle (restored 2026-12-24 follow-up PRD): pre-warms the
            lifecycle caches + runs the interactive-sandbox KEEPALIVE while
            the app is open (interactive UX — no mid-session recreation).
            Durable files live in HF snapshots; this is lifecycle only. */}
        <SandboxLifecycleSync />
        {/* AUTO WORKSPACE RETRIEVE (PRD §8): when the shared sandbox comes
            back empty/reset after a restart, the latest valid snapshot is
            restored automatically before the user has to ask. */}
        <AutoWorkspaceRetrieve />
        {/* Task 41 — scheduled tasks: the app-side scheduler heartbeat. On
            open (+ every 60s while visible) it ticks the sandbox daemon
            (re-arming the engine + watchdog + the 24h window), refreshes
            the task mirrors from the registry (the authority), and syncs
            the task chats (inbox push + idempotent occurrence landing) so
            anything that fired while the app was closed appears in its
            chat. The daemon itself keeps firing with the app closed —
            this only re-arms + reconciles when someone is looking. */}
        <ScheduledTaskSync />
        <TooltipProvider>{children}</TooltipProvider>
        <Toaster richColors position="bottom-right" />
        {/* Global error nets — every capture lands in the log store, shown
            by the docked Logs panel in the chat workspace (no floating UI). */}
        <GlobalErrorCapture />
      </ThemeProvider>
    </QueryClientProvider>
  );
}

// ---------------------------------------------------------------------------
// SCHEDULED TASK SYNC (Task 41 — unified scheduled engine) — the app-side
// scheduler heartbeat. The daemon inside the sandbox owns the firing (it
// keeps working while the app is closed); this reconciles on return:
//   · tick — re-arm the daemon + watchdog + the 24h window (idempotent,
//     duplicate-proof — see sched_daemon.py's flock + deterministic ids);
//   · refreshFromServer — heal the Dexie mirrors from the registry (the
//     authority), re-registering mirrored tasks a rebuilt sandbox lost;
//   · syncTaskChats — push user messages queued into task chats + land
//     finished occurrences as idempotent assistant messages.
// Runs on auth resolution + every 60s while the tab is visible.
// ---------------------------------------------------------------------------
function ScheduledTaskSync() {
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const beat = async () => {
      if (stopped || typeof document === "undefined") return;
      if (document.visibilityState === "hidden") return; // nothing to sync while hidden
      const { user, authResolved } = useAuthStore.getState();
      if (!authResolved || !user) return;
      try {
        const { scheduleService } = await import("@/lib/scheduler/schedule-service");
        // Cheap first: a local-mirror scan decides whether any task exists
        // (a single Dexie read) — no sandbox traffic for task-free accounts.
        const tasks = await scheduleService.listTasks(user.id);
        if (tasks.length === 0) return;
        await scheduleService.tick(user.id);
        await scheduleService.refreshFromServer(user.id);
        await scheduleService.syncTaskChats(user.id);
      } catch {
        // best-effort — the next beat retries (E2B down, sandbox paused…)
      }
    };

    const unsubAuth = useAuthStore.subscribe((s, prev) => {
      if (s.authResolved && s.authResolved !== prev.authResolved) void beat();
    });
    void beat();
    timer = setInterval(() => void beat(), 60_000);
    return () => {
      stopped = true;
      unsubAuth();
      if (timer) clearInterval(timer);
    };
  }, []);
  return null;
}
