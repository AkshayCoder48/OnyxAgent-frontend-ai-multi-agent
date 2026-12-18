"use client";

/**
 * HF workspace credential resolution (BYOK — Workspace Persistence PRD §5).
 *
 * The Hugging Face token lives in the encrypted vault (settingsService,
 * `extra.hf_token_encrypted`); the dataset repo id is either the user's
 * explicit `hf_repo` setting or the default `<username>/onyxagent-workspace`
 * (created private on first use). Both are resolved at CALL time — never
 * stored in localStorage plaintext, never sent through the sandbox/LLM.
 */

import { HfHubClient, HF_DEFAULT_REPO_NAME, HfHubError } from "./hub-client";

const DEFAULT_REPO_CACHE_KEY = "onyx:hf:default-repo";
const REPO_VERIFIED_KEY = "onyx:hf:repo-verified";

export interface ResolvedHfWorkspace {
  hf: HfHubClient;
  repoId: string;
}

/**
 * Resolve the HF client + repo for the user's workspace snapshots.
 * Returns null when the user has not configured an HF token yet.
 * Throws HfHubError on a broken token / unreachable repo — callers surface it.
 */
export async function resolveHfWorkspace(userId: string): Promise<ResolvedHfWorkspace | null> {
  const { settingsService } = await import("@/lib/services");
  const token = await settingsService.getDecryptedHfToken(userId);
  if (!token) return null;

  const settings = await settingsService.get(userId);
  let repoId = (settings.hf_repo ?? "").trim();
  if (!repoId) {
    const cached = window.localStorage.getItem(DEFAULT_REPO_CACHE_KEY);
    if (cached) {
      repoId = cached;
    } else {
      // First use: derive the default repo from the token owner and create
      // it (private) if it does not exist yet.
      const me = await new HfHubClient(token, "none/none").whoami();
      repoId = `${me.name}/${HF_DEFAULT_REPO_NAME}`;
      const hf = new HfHubClient(token, repoId);
      await hf.ensureRepo(HF_DEFAULT_REPO_NAME);
      window.localStorage.setItem(DEFAULT_REPO_CACHE_KEY, repoId);
    }
  }

  const hf = new HfHubClient(token, repoId);
  // One-time (per repo) existence check, cached — keeps pushes fast while
  // still failing loudly if the repo was deleted out from under us.
  if (window.localStorage.getItem(REPO_VERIFIED_KEY) !== repoId) {
    if (!(await hf.repoExists())) {
      if (repoId === window.localStorage.getItem(DEFAULT_REPO_CACHE_KEY)) {
        // The cached default was deleted — recreate it transparently.
        await hf.ensureRepo(HF_DEFAULT_REPO_NAME);
      } else {
        throw new HfHubError(
          `Dataset repo ${repoId} does not exist — create it in Hugging Face, or clear the Workspace repo setting in Settings → API Keys.`,
        );
      }
    }
    window.localStorage.setItem(REPO_VERIFIED_KEY, repoId);
  }
  return { hf, repoId };
}

/** Drop the repo caches (settings "Test connection" + error recovery). */
export function clearHfRepoCaches(): void {
  window.localStorage.removeItem(DEFAULT_REPO_CACHE_KEY);
  window.localStorage.removeItem(REPO_VERIFIED_KEY);
}

/** Stamp the "last successful push" timestamp shown in the settings UI. */
export async function stampHfLastPushed(userId: string): Promise<void> {
  try {
    const { settingsService } = await import("@/lib/services");
    await settingsService.update(userId, { hf_last_pushed: new Date().toISOString() });
  } catch {
    /* display-only field */
  }
}
