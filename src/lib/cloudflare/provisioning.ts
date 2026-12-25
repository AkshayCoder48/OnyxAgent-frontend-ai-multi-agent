import { prisma } from "@/lib/prisma/client";
import { ensureCloudflareSchema } from "@/lib/prisma/ensure-cloudflare-schema";
import { cleanupProvisionedResources, type ProvisionedResourceTracker } from "./cleanup-manager";
import { CloudflareApiClient } from "./client";
import {
  generateResourceIds,
  getDeploymentStatusPublic,
  getDeploymentWithSecrets,
  type PublicDeploymentView,
} from "./deployment-manager";
import { checkWorkerHealth } from "./health-monitor";
import { ensureKvNamespace } from "./kv-manager";
import { attachWorkerConsumerToQueue, ensureQueues } from "./queue-manager";
import { encryptSecret, generateWorkerAuthSecret, redactSecrets } from "./secret-manager";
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

export async function provisionCloudflareInfrastructure(opts: {
  userId: string;
  apiToken: string;
  accountId: string;
  hfToken?: string;
  hfRepo?: string;
  /** E2B API key injected as the Worker's E2B_API_KEY secret (follow-up
   *  PRD: background orchestration executes through E2B sandboxes). */
  e2bApiKey?: string;
  onProgress?: (ev: ProvisionProgressEvent) => void;
}): Promise<{ ok: boolean; deployment: PublicDeploymentView; error?: string }> {
  const emit = opts.onProgress ?? (() => {});
  const cleanToken = opts.apiToken.trim();
  const cleanAccount = opts.accountId.trim().toLowerCase();
  const client = new CloudflareApiClient(cleanToken, cleanAccount);
  const tracker: ProvisionedResourceTracker = {};

  try {
    // Self-heal the DB schema before anything touches it — instances whose
    // DATABASE_URL predates the orchestration tables used to die with P2021
    // "table CloudflareDeployment does not exist" mid-provision (see
    // ensure-cloudflare-schema.ts).
    await ensureCloudflareSchema();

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
      return { ok: false, deployment: await getDeploymentStatusPublic(opts.userId), error: msg };
    }

    // Stage 2: Unique per-user identifiers. Emit BEFORE the DB read: a
    // failure in findUnique used to land while stage 1 was still the
    // active step, so the UI showed the red X on "Validating Credentials"
    // even though the credentials had validated fine.
    const ids = generateResourceIds(opts.userId);
    const existing = await prisma.cloudflareDeployment.findUnique({ where: { userId: opts.userId } });
    const workerName = existing?.workerName || ids.workerName;
    const queueName = existing?.queueName || ids.queueName;
    const dlqName = existing?.dlqName || ids.dlqName;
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

    // Preserve existing secrets if upgrading/repairing, else generate fresh
    let workerAuthSecret = generateWorkerAuthSecret();
    let effectiveHfToken = opts.hfToken?.trim() || "";
    if (existing) {
      try {
        workerAuthSecret =
          (await getDeploymentWithSecrets(opts.userId))?.workerAuthSecret || workerAuthSecret;
        if (!effectiveHfToken && existing.encryptedHfToken) {
          effectiveHfToken = (await getDeploymentWithSecrets(opts.userId))?.hfToken || "";
        }
      } catch {
        // use new secret if decrypt fails
      }
    }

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

    // Stage 8: Verify real Worker /health endpoint
    emit({ stage: "verify_infrastructure", message: "Running live health check against deployed Worker", ok: true });
    let health = await checkWorkerHealth(deployed.workerUrl);
    if (!health.reachable) {
      await new Promise((r) => setTimeout(r, 1500));
      health = await checkWorkerHealth(deployed.workerUrl);
    }

    const status = health.status === "healthy" ? "CONNECTED" : "DEGRADED";
    const now = new Date();
    await prisma.cloudflareDeployment.upsert({
      where: { userId: opts.userId },
      create: {
        userId: opts.userId,
        accountId: cleanAccount,
        encryptedApiToken: encryptSecret(cleanToken),
        workerName,
        workerUrl: deployed.workerUrl,
        kvNamespaceId: kvRes.namespace.id,
        queueName,
        dlqName,
        deploymentVersion: deployed.version,
        buildId: deployed.buildId,
        deploymentStatus: status,
        healthStatus: health.status,
        encryptedWorkerSecret: encryptSecret(workerAuthSecret),
        encryptedHfToken: effectiveHfToken ? encryptSecret(effectiveHfToken) : "",
        hfRepo: (opts.hfRepo ?? existing?.hfRepo ?? "").trim(),
        lastError: health.error ?? "",
        lastDeployedAt: now,
        lastHealthCheckAt: now,
      },
      update: {
        accountId: cleanAccount,
        encryptedApiToken: encryptSecret(cleanToken),
        workerName,
        workerUrl: deployed.workerUrl,
        kvNamespaceId: kvRes.namespace.id,
        queueName,
        dlqName,
        deploymentVersion: deployed.version,
        buildId: deployed.buildId,
        deploymentStatus: status,
        healthStatus: health.status,
        encryptedWorkerSecret: encryptSecret(workerAuthSecret),
        encryptedHfToken: effectiveHfToken ? encryptSecret(effectiveHfToken) : "",
        hfRepo: (opts.hfRepo ?? existing?.hfRepo ?? "").trim(),
        lastError: health.error ?? "",
        lastDeployedAt: now,
        lastHealthCheckAt: now,
      },
    });

    const view = await getDeploymentStatusPublic(opts.userId);
    if (status !== "CONNECTED") {
      const errMsg = health.error || "Worker deployed but health verification failed";
      emit({ stage: "failed", message: errMsg, ok: false });
      return { ok: false, deployment: view, error: errMsg };
    }

    emit({ stage: "completed", message: "Cloudflare infrastructure connected and operational", ok: true });
    return { ok: true, deployment: view };
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), [
      cleanToken,
      opts.hfToken,
      opts.e2bApiKey,
    ]);
    await cleanupProvisionedResources(client, tracker).catch(() => {});
    emit({ stage: "failed", message: safeMsg, ok: false });
    await prisma.cloudflareDeployment
      .updateMany({
        where: { userId: opts.userId },
        data: { deploymentStatus: "ERROR", lastError: safeMsg },
      })
      .catch(() => {});
    // The failure-path status read must never break the response stream —
    // a P2021 here used to abort the NDJSON pipe ("failed to pipe response"),
    // so the UI never received a result envelope after the failed event.
    let failedView: PublicDeploymentView;
    try {
      failedView = await getDeploymentStatusPublic(opts.userId);
    } catch {
      failedView = {
        connected: false,
        id: null,
        accountId: null,
        workerName: null,
        workerUrl: null,
        kvNamespaceId: null,
        queueName: null,
        dlqName: null,
        deploymentVersion: null,
        buildId: null,
        deploymentStatus: "ERROR",
        healthStatus: "unknown",
        hfConfigured: false,
        hfRepo: null,
        lastError: safeMsg,
        lastDeployedAt: null,
        lastHealthCheckAt: null,
        lastSuccessfulJobAt: null,
      };
    }
    return { ok: false, deployment: failedView, error: safeMsg };
  }
}

