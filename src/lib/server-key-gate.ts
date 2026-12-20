/**
 * SERVER-KEY GATE (security hardening, 2026-12-21 — "hacker-mode audit").
 *
 * The app is backendless-BYOK by design: callers normally spend THEIR OWN
 * keys. The one credential worth stealing is the operator's server-side env
 * key (E2B_API_KEY) — routes that fall back to it were previously gated
 * inconsistently:
 *
 *   · /api/sandbox  — origin/app-token gate (good, but its no-Origin lane
 *     handed the env key to ANY remote curl when APP_ACCESS_TOKEN was unset);
 *   · /api/executions* — resolveApiKey() had NO gate at all (the worst hole:
 *     anonymous POST → operator-keyed sandbox + attacker-controlled runner
 *     config);
 *   · /api/ddg-search, /api/vision — no gate, no rate limit.
 *
 * This module is the single choke point. A request may spend the SERVER env
 * key only when it proves it comes from THIS deployment:
 *
 *   1. x-app-token header matches APP_ACCESS_TOKEN (CLI / cron / curl use);
 *   2. the Origin header is the app's own origin (same-origin browser use —
 *      the deployed app's pages);
 *   3. no Origin header AND the connection comes from a private/loopback
 *      address (local `next dev` / self-hosted LAN single-user installs).
 *      A PUBLIC remote address with no Origin is a curl-style probe → DENY.
 *
 * Everything else (foreign Origin, or public-IP + no Origin) gets "" — the
 * caller must bring its own key (BYOK), which is the app's contract anyway.
 */

import { isPrivateAddress } from "./net-guard";

/** Extract the caller's socket IP the way the platform sees it. The LAST
 * x-forwarded-for entry is the hop added by the platform's own proxy; the
 * FIRST entry is client-controlled and must never be trusted. */
function requestIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      const ip = parts[parts.length - 1]!;
      if (isPrivateAddress(ip)) return "local"; // trusted proxy on the box
      return ip;
    }
  }
  const real = req.headers.get("x-real-ip");
  if (real) return isPrivateAddress(real) ? "local" : real;
  // No proxy headers: same-process / direct connection. On serverless this
  // never happens (every platform injects x-forwarded-for); bare-metal
  // `next start` without a proxy means a LOCAL connection.
  return "local";
}

/** True when the request proves it comes from this app's own pages:
 *  · same-origin Origin header (sent on same-origin POST/PUT/DELETE and
 *    cross-origin requests), or
 *  · `Sec-Fetch-Site: same-origin` (browsers send this on ALL requests,
 *    including same-origin GETs which carry no Origin header — the fetch
 *    spec omits Origin for same-origin GET/HEAD).
 *  curl/Python callers send neither, so they fall through to the no-Origin
 *  IP check below. Both headers are forgeable by determined non-browser
 *  callers; the gate's job is closing trivial anonymous/CSRF abuse, and
 *  APP_ACCESS_TOKEN remains the strong form of authentication. */
function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin) {
    const normalized = origin.replace(/\/+$/, "");
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
    const self = new Set<string>();
    if (host) {
      self.add(`https://${host}`);
      self.add(`http://${host}`);
    }
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
    if (appUrl) self.add(appUrl);
    if (self.has(normalized)) return true;
  }
  // Browser same-origin GET (no Origin header): Sec-Fetch-Site is sent by
  // every modern browser on every request; "same-origin" means the request
  // was initiated by a page of THIS origin.
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite === "same-origin") {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
    if (appUrl || host) return true;
  }
  return false;
}

export interface GateResult {
  /** True when the request may spend the server env key. */
  allowed: boolean;
  /** Short machine-readable reason (never sent to the client). */
  reason: "byok" | "app-token" | "same-origin" | "local" | "denied";
}

/** Decide whether THIS request may use the server env key. Pure check —
 * no side effects, safe to call multiple times. */
export function gateServerEnvKey(req: Request): GateResult {
  const appToken = process.env.APP_ACCESS_TOKEN?.trim();
  if (appToken && req.headers.get("x-app-token") === appToken) {
    return { allowed: true, reason: "app-token" };
  }
  if (isSameOrigin(req)) {
    return { allowed: true, reason: "same-origin" };
  }
  const origin = req.headers.get("origin");
  if (!origin) {
    // Non-browser caller. Local/self-hosted (private/loopback IP) stays
    // open by design; a public remote address is an anonymous probe.
    const ip = requestIp(req);
    if (ip === "local" || isPrivateAddress(ip)) {
      return { allowed: true, reason: "local" };
    }
    return { allowed: false, reason: "denied" };
  }
  // A browser Origin that is NOT ours is trying to spend the server key.
  return { allowed: false, reason: "denied" };
}

/** Resolve the API key for a request, applying the server-key gate:
 * a real client-held key (BYOK) always wins; the env key is only handed
 * out when the gate allows it. Returns "" when neither applies — the
 * caller should surface "bring your own key". */
export function resolveGatedApiKey(
  clientKey: unknown,
  req: Request | null | undefined,
  opts: { envKey?: string } = {},
): string {
  const k = typeof clientKey === "string" ? clientKey.trim() : "";
  if (k && k !== "env" && k !== "USE_SERVER_ENV") return k;
  const envKey = (opts.envKey ?? process.env.E2B_API_KEY ?? "").trim();
  // No request to gate against (programmatic caller): fail CLOSED — the env
  // key is only ever spent on behalf of a real, gated request.
  if (!req) return "";
  if (envKey && gateServerEnvKey(req).allowed) return envKey;
  return k && k !== "env" && k !== "USE_SERVER_ENV" ? k : "";
}
