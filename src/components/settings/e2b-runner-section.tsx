"use client";

/**
 * E2B CLOUD RUNNER — the runner-provider status card ("E2B as a Persistent
 * Cloud Runner" PRD §16). Rendered next to the runner selector, it shows
 * the LIVE state of the E2B-hosted agent runtime:
 *
 *   · Connection — an E2B key is resolvable (vault copy or the server's
 *     E2B_API_KEY) and the account's sandboxes are reachable.
 *   · Sandbox — the runner's shared sandbox id + its actual lifecycle
 *     state (running | paused), from the real E2B account listing — never
 *     a cached guess.
 *   · Executions — the sandbox's own execution records (state, last
 *     heartbeat, runner liveness): active jobs, the newest execution's
 *     current state and the last successful execution.
 *
 * Buttons: Test Connection (account probe), Reconnect (re-probe + resync),
 * Use as Active Runner (select the e2b lane for NEW turns) and Disconnect
 * (return to the existing architecture). DISCONNECTING NEVER DELETES THE
 * SANDBOX OR TERMINATES RUNNING JOBS — destructive deletion is a separate
 * explicit operation in the E2B sandbox panel.
 */
import * as React from "react";
import { toast } from "sonner";
import {
  Activity,
  Box,
  Cloud,
  Loader2,
  PlugZap,
  RefreshCw,
  Server,
  Unplug,
} from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { SectionCard } from "@/components/settings/settings-section";
import { useAuth } from "@/hooks";
import { useAuthStore } from "@/stores/auth-store";
import { settingsService } from "@/lib/services";
import type { LifecycleSandbox } from "@/lib/e2b/lifecycle-client";

/** The unified controller's execution meta (the subset the card reads). */
interface ExecMetaView {
  exec_id: string;
  state?: string;
  stage?: string | null;
  heartbeat_at?: number;
  updated_at?: number;
  runner_alive?: boolean;
  conversation_id?: string;
}

const LIVE_STATES = new Set([
  "queued",
  "initializing",
  "starting",
  "running",
  "thinking",
  "executing_tools",
  "waiting_for_tool",
  "waiting_tool",
  "checkpointing",
  "reconnecting",
  "recovering",
  "cancel_requested",
]);

function fmtHeartbeat(at: number | undefined): string {
  if (!at) return "—";
  const age = Date.now() - at;
  if (age < 0) return "just now";
  if (age < 60_000) return `${Math.max(1, Math.floor(age / 1000))}s ago`;
  if (age < 3_600_000) return `${Math.floor(age / 60_000)}m ago`;
  return `${Math.floor(age / 3_600_000)}h ago`;
}

