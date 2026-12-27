"use client";

/**
 * ONYX AGENT RUNTIME (OAR) — the optional execution-architecture section
 * (OAR PRD §16 + the local streaming proxy model).
 *
 * The user runs OAR on their own device (phone/PC), enters its URL and the
 * auth token the server prints at startup, and selects which architecture
 * new turns use. "Existing" is the default and never contacts OAR.
 */
import * as React from "react";
import { toast } from "sonner";
import {
  Loader2,
  PlugZap,
  Server,
  Smartphone,
} from "lucide-react";
import { Badge, Button, Input } from "@/components/ui";
import { SectionCard } from "@/components/settings/settings-section";
import { useAuth } from "@/hooks";
import { settingsService } from "@/lib/services";
import { oarHealth, oarStats } from "@/lib/oar/oar-client";
import type { OarStatsResponse } from "@/lib/oar/oar-types";

interface OarTestState {
  status: "idle" | "testing" | "connected" | "error";
  message: string | null;
}

export function OarRuntimeSection() {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [mode, setMode] = React.useState<"existing" | "oar">("existing");
  const [serverUrl, setServerUrl] = React.useState("");
  const [token, setToken] = React.useState("");
  const [tokenPresent, setTokenPresent] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [test, setTest] = React.useState<OarTestState>({ status: "idle", message: null });
  const [stats, setStats] = React.useState<OarStatsResponse | null>(null);

  const load = React.useCallback(async () => {
    if (!userId) return;
    try {
      const [m, conn, hasToken] = await Promise.all([
        settingsService.getExecutionMode(userId),
        settingsService.getOarConnection(userId),
        settingsService.hasOarToken(userId),
      ]);
      setMode(m);
      setServerUrl(conn.serverUrl);
      setTokenPresent(hasToken);
      setToken(conn.token ?? "");
    } catch {
      // best-effort — defaults render
    }
  }, [userId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const persist = React.useCallback(
    async (nextMode: "existing" | "oar", url: string, tok: string) => {
      if (!userId) return;
      setSaving(true);
      try {
        await settingsService.setExecutionMode(userId, nextMode);
        await settingsService.setOarConnection(userId, {
          serverUrl: url,
          token: tok,
        });
        setTokenPresent(Boolean(tok.trim()));
        toast.success(
          nextMode === "oar"
            ? "New turns will run on your OAR server."
            : "New turns will use the existing architecture.",
        );
      } catch {
        toast.error("Could not save the runtime settings.");
      } finally {
        setSaving(false);
      }
    },
    [userId],
  );

  const chooseMode = async (next: "existing" | "oar") => {
    setMode(next);
    if (next === "oar") {
      const url = serverUrl.trim();
      const tok = token.trim();
      if (!url || !tok) {
        toast.error("Enter the OAR server URL and auth token first.");
        setMode("existing");
        return;
      }
      await persist(next, url, tok);
    } else {
      await persist(next, serverUrl, token);
    }
  };

  const runTest = async () => {
    const url = serverUrl.trim();
    const tok = token.trim();
    if (!url) {
      setTest({ status: "error", message: "Enter the OAR server URL first." });
      return;
    }
    setTest({ status: "testing", message: null });
    const settings = { serverUrl: url, token: tok };
    const health = await oarHealth(settings);
    if (!health.ok) {
      const f = health.failure;
      setTest({
        status: "error",
        message:
          f.kind === "mixed-content"
            ? "Blocked: this page is HTTPS but the OAR URL is plain http. Use localhost on the same device, or enable TLS on the server (oar/README)."
            : f.kind === "unreachable"
              ? `Unreachable: ${f.detail} — is the server running on your device?`
              : f.kind === "unauthorized"
                ? "Reached the server, but the token was rejected."
                : `Server error ${f.status}: ${f.message}`,
      });
      setStats(null);
      return;
    }
    const version = health.value.version;
    const platform = health.value.runtime?.label ?? "?";
    // The token check: stats requires auth.
    const statsRes = tok ? await oarStats(settings) : null;
    if (statsRes && !statsRes.ok) {
      setTest({
        status: "error",
        message:
          statsRes.failure.kind === "unauthorized"
            ? "Connected, but the auth token was rejected — re-copy it from the server's startup output."
            : "Connected, but the monitoring endpoint failed.",
      });
      return;
    }
    if (statsRes?.ok) setStats(statsRes.value);
    setTest({
      status: "connected",
      message: `Connected — OAR v${version} on ${platform}.`,
    });
  };

  return (
    <SectionCard
      title="Onyx Agent Runtime (OAR)"
      description="Optional second execution architecture: your own device runs the agent while this page becomes a live viewer. The existing architecture stays the default."
    >
      <div className="space-y-4 p-6 pt-0">
        {/* Status line */}
        <div className="text-muted-foreground flex items-center gap-2 text-sm">
          <span className="flex items-center gap-1.5">
            {test.status === "testing" ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : test.status === "connected" ? (
              <PlugZap className="text-emerald-500 h-4 w-4" />
            ) : (
              <Server className="h-4 w-4" />
            )}
            Status:
          </span>
          <Badge variant={test.status === "connected" ? "default" : "secondary"}>
            {test.status === "connected" ? "Connected" : "Not Connected"}
          </Badge>
          {test.message && (
            <span className={test.status === "error" ? "text-destructive" : ""}>
              {test.message}
            </span>
          )}
        </div>

        {/* Execution architecture selector */}
        <div className="space-y-2">
          <p className="text-sm font-medium">Execution Architecture</p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant={mode === "existing" ? "default" : "outline"}
              disabled={saving}
              onClick={() => void chooseMode("existing")}
            >
              Existing
            </Button>
            <Button
              size="sm"
              variant={mode === "oar" ? "default" : "outline"}
              disabled={saving}
              onClick={() => void chooseMode("oar")}
            >
              OAR
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">
            Applies to new turns only — running jobs stay on the architecture
            they started with.
          </p>
        </div>

        {/* Connection inputs */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="oar-server-url">
              OAR Server URL
            </label>
            <Input
              id="oar-server-url"
              placeholder="http://192.168.1.5:8787"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="oar-token">
              Auth Token {tokenPresent && <span className="text-emerald-500">✓ saved</span>}
            </label>
            <Input
              id="oar-token"
              type="password"
              placeholder="Paste the token from the server output"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => void runTest()}>
            <PlugZap className="mr-1.5 h-4 w-4" />
            Test Connection
          </Button>
          <Button
            size="sm"
            disabled={saving}
            onClick={() => void persist(mode, serverUrl, token)}
          >
            {saving ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
            Save
          </Button>
        </div>

        {/* Runtime monitoring */}
        <div className="border-border/60 bg-muted/30 rounded-lg border p-3">
          <p className="mb-2 flex items-center gap-1.5 text-sm font-medium">
            <Smartphone className="h-4 w-4" /> Runtime
          </p>
          {stats ? (
            <dl className="text-muted-foreground grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
              <div className="flex justify-between gap-2">
                <dt>Version</dt>
                <dd className="text-foreground font-mono">{stats.version}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Platform</dt>
                <dd className="text-foreground">{stats.runtime?.label ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Active jobs</dt>
                <dd className="text-foreground font-mono">{stats.jobsActive}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Queued</dt>
                <dd className="text-foreground font-mono">{stats.jobsQueued}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Completed</dt>
                <dd className="text-foreground font-mono">{stats.jobsCompleted}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Failed</dt>
                <dd className="text-foreground font-mono">{stats.jobsFailed}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>SSE viewers</dt>
                <dd className="text-foreground font-mono">{stats.sseConnections}</dd>
              </div>
            </dl>
          ) : (
            <p className="text-muted-foreground text-sm">
              Connect to see version, platform and job stats.
            </p>
          )}
        </div>

        <p className="text-muted-foreground text-xs">
          Run OAR on any device: copy the <code>oar/</code> folder, run{" "}
          <code>bash server</code> (Node ≥ 22.5; on Android install Termux +{" "}
          <code>pkg install nodejs</code>) and paste the printed URL + token here.
          An HTTPS-hosted Onyx cannot call a plain-http LAN address — use
          localhost on the same device or enable TLS on the server.
        </p>
      </div>
    </SectionCard>
  );
}
