/**
 * BYOK workspace-persistence credentials (Settings → API Keys →
 * Hugging Face) — the client side of the pair with the server's
 * request-scoped `runWithBackupCreds` (workspace-backup.ts).
 *
 * The HF token is stored ENCRYPTED in the user's browser vault
 * (extra.hf_backup_token_encrypted); the repo name is not secret and
 * lives in extra.hf_backup_repo. Every /api/sandbox request carries
 * them (hfToken/hfRepo body fields), the server prefers them over its
 * env vars, and they are never logged on either side.
 *
 * Caching: one vault decrypt per TTL window (30s) — the hot tool-call
 * path adds a map lookup, not cryptography. bustBackupCredsCache() is
 * called by the Settings UI right after Save/Clear so the next request
 * picks the new values up immediately.
 */

export interface BackupCreds {
  hfToken?: string;
  hfRepo?: string;
}

interface CachedCreds extends BackupCreds {
  fetchedAt: number;
}

const TTL_MS = 30_000;
let cached: CachedCreds | null = null;
let inflight: Promise<BackupCreds> | null = null;

export async function getBackupCreds(): Promise<BackupCreds> {
  if (typeof window === "undefined") return {};
  if (cached && Date.now() - cached.fetchedAt < TTL_MS) {
    const { fetchedAt: _ignored, ...creds } = cached;
    return creds;
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const { useAuthStore } = await import("@/stores");
      const userId = useAuthStore.getState().user?.id;
      if (!userId) {
        cached = { fetchedAt: Date.now() };
        return {};
      }
      const { settingsService } = await import("@/lib/services");
      const [token, repo] = await Promise.all([
        settingsService.getDecryptedHfBackupToken(userId).catch(() => null),
        settingsService.getHfBackupRepo(userId).catch(() => null),
      ]);
      const creds: BackupCreds = {};
      if (token) creds.hfToken = token;
      if (repo) creds.hfRepo = repo;
      cached = { ...creds, fetchedAt: Date.now() };
      return creds;
    } catch {
      // No vault / signed out — the server falls back to its env vars.
      cached = { fetchedAt: Date.now() };
      return {};
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export function bustBackupCredsCache(): void {
  cached = null;
}
