/**
 * Cloudflare deployment record — the SOURCE OF TRUTH for a user's
 * provisioned Worker/KV/Queue lives in the BROWSER VAULT (Dexie
 * user_settings, vault-encrypted), exactly like the E2B / HF keys.
 *
 * This module is deliberately client-safe (no node: imports) so the
 * settings UI, the chat execution lane and the server routes can all share
 * the same types. Every /api/cloudflare/* route is STATELESS: the client
 * sends the relevant parts of this record with each request, and the server
 * never needs DATABASE_URL — OnyxAgent is BYOK-first and many deployments
 * (including the reference Vercel install) run with no database at all.
 */

export interface CloudflareDeploymentRecord {
  accountId: string;
  /** Vault-encrypted at rest in the browser; plain in transit over TLS. */
  apiToken: string;
  /** Shared secret for signed Worker requests (vault-encrypted at rest). */
  workerAuthSecret: string;
  workerName: string;
  workerUrl: string;
  kvNamespaceId: string;
  queueName: string;
  dlqName: string;
  /** Optional HF backup token forwarded to the Worker secret store. */
  hfToken: string;
  hfRepo: string;
  deploymentVersion: string;
  buildId: string;
  deploymentStatus: string;
  healthStatus: string;
  lastError: string;
  lastDeployedAt: string | null;
  lastHealthCheckAt: string | null;
  lastSuccessfulJobAt: string | null;
}

/** View of the record the UI renders (no secrets). */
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

export const DISCONNECTED_DEPLOYMENT_VIEW: PublicDeploymentView = {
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

export function toPublicDeploymentView(
  rec: CloudflareDeploymentRecord | null | undefined,
): PublicDeploymentView {
  if (!rec) return { ...DISCONNECTED_DEPLOYMENT_VIEW };
  return {
    connected: rec.deploymentStatus === "CONNECTED",
    id: rec.workerName,
    accountId: rec.accountId,
    workerName: rec.workerName,
    workerUrl: rec.workerUrl,
    kvNamespaceId: rec.kvNamespaceId,
    queueName: rec.queueName,
    dlqName: rec.dlqName || null,
    deploymentVersion: rec.deploymentVersion || null,
    buildId: rec.buildId || null,
    deploymentStatus: rec.deploymentStatus,
    healthStatus: rec.healthStatus,
    hfConfigured: Boolean(rec.hfToken),
    hfRepo: rec.hfRepo || null,
    lastError: rec.lastError || null,
    lastDeployedAt: rec.lastDeployedAt || null,
    lastHealthCheckAt: rec.lastHealthCheckAt || null,
    lastSuccessfulJobAt: rec.lastSuccessfulJobAt || null,
  };
}

/**
 * Server-side validation for record payloads arriving in request bodies.
 * Returns null (with a reason) when a required field is missing so routes
 * can answer 400 with a precise message instead of crashing deep in the
 * Cloudflare client.
 */
export function parseDeploymentRecord(
  body: Record<string, unknown> | null | undefined,
): { rec: CloudflareDeploymentRecord; missing: string[] } {
  const missing: string[] = [];
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const rec: CloudflareDeploymentRecord = {
    accountId: str(body?.accountId),
    apiToken: str(body?.apiToken),
    workerAuthSecret: str(body?.workerAuthSecret),
    workerName: str(body?.workerName),
    workerUrl: str(body?.workerUrl),
    kvNamespaceId: str(body?.kvNamespaceId),
    queueName: str(body?.queueName),
    dlqName: str(body?.dlqName),
    hfToken: str(body?.hfToken),
    hfRepo: str(body?.hfRepo),
    deploymentVersion: str(body?.deploymentVersion) || "1.0.0",
    buildId: str(body?.buildId),
    deploymentStatus: str(body?.deploymentStatus) || "CONNECTED",
    healthStatus: str(body?.healthStatus) || "unknown",
    lastError: str(body?.lastError),
    lastDeployedAt: (body?.lastDeployedAt as string | undefined) ?? null,
    lastHealthCheckAt: (body?.lastHealthCheckAt as string | undefined) ?? null,
    lastSuccessfulJobAt: (body?.lastSuccessfulJobAt as string | undefined) ?? null,
  };
  for (const key of [
    "accountId",
    "apiToken",
    "workerAuthSecret",
    "workerName",
    "workerUrl",
    "kvNamespaceId",
    "queueName",
  ] as const) {
    if (!rec[key]) missing.push(key);
  }
  return { rec, missing };
}

/**
 * Minimal context the jobs/execution routes need to reach the user's
 * Worker. Extracted from the vault record the client sends with each job
 * request — the server keeps no deployment state.
 */
export interface WorkerDeploymentContext {
  workerUrl: string;
  workerAuthSecret: string;
}

export function parseWorkerContext(
  body: Record<string, unknown> | null | undefined,
): WorkerDeploymentContext | null {
  const workerUrl = typeof body?.workerUrl === "string" ? body.workerUrl.trim() : "";
  const workerAuthSecret =
    typeof body?.workerAuthSecret === "string" ? body.workerAuthSecret.trim() : "";
  if (!workerUrl || !workerAuthSecret) return null;
  return { workerUrl, workerAuthSecret };
}

/** The per-user Cloudflare resource names (and preserved secrets) a
 *  re-provision reuses so resources upgrade in place. */
export interface ExistingResourceNames {
  workerName?: string;
  queueName?: string;
  dlqName?: string;
  hfRepo?: string;
  hfToken?: string;
  workerAuthSecret?: string;
  lastSuccessfulJobAt?: string | null;
}
