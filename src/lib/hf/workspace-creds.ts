"use client";

/**
 * HF workspace credential resolution (BYOK — Workspace Persistence PRD §5).
 *
 * The Hugging Face token lives in the encrypted vault (settingsService,
 * `extra.hf_token_encrypted`); the dataset repo id is either the user's
 * explicit `hf_repo` setting or the default `<username>/onyxagent-workspace`
 * (created private on first use). Both are resolved at CALL time — never
 * stored in localStorage plaintext, never sent through the sandbox/LLM.
 *
 * LEGACY REPO ADOPTION (user report 2026-12-19: "showing 0 snapshot even i
 * have 6 snapshot"): the DEPLOYED OnyxAgent engine (workspace-backup.ts,
 * "blobs-v2" layout) writes snapshots to `<username>/onyx-agent-workspaces`
 * (plural). When no explicit repo is configured, resolution now probes the
 * LEGACY name first — if it exists WITH snapshot content, it is adopted
 * (and cached) so the user's existing snapshots appear. A cached default
 * with real content always wins; an empty cached default defers to the
 * legacy probe.
 */

import {
  HfHubClient,
  HF_DEFAULT_REPO_NAME,
  HF_LEGACY_REPO_NAME,
  HfHubError,
} from "./hub-client";

const DEFAULT_REPO_CACHE_KEY = "onyx:hf:default-repo";
const REPO_VERIFIED_KEY = "onyx:hf:repo-verified";

export interface ResolvedHfWorkspace {
  hf: HfHubClient;
  repoId: string;
}

/** Does this repo exist AND hold snapshot content (v1 pointer, v1
 *  checkpoints record, or a v2 `workspaces/` tree)? Never throws — a
 *  probe failure reads as "no content". */
async function repoHasSnapshotContent(token: string, repoId: string): Promise<boolean> {
  const client = new HfHubClient(token, repoId);
  try {
    if (!(await client.repoExists())) return false;
  } catch {
    return false;
  }
  try {
    // v1 layout: root pointer record.
    if (await client.getJson("pointer.json")) return true;
  } catch {
    /* probe */
  }
  try {
    // v2 layout (deployed engine): any workspaces/ tree.
    const tree = await client.listTree("workspaces");
    if (tree.length > 0) return true;
  } catch {
    /* probe */
  }
  return false;
}

/**
 * Resolve the HF client + repo for the user's workspace snapshots.
 * Returns null when the user has not configured an HF token yet.
 * Throws HfHubError on a broken token / unreachable repo — callers surface it.
 *
 * PERFORMANCE: pushes fire on every finished AI job, so the cached default
 * repo is resolved with at most ONE repo-existence call — the legacy
 * content probes run only during first-time adoption, never per push (the
 * v1 behavior burned 3 extra round-trips on every auto-persist).
 */
export async function resolveHfWorkspace(userId: string): Promise<ResolvedHfWorkspace | null> {
  const { settingsService } = await import("@/lib/services");
  const token = await settingsService.getDecryptedHfToken(userId);
  if (!token) return null;

  const settings = await settingsService.get(userId);
  let repoId = (settings.hf_repo ?? "").trim();
  if (repoId) {
    const hf = new HfHubClient(token, repoId);
    if (window.localStorage.getItem(REPO_VERIFIED_KEY) !== repoId) {
      if (!(await hf.repoExists())) {
        throw new HfHubError(
          `Dataset repo ${repoId} does not exist — create it in Hugging Face, or clear the Workspace repo setting in Settings → API Keys.`,
        );
      }
      window.localStorage.setItem(REPO_VERIFIED_KEY, repoId);
    }
    return { hf, repoId };
  }

  const cached = window.localStorage.getItem(DEFAULT_REPO_CACHE_KEY);
  const verified = window.localStorage.getItem(REPO_VERIFIED_KEY);
  if (cached && verified === cached) {
    // Previously VERIFIED repo (legacy or canonical) — zero probes per
    // push. A deleted repo surfaces as a push error, which the settings
    // "Test connection" / clearHfRepoCaches path recovers from.
    return { hf: new HfHubClient(token, cached), repoId: cached };
  }

  // Derive the owner's username (needed to build candidate repo ids).
  const me = await new HfHubClient(token, "none/none").whoami();
  const canonical = `${me.name}/${HF_DEFAULT_REPO_NAME}`;
  const legacy = `${me.name}/${HF_LEGACY_REPO_NAME}`;

  // LEGACY ADOPTION: the deployed engine's repo (blobs-v2 layout) wins
  // when it carries real snapshots — the user's existing data shows up.
  if (legacy !== cached && (await repoHasSnapshotContent(token, legacy))) {
    window.localStorage.setItem(DEFAULT_REPO_CACHE_KEY, legacy);
    window.localStorage.setItem(REPO_VERIFIED_KEY, legacy);
    return { hf: new HfHubClient(token, legacy), repoId: legacy };
  }
  if (cached && (await new HfHubClient(token, cached).repoExists())) {
    // Cached but empty (freshly created, no snapshots yet) — keep it.
    window.localStorage.setItem(REPO_VERIFIED_KEY, cached);
    return { hf: new HfHubClient(token, cached), repoId: cached };
  }

  // First use: create the canonical private dataset.
  repoId = canonical;
  const hf = new HfHubClient(token, repoId);
  await hf.ensureRepo(HF_DEFAULT_REPO_NAME);
  window.localStorage.setItem(DEFAULT_REPO_CACHE_KEY, repoId);
  window.localStorage.setItem(REPO_VERIFIED_KEY, repoId);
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
