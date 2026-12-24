import { prisma } from "@/lib/prisma/client";

export interface WorkerHealthResult {
  reachable: boolean;
  status: "healthy" | "degraded" | "unreachable";
  kvConnected: boolean;
  queueConnected: boolean;
  hfConfigured: boolean;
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
        version: "unknown",
        buildId: "unknown",
        error: `Worker /health returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as {
      ok?: boolean;
      success?: boolean;
      status?: string;
      bindings?: { kv?: boolean; queue?: boolean; hfConfigured?: boolean };
      version?: string;
      buildId?: string;
    };
    const kvConnected = Boolean(body.bindings?.kv);
    const queueConnected = Boolean(body.bindings?.queue);
    const hfConfigured = Boolean(body.bindings?.hfConfigured);
    const healthy = Boolean((body.ok ?? body.success) && kvConnected && queueConnected);

    return {
      reachable: true,
      status: healthy ? "healthy" : "degraded",
      kvConnected,
      queueConnected,
      hfConfigured,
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
      version: "unknown",
      buildId: "unknown",
      error: err instanceof Error ? err.message : "Health probe failed",
    };
  }
}

export async function refreshDeploymentHealth(userId: string): Promise<WorkerHealthResult | null> {
  const row = await prisma.cloudflareDeployment.findUnique({ where: { userId } });
  if (!row || !row.workerUrl) return null;

  const health = await checkWorkerHealth(row.workerUrl);
  await prisma.cloudflareDeployment.update({
    where: { userId },
    data: {
      healthStatus: health.status,
      lastHealthCheckAt: new Date(),
      deploymentStatus:
        health.status === "healthy"
          ? "CONNECTED"
          : row.deploymentStatus === "DISCONNECTED"
            ? "DISCONNECTED"
            : "DEGRADED",
      lastError: health.error ?? "",
    },
  });
  return health;
}
