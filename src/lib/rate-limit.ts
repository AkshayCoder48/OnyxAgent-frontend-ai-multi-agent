/**
 * IN-MEMORY RATE LIMIT (pre-launch security audit 6.1) — a fixed-window
 * counter per key. Serverless caveat (documented in AUDIT.md): each
 * serverless instance keeps its own window, so this is a BOUND on abuse
 * per instance, not a global guarantee; a shared store (Redis / the
 * database) is the durable upgrade. In a single-instance deployment it
 * is exact.
 *
 * The client IP: the LAST entry of x-forwarded-for — the hop set by the
 * platform's own proxy. The FIRST entry is client-controlled and must
 * never be trusted (the audit's spoofing note).
 */

interface WindowState {
  count: number;
  resetAt: number;
}

const globalStore = globalThis as unknown as {
  onyxRateLimit: Map<string, WindowState> | undefined;
};

const store: Map<string, WindowState> = (globalStore.onyxRateLimit ??= new Map());

export interface RateLimitResult {
  ok: boolean;
  retryAfterSec: number;
}

/** Check (and count) one request against a fixed window. */
export function checkRateLimit(key: string, max: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  // Prune expired windows opportunistically (bounded by distinct keys).
  if (store.size > 5_000) {
    for (const [k, w] of store) if (w.resetAt <= now) store.delete(k);
  }
  const current = store.get(key);
  if (!current || current.resetAt <= now) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfterSec: 0 };
  }
  current.count += 1;
  if (current.count > max) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
  }
  return { ok: true, retryAfterSec: 0 };
}

/** The platform-proxy-supplied client IP ("unknown" when no proxy chain). */
export function clientIpFrom(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1]!;
  }
  return req.headers.get("x-real-ip") ?? "unknown";
}

/** A ready-made 429 Response (routes return it directly). */
export function tooManyRequests(retryAfterSec: number): Response {
  return new Response(JSON.stringify({ error: "Too many requests. Please slow down." }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(retryAfterSec) },
  });
}
