/**
 * RUNNER CLIENT — authenticated HTTP access to the VPS runner daemon,
 * reached through the SSH tunnel (Multi-Runner PRD §5/§7).
 *
 * All runner traffic (job create, status, events, SSE stream, cancel,
 * health, stats) goes through here. The daemon listens on 127.0.0.1 on
 * the VPS only; this client tunnels 127.0.0.1:<ephemeral> → SSH →
 * 127.0.0.1:<daemon port> and adds the Bearer runner token.
 *
 * Server-only (runtime = "nodejs").
 */

import type { VpsJobConfig, VpsSshConfig } from "@/lib/runner/types";
import { ensureConnection, readRunnerEnv } from "./connection-registry";
import { openSshTunnel } from "./ssh-manager";

export class RunnerUnavailableError extends Error {
  code = "runner_unavailable";
  constructor(message = "The VPS runner is unavailable — reconnect or verify the runner from Runner Service settings.") {
    super(message);
  }
}

interface TunnelRef {
  localPort: number;
  close: () => void;
  token: string;
}

/** Resolve (or lazily open) the tunnel to the daemon for this config. */
async function ensureTunnel(config: VpsSshConfig): Promise<TunnelRef> {
  const { client } = await ensureConnection(config);
  const { port, token } = await readRunnerEnv(config, client);
  // Reuse an existing cached tunnel on this connection (the registry owns
  // it): re-fetch via a module-level cache keyed by connection id.
  const cached = tunnelCacheGet(config);
  if (cached) {
    try {
      await fetchRunner(cached.localPort, token, "GET", "/health", undefined, 6000);
      return { localPort: cached.localPort, close: cached.close, token };
    } catch {
      try {
        cached.close();
      } catch {
        /* dead */
      }
      tunnelCacheClear(config);
    }
  }
  const tunnel = await openSshTunnel(client, port);
  // Health gate: a tunnel that answers is the proof the daemon is alive.
  try {
    await fetchRunner(tunnel.localPort, token, "GET", "/health", undefined, 8000);
  } catch {
    tunnel.close();
    throw new RunnerUnavailableError(
      "The runner daemon on the VPS did not answer — it may be stopped or crashed. Use Restart Runner in Runner Service settings.",
    );
  }
  tunnelCacheSet(config, tunnel);
  return { localPort: tunnel.localPort, close: tunnel.close, token };
}

/* ── tiny tunnel cache (per connection id) ────────────────────────────── */

type CachedTunnel = { localPort: number; close: () => void };

const tscope = globalThis as typeof globalThis & {
  __onyxTunnels?: Map<string, CachedTunnel>;
};

function tunnels(): Map<string, CachedTunnel> {
  tscope.__onyxTunnels ??= new Map();
  return tscope.__onyxTunnels;
}
function connectionKey(config: VpsSshConfig): string {
  return `${config.host}|${config.port}|${config.username}|${config.authMethod}`;
}
function tunnelCacheGet(config: VpsSshConfig): CachedTunnel | null {
  return tunnels().get(connectionKey(config)) ?? null;
}
function tunnelCacheSet(config: VpsSshConfig, t: CachedTunnel): void {
  tunnels().set(connectionKey(config), t);
}
function tunnelCacheClear(config: VpsSshConfig): void {
  tunnels().delete(connectionKey(config));
}

/** The SSH tunnel can silently die when the VPS reboots — a failed runner
 *  request drops the cached tunnel so the NEXT call re-establishes it. */
function invalidateTunnel(config: VpsSshConfig): void {
  const cached = tunnelCacheGet(config);
  if (cached) {
    try {
      cached.close();
    } catch {
      /* dead */
    }
    tunnelCacheClear(config);
  }
}