export async function redeployUserWorker(opts: {
  userId: string;
  rotateWorkerSecret?: boolean;
  newApiToken?: string;
  newHfToken?: string | null;
  newHfRepo?: string | null;
  /** Browser-vault E2B key re-injected on redeploy (follow-up PRD — the
   *  E2B_API_KEY secret cannot be read back from Cloudflare, so every
   *  deploy-triggering action from the client carries it when configured). */
  newE2BApiKey?: string | null;
}): Promise<{ ok: boolean; deployment: PublicDeploymentView; error?: string }> {
  const ctx = await getDeploymentWithSecrets(opts.userId);
  if (!ctx) {
    return {
      ok: false,
      deployment: await getDeploymentStatusPublic(opts.userId),
      error: "Cloudflare deployment is not configured for this user",
    };
  }

  const effectiveApiToken = opts.newApiToken?.trim() || ctx.apiToken;
  const effectiveWorkerSecret = opts.rotateWorkerSecret
    ? generateWorkerAuthSecret()
    : ctx.workerAuthSecret;
  const effectiveHfToken =
    opts.newHfToken === null ? "" : opts.newHfToken !== undefined ? opts.newHfToken.trim() : ctx.hfToken;
  const effectiveHfRepo =
    opts.newHfRepo !== undefined ? (opts.newHfRepo ?? "").trim() : ctx.row.hfRepo;

  const client = new CloudflareApiClient(effectiveApiToken, ctx.row.accountId);
  try {
    const deployed = await deployWorkerAndEnableUrl(client, {
      workerName: ctx.row.workerName,
      kvNamespaceId: ctx.row.kvNamespaceId,
      queueName: ctx.row.queueName,
      dlqName: ctx.row.dlqName || undefined,
      workerAuthSecret: effectiveWorkerSecret,
      hfToken: effectiveHfToken || undefined,
      e2bApiKey: opts.newE2BApiKey?.trim() || undefined,
    });

    const health = await checkWorkerHealth(deployed.workerUrl);
    const now = new Date();
    await prisma.cloudflareDeployment.update({
      where: { userId: opts.userId },
      data: {
        encryptedApiToken: encryptSecret(effectiveApiToken),
        encryptedWorkerSecret: encryptSecret(effectiveWorkerSecret),
        encryptedHfToken: effectiveHfToken ? encryptSecret(effectiveHfToken) : "",
        hfRepo: effectiveHfRepo,
        workerUrl: deployed.workerUrl,
        deploymentVersion: deployed.version,
        buildId: deployed.buildId,
        healthStatus: health.status,
        deploymentStatus: health.status === "healthy" ? "CONNECTED" : "DEGRADED",
        lastError: health.error ?? "",
        lastDeployedAt: now,
        lastHealthCheckAt: now,
      },
    });
    return { ok: health.status === "healthy", deployment: await getDeploymentStatusPublic(opts.userId), error: health.error };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
      effectiveApiToken,
      effectiveHfToken,
    ]);
    await prisma.cloudflareDeployment.update({
      where: { userId: opts.userId },
      data: { lastError: msg, deploymentStatus: "ERROR" },
    });
    return { ok: false, deployment: await getDeploymentStatusPublic(opts.userId), error: msg };
  }
}

