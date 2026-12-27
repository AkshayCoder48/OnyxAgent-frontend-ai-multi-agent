/**
 * OAR security (PRD §13).
 *
 * Two trust levels:
 *
 * 1. App→OAR (server-to-server, when OAR is deployed where Vercel can
 *    reach it): every request is HMAC-SHA256 signed by the shared secret
 *    over method + path + body + timestamp (±5 min window; replay
 *    protection).
 *
 * 2. Browser→OAR (the LOCAL STREAMING PROXY model — the user runs OAR on
 *    their own Android/Linux device and the Onyx web UI talks to it
 *    directly over the LAN; Vercel cannot reach a device behind NAT):
 *    the same shared secret presented as `Authorization: Bearer`. For SSE
 *    (EventSource cannot set headers) a job-scoped, expiring VIEWER token
 *    is minted at submission time; the bearer secret is also accepted as
 *    a query param for direct streams.
 *
 * In every scheme a job id alone authorizes NOTHING.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const CLOCK_SKEW_MS = 5 * 60_000;

export function hmacShared(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

/** Constant-time string equality. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** The canonical string-to-sign for app→OAR requests. */
export function appRequestPayload(
  method: string,
  path: string,
  body: string,
  timestamp: number,
): string {
  return `${method.toUpperCase()}\n${path}\n${body}\n${timestamp}`;
}

export function signAppRequest(
  secret: string,
  method: string,
  path: string,
  body: string,
  timestamp: number = Date.now(),
): string {
  return hmacShared(secret, appRequestPayload(method, path, body, timestamp));
}

export function verifyAppRequest(args: {
  secret: string;
  method: string;
  path: string;
  rawBody: string;
  timestamp: number;
  signature: string;
  now?: number;
}): boolean {
  const { secret, method, path, rawBody, timestamp, signature } = args;
  const now = args.now ?? Date.now();
  if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > CLOCK_SKEW_MS) return false;
  const expected = signAppRequest(secret, method, path, rawBody, timestamp);
  return safeEqual(expected, signature);
}

/** Bearer presentation of the shared secret (local proxy model). */
export function verifyBearerToken(
  authorizationHeader: string | string[] | undefined,
  secret: string,
): boolean {
  const header = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!header) return false;
  const [scheme, value] = header.split(" ");
  if (!scheme || scheme.toLowerCase() !== "bearer" || !value) return false;
  return safeEqual(value, secret);
}

// ── Viewer tokens (browser SSE) ──────────────────────────────────────────

export interface ViewerClaims {
  userId: string;
  jobId: string;
  /** "sse" | "job-read" — the only audiences a viewer token grants. */
  aud: string;
  exp: number;
}

const TOKEN_VERSION = "v1";

export function mintViewerToken(
  secret: string,
  claims: ViewerClaims,
): string {
  const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = hmacShared(secret, `${TOKEN_VERSION}.${body}`);
  return `${TOKEN_VERSION}.${body}.${sig}`;
}

export function verifyViewerToken(
  secret: string,
  token: string,
  expect: { jobId: string; aud: string; now?: number },
): { ok: true; claims: ViewerClaims } | { ok: false; reason: string } {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) {
    return { ok: false, reason: "malformed token" };
  }
  const expected = hmacShared(secret, `${parts[0]}.${parts[1]}`);
  if (!safeEqual(expected, parts[2])) {
    return { ok: false, reason: "bad signature" };
  }
  let claims: ViewerClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as ViewerClaims;
  } catch {
    return { ok: false, reason: "bad claims" };
  }
  const now = expect.now ?? Date.now();
  if (claims.exp < now) return { ok: false, reason: "token expired" };
  if (claims.aud !== expect.aud) return { ok: false, reason: "wrong audience" };
  if (claims.jobId !== expect.jobId) return { ok: false, reason: "job mismatch" };
  return { ok: true, claims };
}
