/**
 * Central retry + error-classification utility (user directive: "make the
 * app retry 5 times if errors and detect the type of errors").
 *
 * THE CONTRACT
 *   · DETECT the error type — every failure is classified into a kind
 *     (network / timeout / rate_limit / server / auth / forbidden /
 *     not_found / bad_request / validation / conflict / aborted / stream /
 *     unknown) from its HTTP status, its body text or the thrown object.
 *   · RETRY ONLY WHAT CAN SUCCEED — transient kinds (network, timeout,
 *     rate_limit, server) get up to 5 retries with exponential backoff +
 *     jitter, honoring the provider's Retry-After when it sends one.
 *     Structural kinds (auth, bad_request, not_found, validation, a user
 *     abort, a stream that already delivered content) fail IMMEDIATELY —
 *     five retries on an invalid API key or a malformed request would only
 *     waste the user's time and the provider's quota.
 *   · NEVER RETRY A USER STOP — an AbortError from the caller's signal is
 *     "aborted", not "network", and is rethrown untouched.
 *   · BOUNDED — every retry is capped (5 retries after the initial attempt,
 *     per-kind delay ceilings, an optional total-wait budget), so the app
 *     can never retry indefinitely.
 *
 * Users: the Recall client (all five documented operations), the foreground
 * provider loop (runtime.ts), and any future call site that speaks HTTP.
 */

/** Every error kind the classifier can detect. */
export type RetryErrorKind =
  | "network" // fetch TypeError / DNS / connection refused / socket reset
  | "timeout" // AbortError from OUR timeout, "timed out" messages
  | "rate_limit" // HTTP 429 / 529, quota/rate-limit body text
  | "server" // HTTP 5xx, 408, 409 (gateway/upstream/transient server state)
  | "auth" // HTTP 401 — invalid/expired key
  | "forbidden" // HTTP 403 — no scope/permission
  | "not_found" // HTTP 404 — wrong URL or model id
  | "bad_request" // HTTP 400 — structural request rejection
  | "validation" // HTTP 422 — payload validation failure
  | "conflict" // HTTP 409 when the body names a version/state conflict
  | "aborted" // the CALLER's abort signal fired (user pressed Stop)
  | "stream" // a stream that already delivered content broke mid-flight
  | "unknown";

/** Kinds where another attempt can genuinely succeed. */
const RETRYABLE: ReadonlySet<RetryErrorKind> = new Set([
  "network",
  "timeout",
  "rate_limit",
  "server",
]);

export function isRetryableKind(kind: RetryErrorKind): boolean {
  return RETRYABLE.has(kind);
}

/** Human one-liners (logs, toasts, tool results). */
export const RETRY_KIND_LABEL: Record<RetryErrorKind, string> = {
  network: "network error",
  timeout: "timeout",
  rate_limit: "rate limit",
  server: "server error",
  auth: "authentication error",
  forbidden: "permission error",
  not_found: "not found",
  bad_request: "rejected request",
  validation: "validation error",
  conflict: "conflict",
  aborted: "cancelled",
  stream: "interrupted stream",
  unknown: "error",
};

const RATE_LIMIT_BODY =
  /rate.?limit|too many requests|quota (?:exceeded|exhausted)|resource_exhausted|overload/i;

/**
 * Classify an HTTP status (+ optional body text and headers).
 * The body matters: gateways answer 400/500 with rate-limit text, and the
 * provider's real intent (throttle, not structure) must be detected.
 */
export function classifyHttpStatus(
  status: number,
  body?: string,
  headers?: Headers | { get(name: string): string | null },
): RetryErrorKind {
  const text = body ?? "";
  if ((status === 429 || status === 529 || RATE_LIMIT_BODY.test(text)) && status !== 401) {
    return "rate_limit";
  }
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 400) return "bad_request";
  if (status === 422) return "validation";
  if (status === 408) return "timeout";
  if (status === 409) {
    return /version|expectedupdatedat|stale|conflict/i.test(text) ? "conflict" : "server";
  }
  if (status >= 500) return "server";
  void headers;
  return "unknown";
}

/**
 * Classify a thrown value from fetch()/stream reading. IMPORTANT: a
 * DOMException AbortError is "aborted" (the caller's signal — a user stop),
 * NEVER "network" — retrying a user stop is forbidden.
 */
