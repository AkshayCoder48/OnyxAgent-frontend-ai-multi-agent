import type { WorkerDeploymentContext } from "@/lib/cloudflare/deployment-record";

/**
 * Server-side per-user worker context cache (BYOK bridge gap fix).
 *
 * The browser vault holds the worker record (workerUrl + signing secret)
 * and attaches it to every POST /api/sandbox call. The GET SSE bridge
 * (`?stream=1&exec=…`) has NO body — so it could not reach the user's
 * Worker and read the DB mirror instead, which is EMPTY on the reference
 * deployment (no DATABASE_URL): the live stream emitted no events and an
 * immediate `done {status: FAILED}` (job record null), killing the live
 * view while the run was healthy. The client ALWAYS POSTs exec_create
 * (with the worker) before opening the stream, so a short-lived per-user
 * cache populated by those POSTs keeps the bridge warm for the whole run.
 */

const TTL_MS = 10 * 60_000;

interface Entry {
  ctx: WorkerDeploymentContext;
  at: number;
}

const cache = new Map<string, Entry>();

/** Remember the user's worker context (called on every POST that carries one). */
export function cacheWorkerContext(userId: string | null | undefined, worker: WorkerDeploymentContext | null): void {
  if (!userId || !worker?.workerUrl || !worker.workerAuthSecret) return;
  cache.set(userId, { ctx: worker, at: Date.now() });
}

/** The freshest cached worker context for the user, or undefined. */
export function getCachedWorkerContext(userId: string | null | undefined): WorkerDeploymentContext | undefined {
  if (!userId) return undefined;
  const entry = cache.get(userId);
  if (!entry) return undefined;
  if (Date.now() - entry.at > TTL_MS) {
    cache.delete(userId);
    return undefined;
  }
  return entry.ctx;
}

/**
 * Worker context from the stream GET's request HEADERS
 * (x-onyx-worker-url / x-onyx-worker-secret) — the client attaches its
 * vault record on every stream (re)open so each 55s serverless window is
 * self-sufficient on ANY instance, cold or warm. Returns null when either
 * header is absent or blank (older clients / non-CF lanes).
 */
export function workerContextFromHeaders(
  workerUrl: string | null,
  workerAuthSecret: string | null,
): WorkerDeploymentContext | null {
  const url = (workerUrl ?? "").trim();
  const secret = (workerAuthSecret ?? "").trim();
  if (!url || !secret) return null;
  return { workerUrl: url, workerAuthSecret: secret };
}
