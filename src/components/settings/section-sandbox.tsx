
"use client";

import * as React from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Loader2,
  RefreshCw,
  Wrench,
  XCircle,
} from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { SectionCard } from "@/components/settings/settings-section";
import { E2BSandboxPanel } from "@/components/settings/e2b-sandbox-panel";
import { useAuth } from "@/hooks";
import {
  type CloudflareDeploymentRecord,
  toPublicDeploymentView,
} from "@/lib/cloudflare/deployment-record";

interface DeploymentStatusView {
  connected: boolean;
  workerName: string | null;
  workerUrl: string | null;
  kvNamespaceId: string | null;
  queueName: string | null;
  deploymentVersion: string | null;
  deploymentStatus: string;
  healthStatus: string;
  lastError: string | null;
  lastDeployedAt: string | null;
}

interface BackgroundJobSummary {
  id: string;
  status: string;
  objective: string;
  currentRound: number;
  checkpointId: string;
  updatedAt: string;
}

function CloudflareInfrastructurePanel() {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [loading, setLoading] = React.useState(true);
  const [testing, setTesting] = React.useState(false);
  const [redeploying, setRedeploying] = React.useState(false);
  const [repairing, setRepairing] = React.useState(false);
  const [deployment, setDeployment] = React.useState<DeploymentStatusView | null>(null);
  const [jobs, setJobs] = React.useState<BackgroundJobSummary[]>([]);
  // Vault record (source of truth — the server keeps no deployment state).
  const recordRef = React.useRef<CloudflareDeploymentRecord | null>(null);

  const refresh = React.useCallback(async () => {
    setLoading(true);
    try {
      let rec: CloudflareDeploymentRecord | null = null;
      if (userId) {
        const { settingsService } = await import("@/lib/services");
        rec = await settingsService.getCloudflareDeployment(userId).catch(() => null);
      }
      recordRef.current = rec;
      setDeployment(rec ? (toPublicDeploymentView(rec) as DeploymentStatusView) : null);

      // Job history: stateless POST carrying the worker context.
      const jobsRes = await fetch("/api/cloudflare/jobs/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: userId || undefined,
          worker: rec ? { workerUrl: rec.workerUrl, workerAuthSecret: rec.workerAuthSecret } : undefined,
        }),
      });
      if (jobsRes.ok) {
        const j = (await jobsRes.json()) as { jobs?: BackgroundJobSummary[] };
        if (Array.isArray(j.jobs)) setJobs(j.jobs);
      }
    } finally {
      setLoading(false);
    }
  }, [userId]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  async function runAction(path: string, setBusy: (v: boolean) => void, okMsg: string) {
    setBusy(true);
    try {
      const rec = recordRef.current;
      const res = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: userId || undefined,
          deployment: rec,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; health?: { status?: string } };
      if (!res.ok || data.ok === false) {
        toast.error(data.error || "Action failed");
      } else {
        toast.success(okMsg);
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <SectionCard
        title="Cloudflare Workers Infrastructure"
        description="Background agent tasks run inside your autonomously provisioned Cloudflare Worker + Queue consumer while workspace snapshots persist to Hugging Face."
        action={
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void refresh()} disabled={loading}>
              <RefreshCw className={loading ? "mr-1 size-3.5 animate-spin" : "mr-1 size-3.5"} />
              Refresh
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void runAction("/api/cloudflare/health", setTesting, "Health check complete")}
              disabled={testing || !deployment?.workerUrl}
            >
              {testing ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <CheckCircle2 className="mr-1 size-3.5" />}
              Test Connection
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void runAction("/api/cloudflare/redeploy", setRedeploying, "Worker redeployed")}
              disabled={redeploying || !deployment?.workerName}
            >
              {redeploying ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <Cloud className="mr-1 size-3.5" />}
              Redeploy
            </Button>
            <Button
              size="sm"
              onClick={() => void runAction("/api/cloudflare/repair", setRepairing, "Infrastructure repaired")}
              disabled={repairing || !deployment?.workerName}
            >
              {repairing ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <Wrench className="mr-1 size-3.5" />}
              Repair
            </Button>
          </div>
        }
      >
        {!deployment?.workerUrl ? (
          <p className="text-muted-foreground text-xs">
            Cloudflare is not configured yet. Connect your Cloudflare API Token &amp; Account ID in Settings → API Keys.
          </p>
        ) : (
          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {deployment.healthStatus === "healthy" ? (
                <CheckCircle2 className="size-4 text-emerald-500" />
              ) : deployment.healthStatus === "degraded" ? (
                <AlertTriangle className="size-4 text-amber-500" />
              ) : (
                <XCircle className="text-destructive size-4" />
              )}
              <span className="font-medium">
                {deployment.deploymentStatus} · {deployment.healthStatus}
              </span>
              <Badge variant="outline" className="text-[10px]">
                v{deployment.deploymentVersion || "1.0.0"}
              </Badge>
            </div>
            <div className="text-muted-foreground grid grid-cols-1 gap-1 sm:grid-cols-2">
              <div>Worker URL: <span className="font-mono text-foreground">{deployment.workerUrl}</span></div>
              <div>Queue: <span className="font-mono text-foreground">{deployment.queueName}</span></div>
              <div>KV Namespace: <span className="font-mono text-foreground">{deployment.kvNamespaceId}</span></div>
              <div>Last Deployed: {deployment.lastDeployedAt ? new Date(deployment.lastDeployedAt).toLocaleString() : "—"}</div>
            </div>
            {deployment.lastError ? <p className="text-destructive">{deployment.lastError}</p> : null}
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Recent Background Jobs"
        description="Persistent Cloudflare Queue executions across conversations."
      >
        {jobs.length === 0 ? (
          <p className="text-muted-foreground text-xs">No background jobs recorded yet.</p>
        ) : (
          <ul className="space-y-2">
            {jobs.slice(0, 12).map((j) => (
              <li key={j.id} className="flex items-center justify-between gap-2 rounded-md border border-foreground/10 px-3 py-2 text-xs">
                <div className="min-w-0">
                  <p className="truncate font-medium">{j.objective || j.id}</p>
                  <p className="text-muted-foreground font-mono text-[11px]">
                    {j.id} · round {j.currentRound} {j.checkpointId ? `· ${j.checkpointId}` : ""}
                  </p>
                </div>
                <Badge variant="outline" className="shrink-0 text-[10px]">
                  {j.status}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}

/**
 * The Sandbox tab (follow-up PRD 2026-12-24): BOTH execution layers, with
 * independent status displays —
 *   · E2B Sandbox — the Linux execution engine (interactive sessions).
 *   · Cloudflare Workers — the background orchestration infrastructure.
 *
 * The Onyx Agent Runtime (OAR) configuration moved to Security & privacy
 * (2026-12-28) — running the agent on your own device is a privacy
 * decision, so its URL/token/architecture controls live at
 * /settings/security now.
 */
export function SectionSandbox() {
  return (
    <div className="space-y-6">
      <E2BSandboxPanel />
      <CloudflareInfrastructurePanel />
    </div>
  );
}