export function classifyThrown(e: unknown): RetryErrorKind {
  if (e instanceof DOMException && e.name === "AbortError") return "aborted";
  if (e instanceof Error) {
    const text = e.message;
    if (/timeout|timed out|etimedout/i.test(text)) return "timeout";
    if (/networkerror|failed to fetch|fetch failed|load failed|econnrefused|econnreset|socket|connection (?:reset|refused|closed|ended)|aborted.?prematurely|epipe|dns|enotfound|getaddrinfo/i.test(text)) {
      return "network";
    }
    if (RATE_LIMIT_BODY.test(text)) return "rate_limit";
    if (/bad gateway|service unavailable|internal server error|upstream/i.test(text)) return "server";
    // Errors that carry their HTTP status in the message ("HTTP 502",
    // "status code 429") classify by that status.
    const statusMatch = /\b(?:http|status(?:\s*code)?)\D{0,4}(\d{3})\b/i.exec(text);
    if (statusMatch) {
      const kind = classifyHttpStatus(Number(statusMatch[1]), text);
      if (kind !== "unknown") return kind;
    }
  }
  return "unknown";
}

/** Parse a Retry-After header (seconds or HTTP-date) → ms, or null. */
export function parseRetryAfterMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const secs = Number.parseInt(trimmed, 10);
  if (Number.isFinite(secs) && String(secs) === trimmed && secs >= 0) {
    return secs * 1000;
  }
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

export interface RetryAttempt {
  /** 1-based attempt number (the initial try is 1). */
  attempt: number;
  kind: RetryErrorKind;
  /** The classifier's best detail (status/message). */
  reason: string;
  delayMs: number;
  error: unknown;
}

export interface RetryOptions {
  /** Retries AFTER the initial attempt. Default 5 (user directive). */
  retries?: number;
  /** First backoff delay for server/network/timeout (default 700ms). */
  baseDelayMs?: number;
  /** First backoff delay for rate limits — more respectful (default 1500ms). */
  rateLimitBaseMs?: number;
  /** Per-wait ceiling (default 15_000ms). */
  maxDelayMs?: number;
  /** Total allowed waiting across all retries (default 60_000ms) — the
   *  bounded budget; once exceeded the last error is rethrown even if
   *  retries remain. */
  maxTotalDelayMs?: number;
  /** Override the classifier for thrown values (defaults to classifyThrown). */
  classify?: (e: unknown) => RetryErrorKind;
  /** Extract a provider's Retry-After from the thrown/returned error
   *  (e.g., a RecallError carrying the header). */
  retryAfterMsFrom?: (e: unknown) => number | null;
  /** Observability: fires before each wait (log/UI/telemetry). */
  onRetry?: (a: RetryAttempt) => void;
  /** Sleep override (tests). Defaults to a real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/** Full jitter, capped: [ceil/2, ceil]. */
function jittered(ms: number): number {
  return Math.max(0, Math.floor(ms / 2 + Math.random() * (ms / 2 + 1)));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn` with the classified 5-retry policy. Transient failures back off
 * and retry; structural failures fail on the FIRST attempt; the caller's
 * abort rethrows immediately. Resolves with fn's value; after the last
 * retry rethrows the LAST error.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const retries = opts.retries ?? 5;
  const baseDelayMs = opts.baseDelayMs ?? 700;
  const rateLimitBaseMs = opts.rateLimitBaseMs ?? 1500;
  const maxDelayMs = opts.maxDelayMs ?? 15_000;
  const maxTotalDelayMs = opts.maxTotalDelayMs ?? 60_000;
  const classify = opts.classify ?? classifyThrown;
  const retryAfterFrom = opts.retryAfterMsFrom ?? (() => null);
  const sleep = opts.sleep ?? defaultSleep;

  let spentWaitingMs = 0;
  let lastError: unknown;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      lastError = e;
      const kind = classify(e);
      // A user stop is sacred — rethrow before ANY retry consideration.
      if (kind === "aborted") throw e;
      if (!isRetryableKind(kind)) throw e;
      if (attempt > retries) break; // the 5 retries are spent
      // Per-kind ladder: rate limits start slower + honor Retry-After.
      const ladderBase = kind === "rate_limit" ? rateLimitBaseMs : baseDelayMs;
      const ladder = ladderBase * Math.pow(2, attempt - 1);
      const retryAfter = retryAfterFrom(e);
      const delayMs = Math.min(
        maxDelayMs,
        retryAfter != null ? retryAfter : jittered(ladder),
      );
      if (spentWaitingMs + delayMs > maxTotalDelayMs) {
        break; // the bounded budget is exhausted — fail honestly
      }
      spentWaitingMs += delayMs;
      opts.onRetry?.({
        attempt,
        kind,
        reason: e instanceof Error ? e.message : String(e),
        delayMs,
        error: e,
      });
      await sleep(delayMs);
    }
  }
  throw lastError;
}
