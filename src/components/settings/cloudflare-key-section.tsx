
"use client";

import * as React from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plug,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import { Badge, Button, Input } from "@/components/ui";
import { cn } from "@/lib/utils";
import {
  type CloudflareDeploymentRecord,
  toPublicDeploymentView,
} from "@/lib/cloudflare/deployment-record";
import { bustWorkspaceConnectionCache } from "@/lib/workspace/env-key";
import { PlatformLogo } from "./platform-logos";

interface DeploymentStatusView {
  connected: boolean;
  id: string | null;
  accountId: string | null;
  workerName: string | null;
  workerUrl: string | null;
  kvNamespaceId: string | null;
  queueName: string | null;
  dlqName: string | null;
  deploymentVersion: string | null;
  buildId: string | null;
  deploymentStatus: string;
  healthStatus: string;
  hfConfigured: boolean;
  /** Live from the Worker /health (bindings.e2bConfigured) — whether the
   *  Worker's E2B_API_KEY secret is bound (E2B = execution engine). */
  e2bConfigured?: boolean;
  hfRepo: string | null;
  lastError: string | null;
  lastDeployedAt: string | null;
  lastHealthCheckAt: string | null;
  lastSuccessfulJobAt: string | null;
}

interface ProvisionStageItem {
  stage: string;
  label: string;
  status: "pending" | "active" | "done" | "error";
  detail?: string;
}

const PROVISION_STEPS: Array<{ stage: string; label: string }> = [
  { stage: "validate_credentials", label: "Validating Credentials" },
  { stage: "generate_identifiers", label: "Generating Identifiers" },
  { stage: "create_kv_namespace", label: "Creating KV Namespace" },
  { stage: "create_queue", label: "Creating Queue" },
  { stage: "upload_worker", label: "Deploying Worker" },
  { stage: "configure_bindings", label: "Configuring Bindings" },
  { stage: "enable_worker_url", label: "Enabling Worker URL" },
  { stage: "verify_infrastructure", label: "Testing Infrastructure" },
];

