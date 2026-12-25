import { cleanupProvisionedResources, type ProvisionedResourceTracker } from "./cleanup-manager";
import { CloudflareApiClient } from "./client";
import {
  type CloudflareDeploymentRecord,
  type ExistingResourceNames,
  DISCONNECTED_DEPLOYMENT_VIEW,
  toPublicDeploymentView,
  type PublicDeploymentView,
} from "./deployment-record";
import { generateResourceIds } from "./deployment-manager";
import { checkWorkerHealthWithRetry } from "./health-monitor";
import { ensureKvNamespace } from "./kv-manager";
import { attachWorkerConsumerToQueue, ensureQueues } from "./queue-manager";
import { generateWorkerAuthSecret, redactSecrets } from "./secret-manager";
import { deployWorkerAndEnableUrl } from "./worker-deployer";

export type ProvisionStageName =
  | "validate_credentials"
  | "generate_identifiers"
  | "create_kv_namespace"
  | "create_queue"
  | "upload_worker"
  | "configure_bindings"
  | "enable_worker_url"
  | "verify_infrastructure"
  | "completed"
  | "failed";

export interface ProvisionProgressEvent {
  stage: ProvisionStageName;
  message: string;
  ok: boolean;
  detail?: Record<string, unknown>;
}

/**
 * Provision (or re-provision) the user's dedicated Cloudflare Worker, KV
 * namespace and queues. STATELESS: the resulting deployment record is
 * RETURNED to the caller (the client persists it in its encrypted browser
 * vault) — the server keeps no copy, because BYOK deployments run without
 * DATABASE_URL and a server-side Prisma write used to crash provisioning
 * with "Environment variable not found: DATABASE_URL".
 */