export async function repairUserInfrastructure(
  userId: string,
  opts?: { e2bApiKey?: string | null },
) {
  const ctx = await getDeploymentWithSecrets(userId);
  if (!ctx) {
    return {
      ok: false,
      deployment: await getDeploymentStatusPublic(userId),
      error: "No saved Cloudflare deployment to repair",
    };
  }
  return provisionCloudflareInfrastructure({
    userId,
    apiToken: ctx.apiToken,
    accountId: ctx.row.accountId,
    hfToken: ctx.hfToken || undefined,
    hfRepo: ctx.row.hfRepo || undefined,
    e2bApiKey: opts?.e2bApiKey?.trim() || undefined,
  });
}

export async function disconnectCloudflareDeployment(opts: {
  userId: string;
  deleteRemote?: boolean;
}): Promise<{ ok: boolean; cleaned: string[]; errors: string[] }> {
  const ctx = await getDeploymentWithSecrets(opts.userId);
  if (!ctx) return { ok: true, cleaned: [], errors: [] };

  let cleaned: string[] = [];
  let errors: string[] = [];

  if (opts.deleteRemote && ctx.apiToken) {
    try {
      const client = new CloudflareApiClient(ctx.apiToken, ctx.row.accountId);
      const queues = await client.listQueues().catch(() => []);
      const mainQ = queues.find((q) => q.queue_name === ctx.row.queueName);
      const dlqQ = ctx.row.dlqName ? queues.find((q) => q.queue_name === ctx.row.dlqName) : undefined;
      const res = await cleanupProvisionedResources(client, {
        createdWorkerName: ctx.row.workerName,
        createdMainQueueId: mainQ?.queue_id,
        createdDlqId: dlqQ?.queue_id,
        createdKvNamespaceId: ctx.row.kvNamespaceId,
      });
      cleaned = res.cleaned;
      errors = res.errors;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  await prisma.cloudflareDeployment.delete({ where: { userId: opts.userId } });
  return { ok: errors.length === 0, cleaned, errors };
}