export function CloudflareKeySection({
  userId,
  hfRepo,
}: {
  userId?: string | null;
  hfRepo?: string | null;
}) {
  const [apiToken, setApiToken] = React.useState("");
  const [accountId, setAccountId] = React.useState("");
  const [showToken, setShowToken] = React.useState(false);
  const [showPerms, setShowPerms] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [provisioning, setProvisioning] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [redeploying, setRedeploying] = React.useState(false);
  const [repairing, setRepairing] = React.useState(false);
  const [rotating, setRotating] = React.useState(false);
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [deployment, setDeployment] = React.useState<DeploymentStatusView | null>(null);
  const [stages, setStages] = React.useState<ProvisionStageItem[]>([]);
  // Required-key presence in the browser vault (read through the SAME
  // decryption path provisioning uses — if this read fails, the gate
  // blocks instead of silently deploying a keyless Worker).
  const [vaultKeys, setVaultKeys] = React.useState<{ e2b: boolean; hf: boolean } | null>(null);
  const [syncingKeys, setSyncingKeys] = React.useState(false);
  // The deployment record (with signing secrets) lives in the BROWSER VAULT
  // — the app server is stateless for Cloudflare (BYOK deployments run
  // without DATABASE_URL), so every action re-sends this record.
  const recordRef = React.useRef<CloudflareDeploymentRecord | null>(null);

  const persistRecord = React.useCallback(async (rec: CloudflareDeploymentRecord | null) => {
    recordRef.current = rec;
    setDeployment(rec ? (toPublicDeploymentView(rec) as DeploymentStatusView) : null);
    if (!rec || !userId) return;
    try {
      const { settingsService } = await import("@/lib/services");
      // Vault write is best-effort; the in-memory copy keeps working this
      // session even if persistence fails (e.g. vault locked).
      await settingsService.saveCloudflareDeployment(userId, rec).catch(() => {});
    } catch {
      /* import failure — in-memory copy only */
    }
  }, [userId]);

  // Follow-up PRD (2026-12-24): the Worker's E2B_API_KEY + HF_TOKEN secrets
  // cannot be read back from Cloudflare, so every deploy-triggering action
  // carries the browser-vault copies. Injected server-side; never logged.
  const readVaultWorkerCredentials = React.useCallback(async () => {
    if (!userId) return { e2bApiKey: "", hfToken: "" };
    try {
      const { settingsService } = await import("@/lib/services");
      const [e2bApiKey, hfToken] = await Promise.all([
        settingsService.getDecryptedSandboxKey(userId).catch(() => null),
        settingsService.getDecryptedHfBackupToken(userId).catch(() => null),
      ]);
      return { e2bApiKey: e2bApiKey ?? "", hfToken: hfToken ?? "" };
    } catch {
      return { e2bApiKey: "", hfToken: "" };
    }
  }, [userId]);

  const refreshVaultKeys = React.useCallback(async () => {
    if (!userId) {
      setVaultKeys(null);
      return;
    }
    try {
      const { settingsService } = await import("@/lib/services");
      const [e2b, hf] = await Promise.all([
        settingsService.getDecryptedSandboxKey(userId).catch(() => null),
        settingsService.getDecryptedHfBackupToken(userId).catch(() => null),
      ]);
      setVaultKeys({
        e2b: Boolean((e2b ?? "").trim()),
        hf: Boolean((hf ?? "").trim()),
      });
    } catch {
      setVaultKeys({ e2b: false, hf: false });
    }
  }, [userId]);

  React.useEffect(() => {
    void refreshVaultKeys();
  }, [refreshVaultKeys]);

  // Re-check when the window/tab regains focus — the user typically saves
  // the E2B key in the E2B section above and comes straight back here.
  React.useEffect(() => {
    const onFocus = () => void refreshVaultKeys();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshVaultKeys]);

  // Same-tab saves: the E2B section lives on THIS page, so focus alone
  // never fires — while the gate is locked, poll for the key appearing
  // (cheap vault read; stops the moment the key is present).
  React.useEffect(() => {
    if (vaultKeys?.e2b) return;
    const t = window.setInterval(() => void refreshVaultKeys(), 4000);
    return () => window.clearInterval(t);
  }, [vaultKeys?.e2b, refreshVaultKeys]);

  const loadStatus = React.useCallback(async () => {
    setLoading(true);
    try {
      // Source of truth is the browser vault (the server keeps no
      // deployment state — BYOK deployments run without DATABASE_URL).
      if (userId) {
        const { settingsService } = await import("@/lib/services");
        const rec = await settingsService.getCloudflareDeployment(userId).catch(() => null);
        if (rec) {
          recordRef.current = rec;
          setDeployment(toPublicDeploymentView(rec) as DeploymentStatusView);
          if (rec.accountId && !accountId) {
            setAccountId(rec.accountId);
          }
        }
      }
    } catch {
      // ignore initial load errors
    } finally {
      setLoading(false);
    }
  }, [userId, accountId]);

  React.useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  async function handleProvision() {
    const cleanToken = apiToken.trim();
    const cleanAccount = accountId.trim();
    if (!cleanToken || !cleanAccount) {
      toast.error("Enter both your Cloudflare API Token and Account ID");
      return;
    }
    // GATE: a Worker without its E2B execution key can never run a job.
    // The vault read below is the SAME decryption path the provision
    // payload uses — verify it here so a locked/failed vault can never
    // produce a silent keyless deploy (the server enforces the same).
    const preflight = await readVaultWorkerCredentials();
    if (!preflight.e2bApiKey.trim()) {
      void refreshVaultKeys();
      toast.error(
        "E2B API key required — save your E2B Sandbox key in the E2B section above first, then retry. The Worker executes background jobs through E2B.",
        { duration: 7000 },
      );
      return;
    }

    setProvisioning(true);
    setStages(
      PROVISION_STEPS.map((s, idx) => ({
        ...s,
        status: idx === 0 ? "active" : "pending",
      })),
    );

    try {
      // Reuse the preflight read (gate above) — one vault decryption.
      const vault = preflight;
      const current = recordRef.current;
      // streamingFetch (Android WebView fix): XHR-onprogress inside
      // WebViews — the provisioning log stream then landed as one burst.
      const { streamingFetch } = await import("@/lib/net/streaming-fetch");
      const res = await streamingFetch("/api/cloudflare/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: userId || undefined,
          apiToken: cleanToken,
          accountId: cleanAccount,
          hfToken: vault.hfToken || undefined,
          e2bApiKey: vault.e2bApiKey || undefined,
          hfRepo: hfRepo || undefined,
          stream: true,
          // Re-provisioning reuses the vault record's resource names +
          // signing secret so resources upgrade in place, not duplicated.
          existing: current
            ? {
                workerName: current.workerName,
                queueName: current.queueName,
                dlqName: current.dlqName,
                hfRepo: current.hfRepo,
                hfToken: current.hfToken,
                workerAuthSecret: current.workerAuthSecret,
                lastSuccessfulJobAt: current.lastSuccessfulJobAt,
              }
            : undefined,
        }),
      });

      // Non-OK responses (e.g. a 401 from the auth gate or a route crash)
      // return plain JSON, not an NDJSON stream — reading them as a stream
      // left stage 0 spinning at "Validating Credentials" with only a
      // generic toast. Surface the real error on the failing step instead.
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        const msg = data?.error || `Provisioning request failed (HTTP ${res.status})`;
        setStages((prev) =>
          prev.map((s, idx) => (idx === 0 ? { ...s, status: "error", detail: msg } : s)),
        );
        toast.error(msg, { icon: <XCircle className="size-4" /> });
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error("Missing streaming response from provisioning API");

      const decoder = new TextDecoder();
      let buf = "";
      let finalResult: {
        ok?: boolean;
        record?: CloudflareDeploymentRecord | null;
        deployment?: DeploymentStatusView;
        error?: string;
      } | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as {
            type?: string;
            stage?: string;
            ok?: boolean;
            message?: string;
            record?: CloudflareDeploymentRecord | null;
            deployment?: DeploymentStatusView;
            error?: string;
          };
          if (ev.type === "progress" && ev.stage) {
            if (ev.stage === "completed") {
              setStages((prev) => prev.map((s) => ({ ...s, status: "done" })));
            } else if (ev.stage === "failed") {
              setStages((prev) =>
                prev.map((s) =>
                  s.status === "active" ? { ...s, status: "error", detail: ev.message } : s,
                ),
              );
            } else {
              const targetIdx = PROVISION_STEPS.findIndex((s) => s.stage === ev.stage);
              if (targetIdx >= 0) {
                setStages((prev) =>
                  prev.map((s, idx) => ({
                    ...s,
                    status: idx < targetIdx ? "done" : idx === targetIdx ? "active" : "pending",
                  })),
                );
              }
            }
          } else if (ev.type === "result") {
            finalResult = ev;
          } else if (!ev.type && ev.error) {
            // Un-NDJSON error body (raw JSON from a failed route) — treat
            // it as the final failure so it is shown instead of ignored.
            finalResult = { ok: false, error: ev.error };
          }
        }
      }

      // Persist the returned record to the browser vault (the server keeps
      // no copy — it is the client's source of truth now).
      if (finalResult?.record) {
        await persistRecord(finalResult.record);
      }
      bustWorkspaceConnectionCache();

      if (finalResult?.ok) {
        setApiToken("");
        toast.success("Cloudflare Worker provisioned & connected", {
          icon: <CheckCircle2 className="size-4" />,
        });
      } else {
        toast.error(finalResult?.error || "Cloudflare provisioning failed", {
          icon: <XCircle className="size-4" />,
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Provisioning failed");
    } finally {
      setProvisioning(false);
    }
  }

  async function handleTestConnection() {
    setTesting(true);
    try {
      const cleanToken = apiToken.trim();
      const cleanAccount = accountId.trim();
      if (cleanToken && cleanAccount) {
        const res = await fetch("/api/cloudflare/validate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            userId: userId || undefined,
            apiToken: cleanToken,
            accountId: cleanAccount,
          }),
        });
        const data = (await res.json()) as { valid?: boolean; accountName?: string; error?: string };
        if (!res.ok || !data.valid) {
          toast.error(data.error || "Cloudflare token validation failed");
        } else {
          toast.success(`Token verified for account ${data.accountName || cleanAccount}`);
        }
        return;
      }

      // Health check of the CONNECTED deployment — stateless: the vault
      // record rides along so the server can probe the live Worker.
      const current = recordRef.current;
      const res = await fetch("/api/cloudflare/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: userId || undefined, deployment: current }),
      });
      const data = (await res.json()) as {
        connected?: boolean;
        health?: { status?: string; error?: string; e2bConfigured?: boolean } | null;
        record?: CloudflareDeploymentRecord | null;
        deployment?: DeploymentStatusView;
      };
      if (data.record) {
        await persistRecord(data.record);
        if (data.health?.e2bConfigured !== undefined && deployment) {
          setDeployment({ ...deployment, e2bConfigured: data.health.e2bConfigured });
        }
      } else if (data.deployment) {
        setDeployment({ ...data.deployment, e2bConfigured: data.health?.e2bConfigured });
      }
      bustWorkspaceConnectionCache();
      if (data.health?.status === "healthy") {
        toast.success("Cloudflare Worker, KV & Queue are healthy");
      } else {
        toast.error(data.health?.error || "Cloudflare deployment is not healthy");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Health check failed");
    } finally {
      setTesting(false);
    }
  }

  async function handleAction(
    endpoint: string,
    setBusy: (v: boolean) => void,
    okMsg: string,
    bodyPayload: Record<string, unknown> = {},
    method: "POST" | "PATCH" = "POST",
  ) {
    setBusy(true);
    try {
      // Deploy-triggering actions re-inject the vault E2B key: secret values
      // can't be read back from Cloudflare, so a redeploy without it would
      // silently drop the Worker's E2B_API_KEY secret (follow-up PRD).
      const redeploysWorker = [
        "/api/cloudflare/redeploy",
        "/api/cloudflare/repair",
        "/api/cloudflare/deployment",
      ].includes(endpoint);
      if (redeploysWorker) {
        const vault = await readVaultWorkerCredentials();
        if (vault.e2bApiKey) bodyPayload = { ...bodyPayload, e2bApiKey: vault.e2bApiKey };
      }
      // Stateless routes: the vault record (worker names + signing secret)
      // rides along with every action.
      bodyPayload = { ...bodyPayload, deployment: recordRef.current };
      const res = await fetch(endpoint, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: userId || undefined, ...bodyPayload }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        record?: CloudflareDeploymentRecord | null;
        deployment?: DeploymentStatusView;
        error?: string;
      };
      if (endpoint === "/api/cloudflare/disconnect" && (res.ok || data.ok !== false)) {
        // Clear the vault record after a successful disconnect.
        recordRef.current = null;
        setDeployment(null);
        if (userId) {
          const { settingsService } = await import("@/lib/services");
          await settingsService.clearCloudflareDeployment(userId).catch(() => {});
        }
      } else if (data.record) {
        await persistRecord(data.record);
      } else if (data.deployment && data.ok !== false) {
        setDeployment(data.deployment);
      }
      bustWorkspaceConnectionCache();
      if (!res.ok || data.ok === false) {
        toast.error(data.error || "Operation failed");
      } else {
        toast.success(okMsg);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Operation failed");
    } finally {
      setBusy(false);
    }
  }

  /**
   * Push the current vault E2B / HF keys into the EXISTING Worker as
   * secrets (Cloudflare per-secret PUT → new script version, code + KV +
   * queue bindings preserved). This is the lightweight alternative to a
   * re-provision when a key was added or rotated after connecting.
   */
  async function handleSyncKeys() {
    setSyncingKeys(true);
    try {
      const vault = await readVaultWorkerCredentials();
      if (!vault.e2bApiKey.trim()) {
        void refreshVaultKeys();
        toast.error("Add your E2B key in Settings → API Keys first — the Worker needs it to execute jobs");
        return;
      }
      const res = await fetch("/api/cloudflare/secrets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: userId || undefined,
          deployment: recordRef.current,
          e2bApiKey: vault.e2bApiKey,
          hfToken: vault.hfToken || undefined,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        record?: CloudflareDeploymentRecord | null;
        deployment?: DeploymentStatusView;
        health?: { status?: string; e2bConfigured?: boolean; hfConfigured?: boolean } | null;
        error?: string;
      };
      if (data.record) {
        await persistRecord(data.record);
      }
      if (data.deployment && data.health?.e2bConfigured !== undefined) {
        setDeployment({ ...data.deployment, e2bConfigured: data.health.e2bConfigured });
      }
      if (!res.ok || data.ok === false) {
        toast.error(data.error || "Key sync failed");
        return;
      }
      const chips: string[] = [];
      if (data.health?.e2bConfigured) chips.push("E2B execution key live");
      if (data.health?.hfConfigured) chips.push("HF backup token live");
      toast.success(chips.length ? `Worker keys updated — ${chips.join(" · ")}` : "Worker keys updated");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Key sync failed");
    } finally {
      setSyncingKeys(false);
    }
  }

  const isConnected = deployment?.connected === true;
  const isHealthy = deployment?.healthStatus === "healthy";

  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <PlatformLogo platform="cloudflare" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">Cloudflare Workers &amp; Queues</span>
                <a
                  href="https://dash.cloudflare.com/profile/api-tokens"
                  target="_blank"
                  rel="noreferrer"
                  className="text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 text-[11px]"
                >
                  Dashboard <ExternalLink className="size-3" />
                </a>
                {loading ? (
                  <Badge variant="outline" className="text-[10px]">
                    Checking…
                  </Badge>
                ) : isConnected ? (
                  <Badge
                    variant="outline"
                    className={cn(
                      "gap-1 text-[10px]",
                      isHealthy
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        : "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
                    )}
                  >
                    <CheckCircle2 className="size-3" />
                    {isHealthy ? "Connected · Healthy" : `Connected · ${deployment?.healthStatus}`}
                  </Badge>
                ) : deployment?.deploymentStatus === "ERROR" || deployment?.deploymentStatus === "DEGRADED" ? (
                  <Badge
                    variant="outline"
                    className="gap-1 border-amber-500/30 bg-amber-500/10 text-[10px] text-amber-600 dark:text-amber-400"
                  >
                    <AlertTriangle className="size-3" />
                    {deployment.deploymentStatus}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-muted-foreground text-[10px]">
                    Not connected
                  </Badge>
                )}
              </div>
              <p className="text-muted-foreground mt-0.5 text-xs">
                Onyx automatically provisions your dedicated Worker, KV state namespace, and Cloudflare Queue consumer for durable background AI runs.
              </p>
            </div>
          </div>
        </div>

        {/* Credential inputs */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="relative">
            <label htmlFor="cf-api-token" className="sr-only">
              Cloudflare API token
            </label>
            <Input
              id="cf-api-token"
              type={showToken ? "text" : "password"}
              value={apiToken}
              onChange={(e) => setApiToken(e.target.value)}
              placeholder={isConnected ? "•••••••• (encrypted in your browser vault) — enter to rotate" : "Cloudflare API token"}
              className="pr-9 text-xs"
              autoComplete="off"
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              aria-label={showToken ? "Hide Cloudflare token" : "Show Cloudflare token"}
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2.5 -translate-y-1/2"
            >
              {showToken ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            </button>
          </div>
          <div>
            <label htmlFor="cf-account-id" className="sr-only">
              Cloudflare Account ID
            </label>
            <Input
              id="cf-account-id"
              type="text"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
              placeholder="Cloudflare Account ID (32 hex chars)"
              className="font-mono text-xs"
              autoComplete="off"
            />
          </div>
        </div>

        {/* Vault key prerequisites — provisioning is LOCKED until the E2B
            execution key exists (a Worker without it can never run a job). */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
          <span
            className={cn(
              "inline-flex items-center gap-1",
              vaultKeys?.e2b
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-amber-600 dark:text-amber-400",
            )}
          >
            {vaultKeys?.e2b ? <CheckCircle2 className="size-3" /> : <AlertTriangle className="size-3" />}
            E2B key {vaultKeys === null ? "…" : vaultKeys.e2b ? "present" : "MISSING — required"}
          </span>
          <span className="text-muted-foreground inline-flex items-center gap-1">
            {vaultKeys?.hf ? <CheckCircle2 className="size-3" /> : null}
            HF backup token {vaultKeys?.hf ? "present" : "optional"}
          </span>
          <button
            type="button"
            onClick={() => void refreshVaultKeys()}
            className="text-muted-foreground hover:text-foreground underline underline-offset-2"
          >
            Re-check keys
          </button>
        </div>

        {/* Action buttons */}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => void handleProvision()}
            disabled={
              provisioning ||
              !apiToken.trim() ||
              !accountId.trim() ||
              vaultKeys?.e2b === false ||
              vaultKeys === null
            }
            title={
              vaultKeys === null
                ? "Checking your saved API keys…"
                : vaultKeys?.e2b === false
                  ? "Locked: add your E2B key first — the Worker executes background jobs through E2B"
                  : undefined
            }
          >
            {provisioning ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <KeyRound className="mr-1.5 size-3.5" />
            )}
            {isConnected ? "Save & Reprovision" : "Connect & Provision"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleTestConnection()}
            disabled={testing || (!isConnected && (!apiToken.trim() || !accountId.trim()))}
          >
            {testing ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <Plug className="mr-1.5 size-3.5" />}
            Test Connection
          </Button>
          {deployment?.id ? (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void handleAction("/api/cloudflare/redeploy", setRedeploying, "Worker bundle redeployed")
                }
                disabled={redeploying}
              >
                {redeploying ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1.5 size-3.5" />
                )}
                Redeploy Worker
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void handleAction("/api/cloudflare/repair", setRepairing, "Cloudflare infrastructure repaired")
                }
                disabled={repairing}
              >
                {repairing ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <Wrench className="mr-1.5 size-3.5" />
                )}
                Repair
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void handleAction(
                    "/api/cloudflare/deployment",
                    setRotating,
                    "Worker authentication secret rotated",
                    { rotateWorkerSecret: true },
                    "PATCH",
                  )
                }
                disabled={rotating}
              >
                {rotating ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="mr-1.5 size-3.5" />
                )}
                Rotate Secret
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void handleSyncKeys()}
                disabled={syncingKeys}
                title="Push the current vault E2B / HF keys into the existing Worker as secrets — no re-provision, no delete"
              >
                {syncingKeys ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <ShieldCheck className="mr-1.5 size-3.5" />
                )}
                Sync Keys to Worker
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() =>
                  // deleteRemote: true — without it the server deleted the
                  // local deployment row but left the Worker, queues and KV
                  // namespace orphaned in the user's Cloudflare account.
                  void handleAction(
                    "/api/cloudflare/disconnect",
                    setDisconnecting,
                    "Cloudflare disconnected & resources cleaned up",
                    { deleteRemote: true },
                  )
                }
                disabled={disconnecting}
              >
                {disconnecting ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <Trash2 className="mr-1.5 size-3.5" />
                )}
                Disconnect
              </Button>
            </>
          ) : null}
        </div>

        {/* Live provisioning checklist */}
        {stages.length > 0 ? (
          <div className="bg-muted/30 grid grid-cols-2 gap-1.5 rounded-lg border border-foreground/10 p-2.5 sm:grid-cols-4">
            {stages.map((st) => (
              <div key={st.stage} className="flex items-center gap-1.5 text-[11px]">
                {st.status === "done" ? (
                  <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                ) : st.status === "active" ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-500" />
                ) : st.status === "error" ? (
                  <XCircle className="text-destructive size-3.5 shrink-0" />
                ) : (
                  <span className="bg-muted-foreground/30 size-2 shrink-0 rounded-full" />
                )}
                <span
                  className={cn(
                    "truncate",
                    st.status === "error"
                      ? "text-destructive font-medium"
                      : st.status === "active"
                        ? "text-foreground font-medium"
                        : "text-muted-foreground",
                  )}
                >
                  {st.label}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        {/* Active deployment metadata */}
        {deployment?.id ? (
          <div className="bg-muted/20 flex flex-col gap-1 rounded-lg border border-foreground/10 px-3 py-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>
                <span className="text-muted-foreground">Worker:</span>{" "}
                <span className="font-mono">{deployment.workerUrl || deployment.workerName}</span>
              </span>
              <span>
                <span className="text-muted-foreground">Queue:</span>{" "}
                <span className="font-mono">{deployment.queueName}</span>
              </span>
              <span>
                <span className="text-muted-foreground">Version:</span>{" "}
                <span>v{deployment.deploymentVersion || "1.0.0"}</span>
              </span>
              <span
                className={cn(
                  "inline-flex items-center gap-1",
                  deployment.e2bConfigured ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400",
                )}
              >
                <ShieldCheck className="size-3" />
                {deployment.e2bConfigured
                  ? "E2B execution connected"
                  : "E2B key not injected — use “Sync Keys to Worker” below"}
              </span>
            </div>
            {deployment.lastError ? (
              <p className="text-destructive mt-0.5 text-[11px]">{deployment.lastError}</p>
            ) : null}
          </div>
        ) : null}

        {/* Required permissions toggle */}
        <div>
          <button
            type="button"
            onClick={() => setShowPerms((v) => !v)}
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-[11px] font-medium"
          >
            <ShieldCheck className="size-3.5" />
            Required token permissions
            {showPerms ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          </button>
          {showPerms ? (
            <div className="bg-muted/25 mt-2 space-y-1 rounded-lg border border-foreground/10 p-2.5 text-[11px]">
              <p className="text-muted-foreground">
                Create a Custom API Token in Cloudflare with these exact permissions:
              </p>
              <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                <li>• Account · Workers Scripts · Edit</li>
                <li>• Account · Workers KV Storage · Edit</li>
                <li>• Account · Account Settings · Read</li>
                <li>• Account · Workers Queues · Edit</li>
              </ul>
              <a
                href="https://developers.cloudflare.com/fundamentals/api/get-started/create-token/"
                target="_blank"
                rel="noreferrer"
                className="text-primary inline-flex items-center gap-1 pt-0.5 text-[11px] underline"
              >
                Cloudflare API token documentation <ExternalLink className="size-3" />
              </a>
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
}