export async function provisionCloudflareInfrastructure(opts: {
  userId: string;
  apiToken: string;
  accountId: string;
  hfToken?: string;
  hfRepo?: string;
  /** E2B API key injected as the Worker's E2B_API_KEY secret (follow-up
   *  PRD: background orchestration executes through E2B sandboxes). */
  e2bApiKey?: string;
  /** Current vault record's resource names/secrets — re-provisioning
   *  reuses them so resources are upgraded in place, not duplicated. */
  existing?: ExistingResourceNames | null;
  onProgress?: (ev: ProvisionProgressEvent) => void;
}): Promise<{
  ok: boolean;
  record: CloudflareDeploymentRecord | null;
  deployment: PublicDeploymentView;
  error?: string;
}> {
  const emit = opts.onProgress ?? (() => {});
  const cleanToken = opts.apiToken.trim();
  const cleanAccount = opts.accountId.trim().toLowerCase();
  const client = new CloudflareApiClient(cleanToken, cleanAccount);
  const tracker: ProvisionedResourceTracker = {};

  try {
    // GATE — the Worker's execution engine is E2B. Deploying a Worker
    // without its E2B_API_KEY secret produces a Worker that can never run
    // a job, and the missing key used to fail SILENTLY (the browser-vault
    // read returned "" → provision continued → keyless Worker). No key,
    // no provision: fail loudly before touching the Cloudflare account.
    if (!opts.e2bApiKey?.trim()) {
      const msg =
        "E2B API key missing. Add your E2B Sandbox key in Settings → API Keys (E2B section) first — the Worker needs it as its code-execution engine.";
      emit({ stage: "validate_credentials", message: msg, ok: false });
      emit({ stage: "failed", message: msg, ok: false });
      return {
        ok: false,
        record: null,
        deployment: { ...DISCONNECTED_DEPLOYMENT_VIEW, lastError: msg },
        error: msg,
      };
    }

    // Stage 1: Validate credentials & required Cloudflare permissions
    emit({ stage: "validate_credentials", message: "Validating Cloudflare API token and permissions", ok: true });
    const perms = await client.verifyPermissions();
    if (!perms.valid) {
      // Never swallow the specifics: the raw missing[] list was dropped
      // here before, so a permission failure showed only a generic
      // "validation failed" in the UI.
      const detail = [
        perms.error,
        perms.missing.length ? `missing permissions: ${perms.missing.join(", ")}` : null,
      ]
        .filter(Boolean)
        .join(" — ");
      const msg = detail || "Cloudflare permission validation failed";
      emit({ stage: "failed", message: msg, ok: false });
      return { ok: false, record: null, deployment: { ...DISCONNECTED_DEPLOYMENT_VIEW }, error: msg };
    }

    // Stage 2: Unique per-user identifiers (reuse the vault record's names
    // when re-provisioning, so resources are upgraded in place).
    const ids = generateResourceIds(opts.userId);
    const workerName = opts.existing?.workerName || ids.workerName;
    const queueName = opts.existing?.queueName || ids.queueName;
    const dlqName = opts.existing?.dlqName || ids.dlqName;
    emit({
      stage: "generate_identifiers",
      message: "Prepared isolated Cloudflare resource identifiers",
      ok: true,
      detail: { workerName, queueName },
    });

    // Stage 3: KV Namespace
    emit({ stage: "create_kv_namespace", message: "Provisioning KV namespace for job state", ok: true });
    const kvRes = await ensureKvNamespace(client, ids.kvTitle);
    if (kvRes.created) tracker.createdKvNamespaceId = kvRes.namespace.id;

    // Stage 4: Cloudflare Queue + DLQ
    emit({ stage: "create_queue", message: "Provisioning Cloudflare Queue & Dead-Letter Queue", ok: true });
    const queuesRes = await ensureQueues(client, { queueName, dlqName });
    if (queuesRes.createdMain) tracker.createdMainQueueId = queuesRes.mainQueue.queue_id;
    if (queuesRes.createdDlq) tracker.createdDlqId = queuesRes.dlq.queue_id;

    // Preserve the existing Worker signing secret when re-provisioning so
    // pending signed requests keep working; generate fresh otherwise.
    const workerAuthSecret = opts.existing?.workerAuthSecret || generateWorkerAuthSecret();
    const effectiveHfToken = opts.hfToken?.trim() || opts.existing?.hfToken || "";

    // Stage 5-7: Build metadata, upload Worker bundle, enable workers.dev URL & queue consumer
    emit({ stage: "upload_worker", message: "Uploading compiled Cloudflare Worker bundle", ok: true });
    const deployed = await deployWorkerAndEnableUrl(client, {
      workerName,
      kvNamespaceId: kvRes.namespace.id,
      queueName,
      dlqName,
      workerAuthSecret,
      hfToken: effectiveHfToken || undefined,
      e2bApiKey: opts.e2bApiKey?.trim() || undefined,
    });
    tracker.createdWorkerName = workerName;

    emit({ stage: "configure_bindings", message: "Binding Queue consumer & encrypted secrets", ok: true });
    await attachWorkerConsumerToQueue(client, {
      queueId: queuesRes.mainQueue.queue_id,
      dlqName,
      scriptName: workerName,
    });

    emit({
      stage: "enable_worker_url",
      message: "Activated dedicated workers.dev endpoint",
      ok: true,
      detail: { workerUrl: deployed.workerUrl },
    });

    // Stage 8: Verify real Worker /health endpoint. workers.dev URLs answer
    // 404 for a few seconds right after being enabled — retry through that
    // warm-up window instead of failing the whole provisioning on a race.
    emit({ stage: "verify_infrastructure", message: "Running live health check against deployed Worker", ok: true });
    const health = await checkWorkerHealthWithRetry(deployed.workerUrl);

    const status = health.status === "healthy" ? "CONNECTED" : "DEGRADED";
    const now = new Date().toISOString();
    // The record the CLIENT persists in its encrypted browser vault.
    const record: CloudflareDeploymentRecord = {
      accountId: cleanAccount,
      apiToken: cleanToken,
      workerAuthSecret,
      workerName,
      workerUrl: deployed.workerUrl,
      kvNamespaceId: kvRes.namespace.id,
      queueName,
      dlqName,
      hfToken: effectiveHfToken,
      hfRepo: (opts.hfRepo ?? opts.existing?.hfRepo ?? "").trim(),
      deploymentVersion: deployed.version,
      buildId: deployed.buildId,
      deploymentStatus: status,
      healthStatus: health.status,
      lastError: health.error ?? "",
      lastDeployedAt: now,
      lastHealthCheckAt: now,
      lastSuccessfulJobAt: opts.existing?.lastSuccessfulJobAt ?? null,
    };

    if (status !== "CONNECTED") {
      const errMsg = health.error || "Worker deployed but health verification failed";
      emit({ stage: "failed", message: errMsg, ok: false });
      return { ok: false, record, deployment: toPublicDeploymentView(record), error: errMsg };
    }

    emit({ stage: "completed", message: "Cloudflare infrastructure connected and operational", ok: true });
    return { ok: true, record, deployment: toPublicDeploymentView(record) };
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), [
      cleanToken,
      opts.hfToken,
      opts.e2bApiKey,
    ]);
    await cleanupProvisionedResources(client, tracker).catch(() => {});
    emit({ stage: "failed", message: safeMsg, ok: false });
    return {
      ok: false,
      record: null,
      deployment: { ...DISCONNECTED_DEPLOYMENT_VIEW, deploymentStatus: "ERROR", lastError: safeMsg },
      error: safeMsg,
    };
  }
}

