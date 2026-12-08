import { NextResponse, type NextRequest } from "next/server";

/**
 * API SHIELD (pre-launch security audit 2.1) — two layers on /api/*:
 *
 * 1. ALWAYS-ON CROSS-SITE SHIELD: a state-changing request (POST/PUT/
 *    PATCH/DELETE) that carries a FOREIGN Origin header is another website
 *    driving this app's API from the visitor's browser. Same-origin app
 *    calls are unaffected (their Origin matches the request host); OPTIONS
 *    preflights are exempt (they carry Origin but no data).
 * 2. OPT-IN TOKEN GATE: when the operator sets APP_ACCESS_TOKEN, every
 *    /api/* route except the explicitly public set requires the
 *    `x-app-token` header to match. This is for public deployments that
 *    hold server credentials (E2B_API_KEY, ZAI, …) — the gate is off by
 *    default so local-first self-hosted installs keep working unchanged.
 *
 * Routes that must stay callable by unauthenticated browsers (the OAuth
 * callback's redirect leg, the public demo) are listed below.
 */

const PUBLIC_PREFIXES = [
  "/api/auth/pollinations/callback",
  "/api/demo",
  "/api/route",
];

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // (1) Cross-site shield — only for state-changing methods with an Origin.
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const origin = req.headers.get("origin");
    if (origin) {
      const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
      const self = new Set([`https://${host}`, `http://${host}`]);
      const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
      if (appUrl) self.add(appUrl);
      if (!self.has(origin.replace(/\/+$/, ""))) {
        return NextResponse.json(
          { error: "Cross-site API use is blocked." },
          { status: 403 },
        );
      }
    }
  }

  // (2) Opt-in app token gate.
  const appToken = process.env.APP_ACCESS_TOKEN?.trim();
  if (appToken && !PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) {
    if (req.headers.get("x-app-token") !== appToken) {
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*",
};