export function E2bRunnerSection() {
  const { user } = useAuth();
  // AUTH-RESOLVED GATING (the app's own convention — see use-data.ts): the
  // auth store SYNCHRONOUSLY starts with the transient "local-user" id;
  // reading settings against it queries an EMPTY settings row and the
  // card would briefly (or, on any store flip, lastingly) show "No E2B
  // key / Not selected" for a fully-configured user. Gate on
  // authResolved: the probe runs exactly once, against the FINAL id.
  const authResolved = useAuthStore((s) => s.authResolved);
  const userId = authResolved && user ? user.id : null;
  const [mode, setMode] = React.useState<"existing" | "oar" | "e2b">("existing");
  const [checking, setChecking] = React.useState(false);
  const [keyPresent, setKeyPresent] = React.useState<boolean | null>(null);
  const [sandboxes, setSandboxes] = React.useState<LifecycleSandbox[] | null>(null);
  const [executions, setExecutions] = React.useState<ExecMetaView[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    if (!userId) return;
    setChecking(true);
    setError(null);
    try {
      const [m, key] = await Promise.all([
        settingsService.getExecutionMode(userId),
        import("@/lib/e2b/env-key").then(({ getEffectiveE2BKey }) => getEffectiveE2BKey(userId)),
      ]);
      setMode(m);
      setKeyPresent(Boolean(key));
      if (!key) {
        setSandboxes(null);
        setExecutions(null);
        return;
      }
      // Probe the account (non-creating): the real lifecycle listing —
      // connection status + sandbox availability in one round trip.
      const { fetchLifecycleStatus } = await import("@/lib/e2b/lifecycle-client");
      const boxes = await fetchLifecycleStatus(key);
      setSandboxes(boxes);
      // The runner's executions live in the SHARED sandbox. exec_list is
      // NON-CREATING (an empty answer never provisions anything).
      const { getE2BClient } = await import("@/lib/e2b/client");
      const client = getE2BClient(key, null, "shared");
      const listing = await client.execList(undefined, 20);
      setExecutions(((listing.executions ?? []) as unknown as ExecMetaView[]) ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, [userId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  // CROSS-CARD SYNC: re-probe when the runner selection changes anywhere on
  // the page (the selector lives in the OAR card above) — the card's status
  // line must never go stale after a selection flip.
  React.useEffect(() => {
    const onChange = () => void load();
    window.addEventListener("onyx:execution-mode-changed", onChange);
    return () => window.removeEventListener("onyx:execution-mode-changed", onChange);
  }, [load]);

  // KEY-CHANGE SYNC: the key can be saved on a different settings page — a
  // pageshow/visibility return re-probes (cheap, user-visible context only).
  React.useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
    };
  }, [load]);

  const runnerSandbox = React.useMemo(() => {
    if (!sandboxes || sandboxes.length === 0) return null;
    // The shared chat sandbox — the runner's home. Prefer a running one;
    // fall back to the newest listing entry (paused/expired but known).
    const running = sandboxes.find((s) => s.state === "running");
    return running ?? sandboxes[0]!;
  }, [sandboxes]);

  const activeJobs = React.useMemo(
    () => (executions ?? []).filter((e) => LIVE_STATES.has(String(e.state ?? ""))),
    [executions],
  );
  const newest = executions?.[0] ?? null;
  const lastCompleted = React.useMemo(
    () => (executions ?? []).find((e) => e.state === "completed") ?? null,
    [executions],
  );

  const activate = async () => {
    if (!userId) return;
    setBusy(true);
    try {
      const { getEffectiveE2BKey } = await import("@/lib/e2b/env-key");
      const key = await getEffectiveE2BKey(userId);
      if (!key) {
        toast.error(
          "E2B Cloud Runner needs an E2B API key — add one in Settings → API Keys → E2B Sandbox first.",
        );
        return;
      }
      await settingsService.setExecutionMode(userId, "e2b");
      setMode("e2b");
      toast.success("New turns will run inside your E2B sandbox (E2B Cloud Runner).");
      await load();
    } catch {
      toast.error("Could not select the E2B Cloud Runner.");
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!userId) return;
    setBusy(true);
    try {
      await settingsService.setExecutionMode(userId, "existing");
      setMode("existing");
      // PRD §16: disconnecting the runner NEVER deletes the sandbox or
      // terminates running jobs — those keep executing in E2B, and the
      // app reconnects to them on the next open. Deletion stays a
      // separate explicit operation (the E2B sandbox panel).
      toast.success("E2B Cloud Runner disconnected for new turns.", {
        description:
          "Your sandbox and any running jobs keep working — they are not deleted or stopped.",
      });
      await load();
    } catch {
      toast.error("Could not disconnect the E2B Cloud Runner.");
    } finally {
      setBusy(false);
    }
  };

  const connected = keyPresent === true && sandboxes !== null && !error;
  const statusBadge = error ? (
    <Badge variant="destructive">Error</Badge>
  ) : keyPresent === null ? (
    <Badge variant="secondary">Checking…</Badge>
  ) : !keyPresent ? (
    <Badge variant="secondary">No E2B key</Badge>
  ) : connected ? (
    <Badge variant="default">Connected</Badge>
  ) : (
    <Badge variant="secondary">Key set — account unreachable</Badge>
  );

  return (
    <SectionCard
      title="E2B Cloud Runner"
      description="The full OnyxAgent runtime executes inside your E2B sandbox — background AI execution that survives the app closing, with close-and-resume, a persistent workspace and reconnect-to-running-jobs. Select it in the Execution Architecture selector above."
    >
      <div className="space-y-4 p-6 pt-0">
        {/* Status line */}
        <div className="text-muted-foreground flex items-center gap-2 text-sm">
          <span className="flex items-center gap-1.5">
            {checking ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : connected ? (
              <PlugZap className="text-emerald-500 h-4 w-4" />
            ) : (
              <Cloud className="h-4 w-4" />
            )}
            Status:
          </span>
          {statusBadge}
          <Badge variant={mode === "e2b" ? "default" : "outline"}>
            {mode === "e2b" ? "Active runner" : "Not selected"}
          </Badge>
          {error && <span className="text-destructive text-xs">{error}</span>}
        </div>

        {/* Sandbox + execution monitoring */}
        <div className="border-border/60 bg-muted/30 rounded-lg border p-3">
          <p className="mb-2 flex items-center gap-1.5 text-sm font-medium">
            <Server className="h-4 w-4" /> Runner sandbox
          </p>
          {checking && sandboxes === null ? (
            <p className="text-muted-foreground text-sm">Probing your E2B account…</p>
          ) : !keyPresent ? (
            <p className="text-muted-foreground text-sm">
              Add an E2B API key in Settings → API Keys → E2B Sandbox to use the E2B Cloud
              Runner.
            </p>
          ) : (
            <dl className="text-muted-foreground grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
              <div className="col-span-2 flex justify-between gap-2 sm:col-span-3">
                <dt>Sandbox</dt>
                <dd className="text-foreground truncate font-mono text-xs" title={runnerSandbox?.sandboxId ?? ""}>
                  {runnerSandbox ? runnerSandbox.sandboxId : "none yet (created on the first run)"}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Availability</dt>
                <dd className="text-foreground">
                  {runnerSandbox
                    ? runnerSandbox.state === "running"
                      ? "Running"
                      : runnerSandbox.state === "paused"
                        ? "Paused (auto-resumes on connect)"
                        : String(runnerSandbox.state)
                    : "No sandbox"}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Active jobs</dt>
                <dd className="text-foreground font-mono">{activeJobs.length}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Last success</dt>
                <dd className="text-foreground">
                  {lastCompleted ? fmtHeartbeat(lastCompleted.updated_at) : "—"}
                </dd>
              </div>
              <div className="col-span-2 flex justify-between gap-2 sm:col-span-1">
                <dt>Heartbeat</dt>
                <dd className="text-foreground">{fmtHeartbeat(newest?.heartbeat_at)}</dd>
              </div>
            </dl>
          )}
        </div>

        {/* Current execution */}
        {newest && (
          <div className="border-border/60 bg-muted/30 rounded-lg border p-3">
            <p className="mb-2 flex items-center gap-1.5 text-sm font-medium">
              <Activity className="h-4 w-4" /> Latest execution
            </p>
            <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <span className="text-foreground font-mono text-xs">{newest.exec_id}</span>
              <span className="flex items-center gap-1.5">
                <Badge variant={LIVE_STATES.has(String(newest.state ?? "")) ? "default" : "secondary"}>
                  {String(newest.state ?? "unknown")}
                </Badge>
              </span>
              <span className="flex items-center gap-1">
                <Activity className="h-3.5 w-3.5" />
                {newest.runner_alive ? "runner alive" : "runner not running"}
              </span>
              {newest.stage && <span className="text-xs">{String(newest.stage)}</span>}
            </div>
          </div>
        )}

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => void load()} disabled={checking || !keyPresent}>
            {checking ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="mr-1.5 h-4 w-4" />
            )}
            Test Connection
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void load()}
            disabled={checking || !keyPresent}
            title="Re-probe the account and resynchronize the runner's sandbox + execution state"
          >
            <Box className="mr-1.5 h-4 w-4" />
            Reconnect
          </Button>
          {mode === "e2b" ? (
            <Button size="sm" variant="outline" onClick={() => void disconnect()} disabled={busy}>
              <Unplug className="mr-1.5 h-4 w-4" />
              Disconnect
            </Button>
          ) : (
            <Button size="sm" onClick={() => void activate()} disabled={busy || !keyPresent}>
              {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
              Use as Active Runner
            </Button>
          )}
        </div>

        <p className="text-muted-foreground text-xs">
          The sandbox window follows your E2B plan&apos;s limits (up to 24h; auto-resume on the next
          connect). Disconnecting the runner never deletes the sandbox or stops running jobs —
          deleting a sandbox is a separate explicit action in Sandbox &amp; Workers. Workspace files
          (Onyx.md, skills, uploads) persist through Hugging Face snapshots and are restored into a
          replacement sandbox when one expires.
        </p>
      </div>
    </SectionCard>
  );
}