/** Re-upload the Worker bundle for an already-provisioned deployment.
 * STATELESS: takes the current vault record, returns the updated one. */
export async function redeployUserWorker(opts: {
  record: CloudflareDeploymentRecord;
  rotateWorkerSecret?: boolean;
  newApiToken?: string;
  newHfToken?: string | null;
  newHfRepo?: string | null;
  /** Browser-vault E2B key re-injected on redeploy (follow-up PRD — the
   *  E2B_API_KEY secret cannot be read back from Cloudflare, so every
   *  deploy-triggering action from the client carries it when configured). */
  newE2BApiKey?: string | null;
}): Promise<{
  ok: boolean;
  record: CloudflareDeploymentRecord | null;
  deployment: PublicDeploymentView;
  error?: string;
}> {
  const base = opts.record;
  // Same gate as provisioning: a redeploy re-sends the WHOLE binding list,
  // so a missing E2B key here would silently STRIP the existing Worker's
  // E2B_API_KEY secret in its new version (secret values can't be read
  // back from Cloudflare). No key, no redeploy.
  if (!opts.newE2BApiKey?.trim()) {
    const msg =
      "E2B API key missing. Add your E2B Sandbox key in Settings → API Keys first, then redeploy — a redeploy without it would remove the Worker's existing E2B_API_KEY secret.";
    return {
      ok: false,
      record: null,
      deployment: { ...toPublicDeploymentView(base), lastError: msg },
      error: msg,
    };
  }
  const effectiveApiToken = opts.newApiToken?.trim() || base.apiToken;
  const effectiveWorkerSecret = opts.rotateWorkerSecret
    ? generateWorkerAuthSecret()
    : base.workerAuthSecret;
  const effectiveHfToken =
    opts.newHfToken === null ? "" : opts.newHfToken !== undefined ? opts.newHfToken.trim() : base.hfToken;
  const effectiveHfRepo =
    opts.newHfRepo !== undefined ? (opts.newHfRepo ?? "").trim() : base.hfRepo;

  const client = new CloudflareApiClient(effectiveApiToken, base.accountId);
  try {
    const deployed = await deployWorkerAndEnableUrl(client, {
      workerName: base.workerName,
      kvNamespaceId: base.kvNamespaceId,
      queueName: base.queueName,
      dlqName: base.dlqName || undefined,
      workerAuthSecret: effectiveWorkerSecret,
      hfToken: effectiveHfToken || undefined,
      e2bApiKey: opts.newE2BApiKey?.trim() || undefined,
    });

    const health = await checkWorkerHealthWithRetry(deployed.workerUrl);
    const now = new Date().toISOString();
    const updated: CloudflareDeploymentRecord = {
      ...base,
      apiToken: effectiveApiToken,
      workerAuthSecret: effectiveWorkerSecret,
      hfToken: effectiveHfToken,
      hfRepo: effectiveHfRepo,
      workerUrl: deployed.workerUrl,
      deploymentVersion: deployed.version,
      buildId: deployed.buildId,
      healthStatus: health.status,
      deploymentStatus: health.status === "healthy" ? "CONNECTED" : "DEGRADED",
      lastError: health.error ?? "",
      lastDeployedAt: now,
      lastHealthCheckAt: now,
    };
    return {
      ok: health.status === "healthy",
      record: updated,
      deployment: toPublicDeploymentView(updated),
      error: health.error,
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
      effectiveApiToken,
      effectiveHfToken,
    ]);
    return {
      ok: false,
      record: null,
      deployment: { ...toPublicDeploymentView(base), deploymentStatus: "ERROR", lastError: msg },
      error: msg,
    };
  }
}

