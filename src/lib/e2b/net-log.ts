/**
 * LIGHTWEIGHT NETWORK DIAGNOSTICS (PRD "Implement Network Diagnostics",
 * 2026-12-09) — a fixed-size ring buffer noting every sandbox-route request
 * (action, duration, status, approx bytes) and every SSE stream open, with a
 * zero-dependency aggregator. The overhead is one array push per request —
 * NO extra serialization, no stringifying response bodies, no timers; the
 * ring is bounded (400 entries) so it can never grow with session length.
 *
 * Use from the console (any page with the app open):
 *   __onyxNetStats()            → per-endpoint counts / bytes / durations
 *   __onyxNetStats().recent     → the raw last entries
 * Answers directly: WHICH endpoint is pumping the traffic, how often, and
 * whether anything keeps firing after a task completed.
 */

export interface NetLogEntry {
  ts: number;
  /** What fired: sandbox action name, "sse_open", … */
  kind: string;
  ms: number;
  status: number;
  /** Response bytes when the transport reports it (Content-Length header);
   *  0 = unknown, NOT zero bytes. */
  bytes: number;
}

const RING_MAX = 400;
const ring: NetLogEntry[] = [];

/** Record one request. Never throws, never allocates more than one slot. */
export function noteNet(kind: string, ms: number, status: number, bytes: number): void {
  try {
    ring.push({ ts: Date.now(), kind, ms, status, bytes });
    if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  } catch {
    /* diagnostics must never break the request path */
  }
}

export interface NetLogStats {
  now: number;
  /** Aggregates per kind over the retained window. */
  endpoints: Array<{
    kind: string;
    count: number;
    bytes: number;
    avgMs: number;
    maxMs: number;
    last1min: number;
    errors: number;
  }>;
  /** Bytes in the last full minute, across all kinds (0-byte-unknown
   *  entries count as 0 — this is a lower bound, the counts are exact). */
  bytesLast1min: number;
  requestsLast1min: number;
  recent: NetLogEntry[];
}

/** Aggregate the retained window — call from the console via
 *  `__onyxNetStats()`. */
export function netLogStats(): NetLogStats {
  const now = Date.now();
  const byKind = new Map<string, { count: number; bytes: number; ms: number; maxMs: number; last1min: number; errors: number }>();
  let bytesLast1min = 0;
  let requestsLast1min = 0;
  for (const e of ring) {
    let agg = byKind.get(e.kind);
    if (!agg) {
      agg = { count: 0, bytes: 0, ms: 0, maxMs: 0, last1min: 0, errors: 0 };
      byKind.set(e.kind, agg);
    }
    agg.count++;
    agg.bytes += e.bytes;
    agg.ms += e.ms;
    agg.maxMs = Math.max(agg.maxMs, e.ms);
    if (e.status >= 400) agg.errors++;
    if (now - e.ts < 60_000) {
      agg.last1min++;
      bytesLast1min += e.bytes;
      requestsLast1min++;
    }
  }
  return {
    now,
    endpoints: [...byKind.entries()]
      .map(([kind, a]) => ({
        kind,
        count: a.count,
        bytes: a.bytes,
        avgMs: Math.round(a.ms / Math.max(1, a.count)),
        maxMs: a.maxMs,
        last1min: a.last1min,
        errors: a.errors,
      }))
      .sort((a, b) => b.count - a.count),
    bytesLast1min,
    requestsLast1min,
    recent: ring.slice(-40),
  };
}

// Console hook — registered once, best-effort (SSR-safe).
if (typeof window !== "undefined") {
  try {
    (window as unknown as Record<string, unknown>).__onyxNetStats = netLogStats;
  } catch {
    /* a locked-down context just loses the console helper */
  }
}
