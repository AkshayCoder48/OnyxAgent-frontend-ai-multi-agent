/**
 * VPS CONNECTION REGISTRY — the server-side singleton that caches
 * authenticated SSH connections and their runner tunnels (Multi-Runner PRD
 * §13 "Execution router" backend half).
 *
 * The Next.js server can be recycled at any moment; the registry is a
 * best-effort cache ONLY. All state is re-derivable from the client's
 * per-call SSH config:
 *   • connection  — ssh2 Client keyed by connectionId (host|port|user|auth)
 *   • runner env — { port, token } read from ~/.onyx-runner/runner.env
 *                  over SSH, cached per connectionId
 *   • tunnel     — a local 127.0.0.1 port forwarding to the daemon on the
 *                  VPS, cached per connectionId
 *
 * No secrets are ever logged. The SSH config itself never leaves memory.
 * Server-only (runtime = "nodejs").
 */

import type { Client } from "ssh2";
import type { VpsSshConfig } from "@/lib/runner/types";
import { connectSsh, connectionIdFor, sshExec } from "./ssh-manager";

export { connectionIdFor } from "./ssh-manager";

interface RegistryEntry {
  connectionId: string;
  client: Client | null;
  connecting: Promise<Client> | null;
  /** fingerprint pinned at the first successful connect for this entry. */
  fingerprint: string;
  runnerEnv: { port: number; token: string } | null;
  tunnel: { localPort: number; close: () => void } | null;
  lastUsed: number;
}

interface RegistryState {
  entries: Map<string, RegistryEntry>;
}

const scope = globalThis as typeof globalThis & {
  __onyxVpsRegistry?: RegistryState;
};

function state(): RegistryState {
  scope.__onyxVpsRegistry ??= { entries: new Map() };
  return scope.__onyxVpsRegistry;
}

function entry(connectionId: string): RegistryEntry {
  const s = state();
  let e = s.entries.get(connectionId);
  if (!e) {
    e = {
      connectionId,
      client: null,
      connecting: null,
      fingerprint: "",
      runnerEnv: null,
      tunnel: null,
      lastUsed: Date.now(),
    };
    s.entries.set(connectionId, e);
  }
  return e;
}

function isAlive(client: Client | null): boolean {
  return !!client;
}

/** Get (or lazily open) an authenticated SSH connection for a config. */
export async function ensureConnection(
  config: VpsSshConfig,
  pinnedFingerprint?: string,
): Promise<{ client: Client; connectionId: string; fingerprint: string }> {
  const connectionId = connectionIdFor(config);
  const e = entry(connectionId);
  e.lastUsed = Date.now();
  if (isAlive(e.client)) {
    return { client: e.client as Client, connectionId, fingerprint: e.fingerprint };
  }
  if (e.connecting) {
    const client = await e.connecting;
    return { client, connectionId, fingerprint: e.fingerprint };
  }
  e.connecting = (async () => {
    // If the registry knows a fingerprint from this server-process's
    // lifetime, enforce it; otherwise trust the caller's pin (TOFU).
    const pin = e.fingerprint || pinnedFingerprint;
    const { client, fingerprint } = await connectSsh(config, {
      pinnedFingerprint: pin,
    });
    e.client = client;
    e.fingerprint = fingerprint;
    e.runnerEnv = null;
    e.tunnel = null;
    client.once("close", () => {
      e.client = null;
      e.connecting = null;
      e.runnerEnv = null;
      if (e.tunnel) {
        try {
          e.tunnel.close();
        } catch {
          /* already closed */
        }
        e.tunnel = null;
      }
    });
    client.once("error", () => {
      /* close handler above resets the entry */
    });
    return client;
  })();
  try {
    const client = await e.connecting;
    return { client, connectionId, fingerprint: e.fingerprint };
  } finally {
    e.connecting = null;
  }
}

/** Close + drop a cached connection (Disconnect VPS / credential
 *  revocation). Stopping the daemon itself is a separate explicit action. */
export function closeConnection(connectionId: string): void {
  const e = state().entries.get(connectionId);
  if (!e) return;
  if (e.tunnel) {
    try {
      e.tunnel.close();
    } catch {
      /* ignore */
    }
    e.tunnel = null;
  }
  try {
    e.client?.end();
  } catch {
    /* ignore */
  }
  e.client = null;
  e.runnerEnv = null;
  state().entries.delete(connectionId);
}

export function closeAll(): void {
  for (const id of Array.from(state().entries.keys())) closeConnection(id);
}

/** Read (and cache) the runner daemon's port + token from the VPS. */
export async function readRunnerEnv(
  config: VpsSshConfig,
  client: Client,
): Promise<{ port: number; token: string }> {
  const connectionId = connectionIdFor(config);
  const e = entry(connectionId);
  if (e.runnerEnv) return e.runnerEnv;
  const res = await sshExec(
    client,
    `cat ~/.onyx-runner/runner.env 2>/dev/null`,
    15_000,
  );
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error("RUNNER_NOT_INSTALLED");
  }
  const port = /^ONYX_RUNNER_PORT=(\d+)$/m.exec(res.stdout);
  const token = /^ONYX_RUNNER_TOKEN=(.+)$/m.exec(res.stdout);
  const portVal = port?.[1];
  const tokenVal = token?.[1];
  if (!portVal || !tokenVal) throw new Error("RUNNER_ENV_INVALID");
  e.runnerEnv = { port: parseInt(portVal, 10), token: tokenVal.trim() };
  return e.runnerEnv;
}