/**
 * Lightweight key sync — push new/changed E2B / HF keys into the EXISTING
 * Worker via the Cloudflare per-secret PUT (each call creates a new script
 * version with that secret bound; code, KV, queue bindings and the other
 * secrets are all preserved). This is the answer to "I added / rotated a key
 * after provisioning": NO re-upload, NO re-provision, NO delete.
 * Returns the live health + the updated record for the caller to persist.
 */
export async function updateWorkerSecrets(opts: {
  record: CloudflareDeploymentRecord;
  e2bApiKey?: string;
  hfToken?: string;
}): Promise<{
  ok: boolean;
  record: CloudflareDeploymentRecord | null;
  deployment: PublicDeploymentView;
  health?: import("./health-monitor").WorkerHealthResult;
  error?: string;
}> {
  const e2b = opts.e2bApiKey?.trim();
  const hf = opts.hfToken?.trim();
  const base = opts.record;
  if (!e2b && !hf) {
    return {
      ok: false,
      record: null,
      deployment: toPublicDeploymentView(base),
      error: "No keys provided to sync",
    };
  }

  const client = new CloudflareApiClient(base.apiToken, base.accountId);
  try {
    if (e2b) {
      await client.putWorkerSecret(base.workerName, "E2B_API_KEY", e2b);
    }
    if (hf) {
      await client.putWorkerSecret(base.workerName, "HF_TOKEN", hf);
    }

    const health = await checkWorkerHealthWithRetry(base.workerUrl);
    const updated: CloudflareDeploymentRecord = {
      ...base,
      hfToken: hf || base.hfToken,
      healthStatus: health.status,
      deploymentStatus: health.status === "healthy" ? "CONNECTED" : "DEGRADED",
      lastError: health.error ?? "",
      lastHealthCheckAt: new Date().toISOString(),
    };
    return {
      ok: health.status === "healthy",
      record: updated,
      deployment: toPublicDeploymentView(updated),
      health,
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [e2b, hf]);
    return {
      ok: false,
      record: null,
      deployment: { ...toPublicDeploymentView(base), lastError: msg },
      error: msg,
    };
  }
}

/** Re-run provisioning for an existing deployment (stateless — the current
 *  vault record supplies the token, account and resource names; `userId`
 *  derives the KV title, so it must be the same id the original provision
 *  ran with). */
export async function repairUserInfrastructure(
  userId: string,
  record: CloudflareDeploymentRecord,
  opts?: { e2bApiKey?: string | null; hfRepo?: string | null },
) {
  return provisionCloudflareInfrastructure({
    userId,
    apiToken: record.apiToken,
    accountId: record.accountId,
    hfToken: record.hfToken || undefined,
    hfRepo: opts?.hfRepo ?? (record.hfRepo || undefined),
    e2bApiKey: opts?.e2bApiKey?.trim() || undefined,
    existing: {
      workerName: record.workerName,
      queueName: record.queueName,
      dlqName: record.dlqName,
      hfRepo: record.hfRepo,
      hfToken: record.hfToken,
      workerAuthSecret: record.workerAuthSecret,
      lastSuccessfulJobAt: record.lastSuccessfulJobAt,
    },
  });
}

/** Delete the remote Cloudflare resources of a deployment and tell the
 * caller it's safe to clear the vault record (the client clears it —
 * there is no server-side row to delete anymore). */
export async function disconnectCloudflareDeployment(opts: {
  record: CloudflareDeploymentRecord | null;
  deleteRemote?: boolean;
}): Promise<{ ok: boolean; cleaned: string[]; errors: string[] }> {
  const record = opts.record;
  if (!record) return { ok: true, cleaned: [], errors: [] };

  let cleaned: string[] = [];
  let errors: string[] = [];

  if (opts.deleteRemote && record.apiToken) {
    try {
      const client = new CloudflareApiClient(record.apiToken, record.accountId);
      const queues = await client.listQueues().catch(() => []);
      const mainQ = queues.find((q) => q.queue_name === record.queueName);
      const dlqQ = record.dlqName ? queues.find((q) => q.queue_name === record.dlqName) : undefined;
      const res = await cleanupProvisionedResources(client, {
        createdWorkerName: record.workerName,
        createdMainQueueId: mainQ?.queue_id,
        createdDlqId: dlqQ?.queue_id,
        createdKvNamespaceId: record.kvNamespaceId,
      });
      cleaned = res.cleaned;
      errors = res.errors;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return { ok: errors.length === 0, cleaned, errors };
}