async function fetchRunner(
  localPort: number,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(`http://127.0.0.1:${localPort}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: "no-store",
    });
  } finally {
    clearTimeout(timer);
  }
}

async function runnerFetch<T>(
  config: VpsSshConfig,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
): Promise<T> {
  let lastErr: unknown = null;
  // One retry: a dead cached tunnel is re-established transparently.
  for (let attempt = 0; attempt < 2; attempt++) {
    let tunnelInfo: TunnelRef;
    try {
      tunnelInfo = await ensureTunnel(config);
    } catch (err) {
      throw err instanceof Error && err.message === "RUNNER_NOT_INSTALLED"
        ? new RunnerUnavailableError(
            "The Onyx runner is not installed on this VPS — connect it from Runner Service settings.",
          )
        : err;
    }
    try {
      const res = await fetchRunner(
        tunnelInfo.localPort,
        tunnelInfo.token,
        method,
        path,
        body,
        timeoutMs,
      );
      if (res.status === 401) {
        throw new RunnerUnavailableError(
          "The runner rejected its token — remove and reconnect the VPS in Runner Service settings.",
        );
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`Runner HTTP ${res.status}: ${txt.slice(0, 200)}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      invalidateTunnel(config);
      if (attempt === 0 && String((err as Error)?.message || "").includes("fetch failed")) {
        continue; // tunnel died — retry with a fresh one
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("runner request failed");
}

/* ── typed runner API ─────────────────────────────────────────────────── */

export async function runnerHealth(config: VpsSshConfig) {
  return runnerFetch<{
    ok: boolean;
    version: string;
    uptimeSeconds: number;
    startedAt: number;
    supervised: boolean;
    jobs: { running: number; queued: number; completed: number; failed: number };
  }>(config, "GET", "/health");
}

export async function runnerStats(config: VpsSshConfig) {
  return runnerFetch<{
    ok: boolean;
    resources: {
      cpuPercent: number;
      memTotalMb: number;
      memUsedMb: number;
      diskTotalGb: number;
      diskUsedGb: number;
      loadAvg1: number;
      cores: number;
      uptimeSeconds: number;
      sampleTs: number;
    };
  }>(config, "GET", "/stats");
}

export async function runnerCreateJob(config: VpsSshConfig, job: VpsJobConfig) {
  return runnerFetch<{ ok: boolean; jobId: string; status: string }>(
    config,
    "POST",
    "/jobs",
    job,
    30_000,
  );
}

export async function runnerListJobs(config: VpsSshConfig, conversationId?: string) {
  const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : "";
  return runnerFetch<{
    ok: boolean;
    jobs: Array<Record<string, unknown>>;
  }>(config, "GET", `/jobs${qs}`);
}

export async function runnerGetJob(config: VpsSshConfig, jobId: string) {
  return runnerFetch<{
    ok: boolean;
    job: {
      id: string;
      chatId: string;
      conversationId: string;
      status: string;
      currentTask?: string | null;
      startedAt: number;
      updatedAt: number;
      finishedAt?: number | null;
      workspaceDir: string;
      runnerAlive: boolean;
      rounds?: number;
      toolCount?: number;
      error?: string | null;
      result?: { content: string; usage?: Record<string, unknown> } | null;
    };
  }>(config, "GET", `/jobs/${encodeURIComponent(jobId)}`);
}

export async function runnerJobEvents(config: VpsSshConfig, jobId: string, after: number) {
  return runnerFetch<{
    ok: boolean;
    events: Array<{ i: number; type: string; ts: number; data?: Record<string, unknown> | null }>;
    lastSeq: number;
  }>(config, "GET", `/jobs/${encodeURIComponent(jobId)}/events?after=${after}`, undefined, 30_000);
}

export async function runnerCancelJob(config: VpsSshConfig, jobId: string) {
  return runnerFetch<{ ok: boolean; status: string }>(
    config,
    "POST",
    `/jobs/${encodeURIComponent(jobId)}/cancel`,
    {},
  );
}

/** Open the runner's SSE stream (replay from `after`, then live). Returns
 *  the raw Response so the API route can pipe it to the browser. */
export async function runnerStream(
  config: VpsSshConfig,
  jobId: string,
  after: number,
): Promise<Response> {
  const tunnelInfo = await ensureTunnel(config);
  return fetchRunner(
    tunnelInfo.localPort,
    tunnelInfo.token,
    "GET",
    `/jobs/${encodeURIComponent(jobId)}/stream?after=${after}`,
    undefined,
    15 * 60_000,
  );
}
