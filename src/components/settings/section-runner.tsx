"use client";

/**
 * RUNNER SERVICE — Settings → Execution (Multi-Runner PRD §2/§3/§10/§14).
 *
 * Two selectable runner cards:
 *   • Browser Runner (DEFAULT) — everything in the active browser session;
 *     no background execution.
 *   • VPS Runner — the user's own Linux VPS over SSH: automated
 *     provisioning, persistent background execution, 24/7 operation, event
 *     replay on reconnect.
 *
 * Connect workflow (§3): SSH details → Verify & Connect → the backend runs
 * the FULL ladder (auth, host identity, OS, resources, Node runtime,
 * runner install, supervision, health) → every step is displayed. Success
 * is only reported when the runner is actually healthy.
 *
 * After connecting, the card becomes a MANAGEMENT DASHBOARD (§10):
 * connection info (masked), resource monitoring, runner controls and the
 * live jobs list with "open the conversation" actions.
 *
 * SECURITY (§12): SSH credentials are stored vault-encrypted in the
 * browser's Dexie (never in plain localStorage), submitted per API call
 * (BYOK — the server never persists them), and NEVER re-displayed after
 * saving (only the masked host + fingerprint are shown).
 */

import * as React from "react";
import { toast } from "sonner";
import {
  Activity,
  CheckCircle2,
  Cpu,
  Database,
  Loader2,
  Monitor,
  RefreshCw,
  Server,
  ShieldCheck,
  XCircle,
  Zap,
} from "lucide-react";

import { useAuth } from "@/hooks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SectionCard } from "@/components/settings/settings-section";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogBody,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { openConversation } from "@/lib/chat-events";
import { useRunnerStore } from "@/stores/runner-store";
import type {
  RunnerMode,
  VpsConnectResult,
  VpsHealthReport,
  VpsStoredConfig,
  VpsVerifyStep,
} from "@/lib/runner/types";
import { getVpsStoredConfig, setVpsStoredConfig, encodeVpsAuth } from "@/lib/runner/vps-config";

/* ── the runner cards ───────────────────────────────────────────────────── */

function RunnerCard({
  selected,
  title,
  description,
  badge,
  badgeTone,
  features,
  onClick,
  footer,
}: {
  selected: boolean;
  title: string;
  description: string;
  badge: string;
  badgeTone: "default" | "secondary";
  features: string[];
  onClick: () => void;
  footer?: React.ReactNode;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onClick();
      }}
      className={cn(
        "relative flex cursor-pointer flex-col rounded-xl border p-4 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected
          ? "border-primary bg-primary/5 shadow-sm"
          : "border-border hover:border-muted-foreground/40",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">{title}</span>
            {selected && <CheckCircle2 className="size-4 text-primary" />}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        </div>
        <Badge variant={badgeTone === "default" ? "default" : "secondary"} className="shrink-0">
          {badge}
        </Badge>
      </div>
      <ul className="mt-3 space-y-1.5">
        {features.map((f) => (
          <li key={f} className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <span
              className={cn("mt-1 size-1.5 shrink-0 rounded-full", selected ? "bg-primary" : "bg-muted-foreground/50")}
            />
            {f}
          </li>
        ))}
      </ul>
      {footer}
    </div>
  );
}

/* ── verification step list ─────────────────────────────────────────────── */

function StepIcon({ state }: { state: VpsVerifyStep["state"] }) {
  if (state === "passed") return <CheckCircle2 className="size-4 shrink-0 text-emerald-500" />;
  if (state === "failed") return <XCircle className="size-4 shrink-0 text-destructive" />;
  if (state === "running") return <Loader2 className="size-4 shrink-0 animate-spin text-primary" />;
  return <span className="mt-0.5 block size-4 shrink-0 rounded-full border-2 border-muted" />;
}

