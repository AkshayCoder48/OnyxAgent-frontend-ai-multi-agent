import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma/client";
import { ensureCloudflareSchema } from "@/lib/prisma/ensure-cloudflare-schema";
import { decryptSecret, signWorkerRequestHeaders } from "./secret-manager";

export interface PublicDeploymentView {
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
  hfRepo: string | null;
  lastError: string | null;
  lastDeployedAt: string | null;
  lastHealthCheckAt: string | null;
  lastSuccessfulJobAt: string | null;
}

export function generateResourceIds(userId: string) {
  const shortHash = createHash("sha256")
    .update(`onyx-cf:${userId}`)
    .digest("hex")
    .slice(0, 6);
  return {
    deploymentTag: `onyx-user-${shortHash}`,
    workerName: `onyx-agent-${shortHash}`,
    kvTitle: `onyx-state-${shortHash}`,
    queueName: `onyx-jobs-${shortHash}`,
    dlqName: `onyx-dlq-${shortHash}`,
  };
}

export async function getDeploymentStatusPublic(userId: string): Promise<PublicDeploymentView> {
  await ensureCloudflareSchema();
  const row = await prisma.cloudflareDeployment.findUnique({ where: { userId } });
  if (!row) {
    return {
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
      deploymentStatus: "DISCONNECTED",
      healthStatus: "unknown",
      hfConfigured: false,
      hfRepo: null,
      lastError: null,
      lastDeployedAt: null,
      lastHealthCheckAt: null,
      lastSuccessfulJobAt: null,
    };
  }

  return {
    connected: row.deploymentStatus === "CONNECTED",
    id: row.id,
    accountId: row.accountId,
    workerName: row.workerName,
    workerUrl: row.workerUrl,
    kvNamespaceId: row.kvNamespaceId,
    queueName: row.queueName,
    dlqName: row.dlqName || null,
    deploymentVersion: row.deploymentVersion,
    buildId: row.buildId || null,
    deploymentStatus: row.deploymentStatus,
    healthStatus: row.healthStatus,
    hfConfigured: Boolean(row.encryptedHfToken),
    hfRepo: row.hfRepo || null,
    lastError: row.lastError || null,
    lastDeployedAt: row.lastDeployedAt ? row.lastDeployedAt.toISOString() : null,
    lastHealthCheckAt: row.lastHealthCheckAt ? row.lastHealthCheckAt.toISOString() : null,
    lastSuccessfulJobAt: row.lastSuccessfulJobAt ? row.lastSuccessfulJobAt.toISOString() : null,
  };
}

export async function getDeploymentWithSecrets(userId: string) {
  await ensureCloudflareSchema();
  const row = await prisma.cloudflareDeployment.findUnique({ where: { userId } });
  if (!row) return null;
  return {
    row,
    apiToken: decryptSecret(row.encryptedApiToken),
    workerAuthSecret: decryptSecret(row.encryptedWorkerSecret),
    hfToken: row.encryptedHfToken ? decryptSecret(row.encryptedHfToken) : "",
  };
}

export async function callWorkerSigned(
  workerUrl: string,
  workerAuthSecret: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const cleanUrl = workerUrl.replace(/\/+$/, "");
  const pathname = path.startsWith("/") ? path.split("?")[0]! : `/${path.split("?")[0]!}`;
  const method = (init.method ?? "GET").toUpperCase();
  const signedHeaders = signWorkerRequestHeaders(workerAuthSecret, method, pathname);

  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(signedHeaders)) {
    headers.set(k, v);
  }
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  return fetch(`${cleanUrl}${path}`, {
    ...init,
    method,
    headers,
    signal: init.signal ?? AbortSignal.timeout(25_000),
  });
}
