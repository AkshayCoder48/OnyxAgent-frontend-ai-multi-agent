/**
 * VPS CONFIG (client) — resolve + persist the VPS Runner connection for
 * the send path and the settings UI (Multi-Runner PRD §2/§11/§12).
 *
 * The SSH credentials live vault-encrypted in Dexie (`settingsService`,
 * `extra.vps_ssh_encrypted`) — never in localStorage, never in a plain
 * store. The non-secret mirror (masked host, runner status…) lives in the
 * runner store for instant paint. API calls re-submit the credentials via
 * the x-vps-auth header (BYOK — the server never persists them).
 */

import { settingsService } from "@/lib/services";
import type {
  RunnerMode,
  VpsConnectionInfo,
  VpsStoredConfig,
} from "@/lib/runner/types";
import { useRunnerStore } from "@/stores/runner-store";

/** base64(JSON bag) for the x-vps-auth header — browser-safe. */
export function encodeVpsAuth(stored: VpsStoredConfig): string {
  const bag = {
    config: stored,
    pinnedFingerprint: stored.hostFingerprint,
    info: stored.info,
  };
  const json = JSON.stringify(bag);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

/** Load the stored config (vault-decrypted). Null = browser runner. */
export async function getVpsStoredConfig(userId: string): Promise<VpsStoredConfig | null> {
  try {
    return await settingsService.getDecryptedVpsSshConfig(userId);
  } catch {
    return null;
  }
}

/** Persist (or clear) the stored config + update the UI mirror. */
export async function setVpsStoredConfig(
  userId: string,
  stored: VpsStoredConfig | null,
): Promise<void> {
  await settingsService.setVpsSshConfig(userId, stored);
  useRunnerStore.getState().setVpsConnection(stored?.info ?? null);
}

/**
 * The send-path gate: is the VPS runner selected AND usable right now?
 * Returns the stored config when the turn should execute on the VPS.
 */
export async function resolveVpsForTurn(userId: string): Promise<{
  stored: VpsStoredConfig | null;
  fallbackReason?: string;
}> {
  const mode = useRunnerStore.getState().mode;
  if (mode !== "vps") return { stored: null };
  const stored = await getVpsStoredConfig(userId);
  if (!stored) {
    return { stored: null, fallbackReason: "not_connected" };
  }
  return { stored };
}

/** Quick health probe used by the settings dashboard + the runner chip. */
export async function probeVpsHealth(
  stored: VpsStoredConfig,
): Promise<{
  ok: boolean;
  version?: string;
  uptimeSeconds?: number;
  supervised?: boolean;
  jobs?: { running: number; queued: number; completed: number; failed: number };
  error?: string;
}> {
  try {
    const res = await fetch("/api/runner/health", {
      headers: { "x-vps-auth": encodeVpsAuth(stored) },
      cache: "no-store",
    });
    const body = (await res.json()) as {
      ok: boolean;
      runner?: { version: string; uptimeSeconds: number; supervised: boolean; jobs: never };
      error?: string;
    };
    if (!body.ok) return { ok: false, error: body.error ?? "unreachable" };
    return {
      ok: true,
      version: body.runner?.version,
      uptimeSeconds: body.runner?.uptimeSeconds,
      supervised: body.runner?.supervised,
      jobs: body.runner?.jobs,
    };
  } catch {
    return { ok: false, error: "The health check could not reach the VPS." };
  }
}

export function runnerLabel(mode: RunnerMode, connected: VpsConnectionInfo | null): string {
  if (mode === "browser") return "Browser Runner";
  return connected?.runnerStatus === "connected" ? "VPS Runner · Connected" : "VPS Runner";
}
