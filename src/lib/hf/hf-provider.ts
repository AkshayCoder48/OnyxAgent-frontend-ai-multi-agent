"use client";

/**
 * HF PROVIDER STATE — the single source of truth for "is the Hugging Face
 * workspace persistence configured?" (MASTER PRD Part 11 — the key-sync fix).
 *
 * THE BUG: Settings and the Checkpoints sidebar read the configuration
 * through TWO DIFFERENT paths. Settings checked token PRESENCE
 * (`hf_token_present: !!extra.hf_token_encrypted` — never decrypts), while
 * Checkpoints needed a successful DECRYPTION + repo resolution
 * (`resolveHfWorkspace`), and swallowed EVERY failure with
 * `.catch(() => null)` — so a locked vault, a network outage, or a
 * transient HF 500 all rendered as "not configured" in Checkpoints while
 * Settings happily showed "configured". The panel also cached the null
 * forever, so saving the key in Settings afterwards changed nothing.
 *
 * THE FIX (§16.1–§16.3): both surfaces derive from THIS module. Provider
 * states are explicit — a NETWORK FAILURE is never a missing key:
 *
 *   not_configured  — no token stored.
 *   configured      — token stored + decrypts, not yet validated.
 *   validating      — a check is in flight.
 *   invalid         — the token was REJECTED (401/403), or the stored
 *                     token can no longer be decrypted (locked vault).
 *   connection_error— HF could not be reached (network/5xx/429) — the key
 *                     still exists; retrying may succeed.
 *   ready           — token + repo resolved; snapshots can run.
 *
 * After a key is saved, `invalidateHfProvider()` drops the cached state
 * and notifies every subscriber, so an already-mounted Checkpoints panel
 * refreshes immediately (§16.3: persist → update state → invalidate stale
 * caches → refresh status → update the sidebar).
 *
 * The token itself NEVER leaves this module's resolution path — states and
 * reasons only, never the credential in UI or logs.
 */

import type { HfHubClient } from "./hub-client";

export type HfProviderStatus =
  | "not_configured"
  | "configured"
  | "validating"
  | "invalid"
  | "connection_error"
  | "ready";

export interface HfProviderState {
  status: HfProviderStatus;
  /** Human-readable explanation for invalid/connection_error states. */
  reason?: string;
  /** The resolved snapshot repo id (ready state). */
  repoId?: string;
  /** When this state was derived (ms epoch). */
  checkedAt: number;
}

/** The resolved workspace client (shape of resolveHfWorkspace's result). */
export interface ResolvedHfWorkspace {
  hf: HfHubClient;
  repoId: string;
}

const listeners = new Set<() => void>();
const cache = new Map<string, HfProviderState>();
const inflight = new Map<string, Promise<HfProviderState>>();

function publish(): void {
  for (const l of listeners) l();
}

/** Subscribe to provider-state changes; returns an unsubscribe. */
export function subscribeHfProvider(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The cached state for a user (no re-resolution). */
export function peekHfProviderState(userId: string): HfProviderState | null {
  return cache.get(userId) ?? null;
}

/**
 * Invalidate cached provider state (after a key save/clear, a repo change,
 * or a manual retry). Notifies every subscriber — mounted Checkpoints
 * panels re-resolve and update.
 */
export function invalidateHfProvider(): void {
  cache.clear();
  publish();
}

/** Classify a resolution failure into the PRD's provider states. */
function classifyFailure(e: unknown): HfProviderState {
  const now = Date.now();
  const message = e instanceof Error ? e.message : "Unknown error";
  const status = (e as { status?: number } | null)?.status;
  if (typeof status === "number" && (status === 401 || status === 403)) {
    // The token was REJECTED by Hugging Face — a real invalid key.
    return { status: "invalid", reason: `Hugging Face rejected the token (${status})`, checkedAt: now };
  }
  if (
    typeof status === "number" &&
    (status === 429 || status >= 500)
  ) {
    // Rate limited / server-side outage — the key still exists.
    return { status: "connection_error", reason: message, checkedAt: now };
  }
  if (e instanceof TypeError || /fetch|network|Failed to fetch/i.test(message)) {
    // Offline / DNS / connection refused — never "not configured".
    return { status: "connection_error", reason: "Could not reach Hugging Face", checkedAt: now };
  }
  if (/decrypt|vault/i.test(message)) {
    // The stored token cannot be decrypted (vault locked) — the key EXISTS.
    return {
      status: "invalid",
      reason: "The stored token could not be decrypted — unlock the vault (Settings → Security) and retry",
      checkedAt: now,
    };
  }
  if (e instanceof Error && e.name === "HfHubError") {
    return { status: "connection_error", reason: message, checkedAt: now };
  }
  return { status: "connection_error", reason: message, checkedAt: now };
}

/**
 * Derive the provider state for a user (cached until invalidated). Reads
 * the SAME authoritative configuration Settings writes (the encrypted
 * vault + repo setting) and classifies every failure explicitly.
 */
export async function getHfProviderState(userId: string): Promise<HfProviderState> {
  const cached = cache.get(userId);
  if (cached) return cached;
  const running = inflight.get(userId);
  if (running) return running;

  const task = (async (): Promise<HfProviderState> => {
    const now = Date.now();
    if (!userId) return { status: "not_configured", checkedAt: now };
    try {
      const { settingsService } = await import("@/lib/services");
      // 1) PRESENCE — the same field Settings shows ("configured").
      const settings = await settingsService.get(userId);
      if (!settings?.hf_token_present) {
        return { status: "not_configured", checkedAt: now };
      }
      // 2) DECRYPTION — a present token that cannot decrypt (locked
      //    vault) is surfaced as invalid WITH A REASON — never silently
      //    mislabeled "not configured".
      const token = await settingsService.getDecryptedHfToken(userId);
      if (!token) {
        return {
          status: "invalid",
          reason: "The stored token could not be decrypted — unlock the vault (Settings → Security) and retry",
          checkedAt: Date.now(),
        };
      }
      // 3) RESOLUTION — whoami + repo. Failures are classified: network
      //    errors NEVER read as a missing key.
      const { resolveHfWorkspace } = await import("./workspace-creds");
      const resolved = await resolveHfWorkspace(userId);
      if (!resolved) {
        return { status: "not_configured", checkedAt: Date.now() };
      }
      return { status: "ready", repoId: resolved.repoId, checkedAt: Date.now() };
    } catch (e) {
      return classifyFailure(e);
    } finally {
      inflight.delete(userId);
    }
  })();

  inflight.set(userId, task);
  const state = await task;
  cache.set(userId, state);
  publish();
  return state;
}