function VerificationSteps({ steps }: { steps: VpsVerifyStep[] }) {
  return (
    <div className="space-y-1.5">
      {steps.map((s) => (
        <div key={s.id} className="flex items-start gap-2 text-sm">
          <StepIcon state={s.state} />
          <div className="min-w-0">
            <span className={cn(s.state === "failed" && "text-destructive")}>{s.label}</span>
            {s.detail && <p className="text-xs text-muted-foreground">{s.detail}</p>}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ── the connection form ───────────────────────────────────────────────── */

const EMPTY_FORM = {
  name: "",
  host: "",
  port: "22",
  username: "root",
  authMethod: "private_key" as "private_key" | "password",
  privateKey: "",
  password: "",
  passphrase: "",
};

function ConnectDialog({
  open,
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onConnected: (stored: VpsStoredConfig, result: VpsConnectResult) => void;
}) {
  const [form, setForm] = React.useState(EMPTY_FORM);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<VpsConnectResult | null>(null);

  const set = (k: keyof typeof EMPTY_FORM) => (v: string) =>
    setForm((f) => ({ ...f, [k]: v }));

  const submit = async () => {
    if (!form.host.trim() || !form.username.trim()) {
      toast.error("Host and username are required");
      return;
    }
    if (form.authMethod === "private_key" && !form.privateKey.trim()) {
      toast.error("Paste the SSH private key");
      return;
    }
    if (form.authMethod === "password" && !form.password) {
      toast.error("Enter the SSH password");
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch("/api/runner/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            host: form.host.trim(),
            port: parseInt(form.port, 10) || 22,
            username: form.username.trim(),
            authMethod: form.authMethod,
            privateKey: form.privateKey || undefined,
            password: form.password || undefined,
            passphrase: form.passphrase || undefined,
            name: form.name.trim() || undefined,
          },
        }),
      });
      const body = (await res.json()) as VpsConnectResult;
      setResult(body);
      if (body.ok && body.connection) {
        toast.success("VPS Connected Successfully", {
          description: `Runner v${body.connection.runnerVersion ?? ""} — background execution available`,
        });
        onConnected(
          {
            host: form.host.trim(),
            port: parseInt(form.port, 10) || 22,
            username: form.username.trim(),
            authMethod: form.authMethod,
            privateKey: form.privateKey || undefined,
            password: form.password || undefined,
            passphrase: form.passphrase || undefined,
            name: form.name.trim() || undefined,
            hostFingerprint: body.connection.hostFingerprint,
            info: body.connection,
            savedAt: Date.now(),
          },
          body,
        );
        onOpenChange(false);
      } else {
        toast.error(body.error ?? "Connection failed", {
          description: "Fix the reported issue and try again — your details stay filled in.",
        });
      }
    } catch (err) {
      toast.error("Could not reach the backend", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88dvh] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Connect your VPS</DialogTitle>
          <DialogDescription>
            Onyx connects over SSH, verifies the server, installs the runner automatically and
            keeps it running with systemd — no manual setup.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="vps-name">Connection name (optional)</Label>
              <Input
                id="vps-name"
                value={form.name}
                onChange={(e) => set("name")(e.target.value)}
                placeholder="My worker VPS"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="vps-host">VPS host / IP address</Label>
              <Input
                id="vps-host"
                value={form.host}
                onChange={(e) => set("host")(e.target.value)}
                placeholder="203.0.113.10"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="vps-port">SSH port</Label>
              <Input
                id="vps-port"
                value={form.port}
                onChange={(e) => set("port")(e.target.value)}
                inputMode="numeric"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="vps-user">SSH username</Label>
              <Input
                id="vps-user"
                value={form.username}
                onChange={(e) => set("username")(e.target.value)}
                placeholder="root"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Authentication method</Label>
              <Select
                value={form.authMethod}
                onValueChange={(v) => setForm((f) => ({ ...f, authMethod: v as "private_key" | "password" }))}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="private_key">SSH private key</SelectItem>
                  <SelectItem value="password">SSH password</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {form.authMethod === "private_key" ? (
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="vps-key">SSH private key</Label>
                <textarea
                  id="vps-key"
                  value={form.privateKey}
                  onChange={(e) => set("privateKey")(e.target.value)}
                  rows={5}
                  spellCheck={false}
                  placeholder={"-----BEGIN OPENSSH PRIVATE KEY-----\n…"}
                  className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs shadow-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
            ) : (
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="vps-pass">SSH password</Label>
                <Input
                  id="vps-pass"
                  type="password"
                  value={form.password}
                  onChange={(e) => set("password")(e.target.value)}
                  autoComplete="new-password"
                />
              </div>
            )}
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="vps-passphrase">Key passphrase (optional)</Label>
              <Input
                id="vps-passphrase"
                type="password"
                value={form.passphrase}
                onChange={(e) => set("passphrase")(e.target.value)}
                autoComplete="new-password"
              />
            </div>
          </div>

          <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground">
            <span className="mb-1 flex items-center gap-1.5 font-medium text-foreground">
              <ShieldCheck className="size-3.5" /> How your SSH credentials are handled
            </span>
            Credentials are encrypted at rest in this browser (vault) and submitted only to your
            own Onyx backend over the SSH connection. They are never shown again after saving,
            never included in AI prompts or tool outputs, and never sent to any third party.
            Disconnecting or removing the VPS revokes them immediately.
          </div>

          {result && !result.ok && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
              <p className="text-sm font-medium text-destructive">
                {result.error ?? "Connection failed"}
              </p>
              {result.steps.length > 0 && (
                <div className="mt-2">
                  <VerificationSteps steps={result.steps} />
                </div>
              )}
            </div>
          )}
          {result && result.ok && result.steps.length > 0 && (
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3">
              <p className="mb-2 text-sm font-medium text-emerald-600 dark:text-emerald-400">
                VPS Connected Successfully
              </p>
              <VerificationSteps steps={result.steps} />
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy}>
            {busy ? (
              <>
                <Loader2 className="size-4 animate-spin" /> Verifying…
              </>
            ) : (
              "Verify & Connect"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── the management dashboard ───────────────────────────────────────────── */

function fmtUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${sec % 60}s`;
}

function fmtDuration(startedAt: number, finishedAt?: number | null): string {
  const ms = (finishedAt ?? Date.now()) - startedAt;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function Dashboard({
  stored,
  onRemove,
}: {
  stored: VpsStoredConfig;
  onRemove: () => void;
}) {
  const [report, setReport] = React.useState<VpsHealthReport | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState<string | null>(null);

  const authHeader = React.useMemo(() => encodeVpsAuth(stored), [stored]);

  const refresh = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/runner/health", {
        headers: { "x-vps-auth": authHeader },
        cache: "no-store",
      });
      const body = (await res.json()) as VpsHealthReport & { ok: boolean; error?: string };
      if (body.ok) {
        setReport(body);
      } else {
        toast.error(body.error ?? "The VPS health check failed");
        setReport((prev) => prev); // keep the last good report
      }
    } catch {
      toast.error("Could not reach the VPS runner");
    } finally {
      setLoading(false);
    }
  }, [authHeader]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const control = async (action: string, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(action);
    try {
      const res = await fetch("/api/runner/control", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-vps-auth": authHeader },
        body: JSON.stringify({ action }),
      });
      const body = (await res.json()) as { ok: boolean; detail?: string; error?: string };
      if (body.ok) toast.success(body.detail ?? "Done");
      else toast.error(body.error ?? "The runner control failed");
      await refresh();
    } catch {
      toast.error("The runner control could not be sent");
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (remove: boolean) => {
    const msg = remove
      ? "Remove the VPS configuration? The stored SSH credentials will be deleted from this browser. Jobs and workspace data stay on the VPS."
      : "Disconnect the VPS? The runner will be stopped. Job records and workspace data are preserved.";
    if (!window.confirm(msg)) return;
    setBusy(remove ? "remove" : "disconnect");
    try {
      await fetch("/api/runner/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-vps-auth": authHeader },
        body: JSON.stringify({ action: remove ? "remove" : "disconnect" }),
      });
      toast.success(remove ? "VPS configuration removed" : "VPS disconnected");
      onRemove();
    } catch {
      toast.error("The disconnect request failed");
    } finally {
      setBusy(null);
    }
  };

  const conn = report?.connection ?? stored.info ?? null;
  const jobs = report?.jobs ?? [];
  const jobStats = report?.runner.jobs ?? { running: 0, queued: 0, completed: 0, failed: 0 };
  const liveJobs = jobs
    .filter((j) => !["completed", "failed", "cancelled"].includes(String(j.status)))
    .sort((a, b) => (b as { startedAt: number }).startedAt - (a as { startedAt: number }).startedAt);
  const recentDone = jobs
    .filter((j) => ["completed", "failed", "cancelled"].includes(String(j.status)))
    .slice(0, 6);

  return (
    <div className="space-y-4">
      {/* Connection information */}
      <SectionCard
        title="Connection"
        description={
          conn?.name
            ? `Runner v${report?.runner.version ?? conn.runnerVersion ?? "?"} · up ${fmtUptime(report?.runner.uptimeSeconds ?? 0)}`
            : "Connected"
        }
        action={
          <Button variant="ghost" size="sm" onClick={refresh} disabled={loading}>
            {loading ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
          </Button>
        }
      >
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
          {[
            ["Host", conn?.hostMasked ?? "—"],
            ["SSH port", String(conn?.port ?? stored.port ?? 22)],
            ["Username", conn?.username ?? stored.username],
            [
              "Runner status",
              report?.runner.status === "connected" ? "Connected" : (conn?.runnerStatus ?? "—"),
            ],
            ["Operating system", conn?.os || "—"],
            ["CPU architecture", conn?.arch || "—"],
            [
              "Last health check",
              report ? new Date(Date.now()).toLocaleTimeString() : "—",
            ],
            ["Supervision", report?.runner.supervised ? "systemd (auto-restart)" : "supervisor fallback"],
          ].map(([k, v]) => (
            <div key={k as string}>
              <p className="text-xs text-muted-foreground">{k}</p>
              <p className="truncate text-sm">{v}</p>
            </div>
          ))}
        </div>
        {conn?.hostFingerprint && (
          <p className="mt-3 break-all font-mono text-[11px] text-muted-foreground">
            Host key: {conn.hostFingerprint}
          </p>
        )}
      </SectionCard>

      {/* Resource monitoring */}
      <SectionCard title="Resources" description="Live from the runner daemon">
        {report?.resources ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border p-3">
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Cpu className="size-3" /> CPU
              </p>
              <p className="text-lg font-semibold">{Math.round(report.resources.cpuPercent)}%</p>
              <p className="text-[11px] text-muted-foreground">{report.resources.cores} cores</p>
            </div>
            <div className="rounded-lg border p-3">
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Activity className="size-3" /> RAM
              </p>
              <p className="text-lg font-semibold">
                {Math.round((report.resources.memUsedMb / Math.max(1, report.resources.memTotalMb)) * 100)}%
              </p>
              <p className="text-[11px] text-muted-foreground">
                {report.resources.memUsedMb} / {report.resources.memTotalMb} MB
              </p>
            </div>
            <div className="rounded-lg border p-3">
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Database className="size-3" /> Disk
              </p>
              <p className="text-lg font-semibold">
                {report.resources.diskTotalGb > 0
                  ? `${Math.round((report.resources.diskUsedGb / report.resources.diskTotalGb) * 100)}%`
                  : "—"}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {report.resources.diskUsedGb} / {report.resources.diskTotalGb} GB
              </p>
            </div>
            <div className="rounded-lg border p-3">
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Zap className="size-3" /> Load (1m)
              </p>
              <p className="text-lg font-semibold">{report.resources.loadAvg1}</p>
              <p className="text-[11px] text-muted-foreground">
                uptime {fmtUptime(report.resources.uptimeSeconds)}
              </p>
            </div>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Sampling resources…
          </p>
        )}
      </SectionCard>

      {/* Runner controls */}
      <SectionCard title="Runner controls" description="Jobs and workspace data are preserved on stop">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => control("restart")} disabled={!!busy}>
            {busy === "restart" ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            Restart Runner
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              control("stop", "Stop the runner? Running jobs will be interrupted and recovered on the next start.")
            }
            disabled={!!busy}
          >
            Stop Runner
          </Button>
          <Button size="sm" variant="outline" onClick={() => control("start")} disabled={!!busy}>
            Start Runner
          </Button>
          <Button size="sm" variant="outline" onClick={() => control("verify")} disabled={!!busy}>
            Verify Connection
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => disconnect(false)}
            disabled={!!busy}
          >
            Disconnect VPS
          </Button>
          <Button
            size="sm"
            variant="destructive"
            onClick={() => disconnect(true)}
            disabled={!!busy}
          >
            Remove VPS Configuration
          </Button>
        </div>
      </SectionCard>

      {/* Active jobs */}
      <SectionCard
        title="Jobs"
        description={`${jobStats.running} running · ${jobStats.queued} queued · ${jobStats.completed} completed · ${jobStats.failed} failed`}
      >
        {liveJobs.length === 0 && recentDone.length === 0 ? (
          <p className="text-sm text-muted-foreground">No jobs yet.</p>
        ) : (
          <div className="space-y-2">
            {[...liveJobs, ...recentDone].map((raw) => {
              const j = raw as {
                id: string;
                conversationId: string;
                status: string;
                currentTask?: string;
                startedAt: number;
                finishedAt?: number | null;
                rounds?: number;
                toolCount?: number;
                error?: string | null;
              };
              const running = !["completed", "failed", "cancelled"].includes(j.status);
              return (
                <div
                  key={j.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={
                          running ? "default" : j.status === "completed" ? "secondary" : "destructive"
                        }
                        className="text-[10px] uppercase"
                      >
                        {j.status}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {fmtDuration(j.startedAt, j.finishedAt)}
                        {j.rounds ? ` · ${j.rounds} rounds` : ""}
                        {j.toolCount ? ` · ${j.toolCount} tools` : ""}
                      </span>
                    </div>
                    {j.currentTask && (
                      <p className="mt-1 truncate text-sm">{j.currentTask}</p>
                    )}
                    {j.error && <p className="mt-1 truncate text-xs text-destructive">{j.error}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    {running && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          fetch(`/api/runner/jobs/${encodeURIComponent(j.id)}/cancel`, {
                            method: "POST",
                            headers: { "x-vps-auth": authHeader },
                          }).then(() => refresh())
                        }
                      >
                        Cancel
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => openConversation(j.conversationId)}
                    >
                      Open conversation
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

/* ── the section ────────────────────────────────────────────────────────── */

export function SectionRunner() {
  const { user } = useAuth();
  const userId = user?.id;
  const mode = useRunnerStore((s) => s.mode);
  const vps = useRunnerStore((s) => s.vps);
  const setMode = useRunnerStore((s) => s.setMode);
  const setVpsConnection = useRunnerStore((s) => s.setVpsConnection);

  const [connectOpen, setConnectOpen] = React.useState(false);
  const [stored, setStored] = React.useState<VpsStoredConfig | null>(null);
  const [loaded, setLoaded] = React.useState(false);

  // Hydrate the stored config on mount (for the dashboard).
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!userId) return;
      try {
        const cfg = await getVpsStoredConfig(userId);
        if (!cancelled) setStored(cfg);
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const selectMode = (m: RunnerMode) => {
    if (m === mode) return;
    setMode(m);
    if (m === "vps" && !stored) {
      setConnectOpen(true);
      return;
    }
    if (m === "browser" && stored) {
      toast.info("Browser Runner selected for new jobs", {
        description: "Existing VPS jobs continue independently — monitor them from the VPS card.",
      });
    }
    if (m === "vps" && stored) {
      toast.success("VPS Runner selected", {
        description: "New jobs run on your VPS and keep running when you close the browser.",
      });
    }
  };

  const onConnected = async (cfg: VpsStoredConfig, result: VpsConnectResult) => {
    if (!userId) return;
    try {
      await setVpsStoredConfig(userId, cfg);
      setStored(cfg);
      setVpsConnection(result.connection ?? null);
    } catch {
      toast.error("Could not save the VPS configuration", {
        description: "The connection works, but you may need to re-enter it after a refresh.",
      });
    }
  };

  const onRemove = () => {
    if (userId) void setVpsStoredConfig(userId, null);
    setStored(null);
    setVpsConnection(null);
    setMode("browser");
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">Runner Service</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose where your AI agent executes its tasks. The selected runner applies to{" "}
          <strong>new jobs</strong> — existing jobs are never interrupted when you switch.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <RunnerCard
          selected={mode === "browser"}
          onClick={() => selectMode("browser")}
          title="Browser Runner"
          description="Run your AI agent directly inside your browser session."
          badge="DEFAULT"
          badgeTone="default"
          features={[
            "No external runner infrastructure required",
            "No VPS connection required",
            "Executes while the application tab is active",
            "Real-time AI streaming — tool calls, arguments, results and events",
            "Existing E2B sandbox integration for code execution",
            "Existing Files and workspace functionality",
          ]}
          footer={
            mode === "browser" ? (
              <p className="mt-3 rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
                Your agent runs in the active browser session. Background execution is
                unavailable.
              </p>
            ) : null
          }
        />
        <RunnerCard
          selected={mode === "vps"}
          onClick={() => selectMode("vps")}
          title="VPS Runner"
          description="Connect your own VPS to run Onyx Agent remotely with persistent background execution."
          badge="BACKGROUND EXECUTION"
          badgeTone="secondary"
          features={[
            "Remote agent execution — jobs survive tab closure and refresh",
            "24/7 operation while the VPS and runner service stay available",
            "Persistent workspace and execution sessions",
            "Remote terminal, package installs, development servers",
            "Automatic recovery after temporary disconnections",
            "Real-time streaming when the frontend reconnects",
          ]}
          footer={
            <div className="mt-3">
              {stored ? (
                <div className="flex items-center justify-between gap-2 rounded-md bg-muted/50 p-2">
                  <p className="text-xs text-muted-foreground">
                    {mode === "vps"
                      ? "Your agent runs on your VPS. Tasks can continue when you close the browser."
                      : "Connected — switch to the VPS Runner to use it for new jobs."}
                  </p>
                  <Badge variant="secondary" className="shrink-0 text-[10px]">
                    {stored.name ?? stored.username}@{stored.host}
                  </Badge>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  className="w-full"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConnectOpen(true);
                  }}
                >
                  <Server className="size-4" /> Connect VPS
                </Button>
              )}
            </div>
          }
        />
      </div>

      {mode === "vps" && !stored && loaded && (
        <p className="rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
          The VPS Runner is selected but no VPS is connected — jobs currently fall back to this
          browser session. Connect a VPS to enable background execution.
        </p>
      )}

      {/* The management dashboard (replaces the Connect button once connected) */}
      {stored && mode === "vps" && <Dashboard stored={stored} onRemove={onRemove} />}
      {stored && mode === "browser" && (
        <p className="text-sm text-muted-foreground">
          The VPS stays connected while Browser Runner is selected — open it again anytime from
          this section. Existing VPS jobs continue independently.
        </p>
      )}

      <ConnectDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        onConnected={onConnected}
      />

      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <Monitor className="mt-0.5 size-3.5 shrink-0" />
        Both runners share the same agent capabilities — providers, models, system prompt,
        ONYX.md, tools and workspaces. The runner decides where execution happens, not what
        the agent can do.
      </p>
    </div>
  );
}
