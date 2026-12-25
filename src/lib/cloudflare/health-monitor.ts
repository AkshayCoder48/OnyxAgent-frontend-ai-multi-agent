import {
  type CloudflareDeploymentRecord,
  type PublicDeploymentView,
  toPublicDeploymentView,
} from "./deployment-record";

export interface WorkerHealthResult {
  reachable: boolean;
  status: "healthy" | "degraded" | "unreachable";
  kvConnected: boolean;
  queueConnected: boolean;
  hfConfigured: boolean;
  /** Live truth from the Worker's /health — whether its E2B_API_KEY secret
   *  is bound (follow-up PRD: independent status display per layer). */
  e2bConfigured: boolean;
  version: string;
  buildId: string;
  error?: string;
}

export async function checkWorkerHealth(workerUrl: string): Promise<WorkerHealthResult> {
  const cleanUrl = workerUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${cleanUrl}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return {
        reachable: false,
        status: "unreachable",
        kvConnected: false,
        queueConnected: false,
        hfConfigured: false,
        e2bConfigured: false,
        version: "unknown",
        buildId: "unknown",
        error: `Worker /health returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as {
      ok?: boolean;
      success?: boolean;
      status?: string;
      bindings?: { kv?: boolean; queue?: boolean; hfConfigured?: boolean; e2bConfigured?: boolean };
      version?: string;
      buildId?: string;
    };
    const kvConnected = Boolean(body.bindings?.kv);
    const queueConnected = Boolean(body.bindings?.queue);
    const hfConfigured = Boolean(body.bindings?.hfConfigured);
    const e2bConfigured = Boolean(body.bindings?.e2bConfigured);
    const healthy = Boolean((body.ok ?? body.success) && kvConnected && queueConnected);

    return {
      reachable: true,
      status: healthy ? "healthy" : "degraded",
      kvConnected,
      queueConnected,
      hfConfigured,
      e2bConfigured,
      version: body.version || "1.0.0",
      buildId: body.buildId || "dev",
    };
  } catch (err) {
    return {
      reachable: false,
      status: "unreachable",
      kvConnected: false,
      queueConnected: false,
      hfConfigured: false,
      e2bConfigured: false,
      version: "unknown",
      buildId: "unknown",
      error: err instanceof Error ? err.message : "Health probe failed",
    };
  }
}

/**
 * Health probe with warm-up retries. A freshly enabled workers.dev URL
 * answers HTTP 404 for a few seconds after `Enable Worker URL` — a single
 * probe right after deploy raced that window and failed provisioning with
 * "Worker /health returned HTTP 404" even though the Worker was fine.
 * Retry on a short ladder (~1.5s → 2.5s → 4s, capped 4s) for up to ~25s.
 */
export async function checkWorkerHealthWithRetry(
  workerUrl: string,
  maxAttempts = 8,
): Promise<WorkerHealthResult> {
  let health = await checkWorkerHealth(workerUrl);
  for (let attempt = 1; !health.reachable && attempt < maxAttempts; attempt++) {
    await new Promise((r) => setTimeout(r, Math.min(1500 + attempt * 1000, 4000)));
    health = await checkWorkerHealth(workerUrl);
  }
  return health;
}

/**
 * Live health probe of the user's Worker. STATELESS: takes the vault record
 * the client sent, returns the fresh health plus the record/view updates for
 * the caller to persist browser-side — no server-side database involved.
 */
export async function refreshDeploymentHealth(
  record: CloudflareDeploymentRecord | null,
): Promise<{
  health: WorkerHealthResult | null;
  record: CloudflareDeploymentRecord | null;
  deployment: PublicDeploymentView;
}> {
  if (!record || !record.workerUrl) {
    return { health: null, record: null, deployment: toPublicDeploymentView(null) };
  }

  const health = await checkWorkerHealth(record.workerUrl);
  const updated: CloudflareDeploymentRecord = {
    ...record,
    healthStatus: health.status,
    lastHealthCheckAt: new Date().toISOString(),
    deploymentStatus:
      health.status === "healthy"
        ? "CONNECTED"
        : record.deploymentStatus === "DISCONNECTED"
          ? "DISCONNECTED"
          : "DEGRADED",
    lastError: health.error ?? "",
  };
  return { health, record: updated, deployment: toPublicDeploymentView(updated) };
}
