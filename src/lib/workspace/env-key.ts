export const CLOUDFLARE_CONNECTED_SENTINEL = "CLOUDFLARE_CONNECTED";
export const ENV_KEY_SENTINEL = CLOUDFLARE_CONNECTED_SENTINEL;

let _cachedConnected: boolean | null = null;
let _cachedAt = 0;

export function bustWorkspaceConnectionCache(): void {
  _cachedConnected = null;
  _cachedAt = 0;
}

/**
 * Whether the user's Cloudflare background-execution infrastructure is
 * connected. Source of truth is the BROWSER VAULT (the app server keeps no
 * deployment state — BYOK deployments run without DATABASE_URL).
 */
export async function isCloudflareInfrastructureConnected(userId?: string): Promise<boolean> {
  if (_cachedConnected !== null && Date.now() - _cachedAt < 15_000) {
    return _cachedConnected;
  }
  try {
    if (!userId) return _cachedConnected ?? false;
    const { settingsService } = await import("@/lib/services");
    const rec = await settingsService.getCloudflareDeployment(userId).catch(() => null);
    const connected = Boolean(
      rec &&
        rec.workerUrl &&
        rec.deploymentStatus !== "DISCONNECTED" &&
        rec.deploymentStatus !== "ERROR",
    );
    _cachedConnected = connected;
    _cachedAt = Date.now();
    return connected;
  } catch {
    return false;
  }
}

export async function getEffectiveWorkspaceKey(userId?: string): Promise<string | null> {
  const ok = await isCloudflareInfrastructureConnected(userId);
  return ok ? CLOUDFLARE_CONNECTED_SENTINEL : null;
}

export const getEffectiveE2BKey = getEffectiveWorkspaceKey;
export async function serverHasCloudflareConfig(userId?: string): Promise<boolean> {
  return isCloudflareInfrastructureConnected(userId);
}

let _cachedWorkerCtx: { userId: string; ctx: { workerUrl: string; workerAuthSecret: string } | undefined } | null =
  null;
let _cachedWorkerAt = 0;

/**
 * Worker context (workerUrl + signing secret) from the browser vault, for
 * stateless /api/sandbox + /api/cloudflare/jobs calls. Cached briefly so
 * per-action attachment doesn't hit Dexie on every keystroke.
 */
export async function getVaultWorkerContext(
  userId?: string,
): Promise<{ workerUrl: string; workerAuthSecret: string } | undefined> {
  try {
    if (!userId) return undefined;
    if (
      _cachedWorkerCtx &&
      _cachedWorkerCtx.userId === userId &&
      Date.now() - _cachedWorkerAt < 15_000
    ) {
      return _cachedWorkerCtx.ctx;
    }
    const { settingsService } = await import("@/lib/services");
    const rec = await settingsService.getCloudflareDeployment(userId).catch(() => null);
    const ctx =
      rec?.workerUrl && rec.workerAuthSecret
        ? { workerUrl: rec.workerUrl, workerAuthSecret: rec.workerAuthSecret }
        : undefined;
    _cachedWorkerCtx = { userId, ctx };
    _cachedWorkerAt = Date.now();
    return ctx;
  } catch {
    return undefined;
  }
}

/** Invalidate the cached worker context (after connect/disconnect). */
export function bustVaultWorkerContextCache(): void {
  _cachedWorkerCtx = null;
  _cachedWorkerAt = 0;
}
