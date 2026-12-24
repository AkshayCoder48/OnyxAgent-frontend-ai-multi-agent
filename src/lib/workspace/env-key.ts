export const CLOUDFLARE_CONNECTED_SENTINEL = "CLOUDFLARE_CONNECTED";
export const ENV_KEY_SENTINEL = CLOUDFLARE_CONNECTED_SENTINEL;

let _cachedConnected: boolean | null = null;
let _cachedAt = 0;

export function bustWorkspaceConnectionCache(): void {
  _cachedConnected = null;
  _cachedAt = 0;
}

export async function isCloudflareInfrastructureConnected(): Promise<boolean> {
  if (_cachedConnected !== null && Date.now() - _cachedAt < 15_000) {
    return _cachedConnected;
  }
  try {
    const res = await fetch("/api/cloudflare/deployment", { cache: "no-store" });
    if (!res.ok) return false;
    const data = (await res.json()) as { deployment?: { connected?: boolean; workerUrl?: string | null } };
    const connected = Boolean(data.deployment?.connected && data.deployment?.workerUrl);
    _cachedConnected = connected;
    _cachedAt = Date.now();
    return connected;
  } catch {
    return false;
  }
}

export async function getEffectiveWorkspaceKey(_userId?: string): Promise<string | null> {
  const ok = await isCloudflareInfrastructureConnected();
  return ok ? CLOUDFLARE_CONNECTED_SENTINEL : null;
}

export const getEffectiveE2BKey = getEffectiveWorkspaceKey;
export async function serverHasCloudflareConfig(): Promise<boolean> {
  return isCloudflareInfrastructureConnected();
}
