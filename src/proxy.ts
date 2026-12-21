// Next.js 16 "proxy" convention — the SINGLE request interceptor (the
// deprecated middleware.ts convention is gone; this file absorbed its API
// shield when Next 16 started refusing builds with both files present).
//
// Two responsibilities, branched by pathname:
//   · /api/*      → the API SHIELD (pre-launch security audit 2.1)
//   · everything else → next-intl locale routing
import { NextResponse, type NextRequest } from "next/server";
import createMiddleware from "next-intl/middleware";
import { locales, defaultLocale } from "./i18n";

/**
 * API SHIELD — two layers on /api/*:
 *
 * 1. ALWAYS-ON CROSS-SITE SHIELD: a state-changing request (POST/PUT/
 *    PATCH/DELETE) that carries a FOREIGN Origin header is another website
 *    driving this app's API from the visitor's browser. Same-origin app
 *    calls are unaffected (their Origin matches the request host); OPTIONS
 *    preflights are exempt (they carry Origin but no data).
 * 2. OPT-IN TOKEN GATE: when the operator sets APP_ACCESS_TOKEN, every
 *    /api/* route except the explicitly public set requires the
 *    `x-app-token` header to match — UNLESS the request proves it comes
 *    from this deployment's own pages (same-origin browser call). Without
 *    that exemption the gate would brick the app itself: the browser
 *    cannot attach x-app-token (the token is server-only env), so every
 *    app page fetch would 401. The gate therefore blocks anonymous and
 *    cross-site callers while the app's own UI keeps working. This is for
 *    public deployments that hold server credentials (E2B_API_KEY, ZAI, …)
 *    — the gate is off by default so local-first self-hosted installs keep
 *    working unchanged.
 *
 * Routes that must stay callable by unauthenticated browsers (the OAuth
 * callback's redirect leg, the public demo) are listed below.
 */
const PUBLIC_PREFIXES = [
  "/api/auth/pollinations/callback",
  "/api/demo",
  "/api/route",
  // Image relay — plain <img> tags cannot attach the x-app-token header, so
  // the media proxy must stay reachable when the token gate is on. It is
  // GET-only, SSRF-guarded (private hosts refused), rate-limited, and can
  // only ever respond with image bytes — not a state-changing surface.
  "/api/media-proxy",
];

/** Same-origin check for the token gate: the request either carries the
 * app's own Origin header, or looks like a browser same-origin GET
 * (Sec-Fetch-Site: same-origin + Sec-Fetch-Site's sibling fingerprint
 * headers browsers always send). Server cron lanes (vercel.json) cannot
 * set headers, so the sandbox tick lane stays reachable via its own
 * SCHED_TICK_SECRET check inside the route. */
function isOwnAppRequest(req: NextRequest): boolean {
  // vercel.json cron lane: the route itself enforces SCHED_TICK_SECRET.
  if (req.nextUrl.pathname === "/api/sandbox" && req.nextUrl.searchParams.has("tick")) {
    return true;
  }
  const origin = req.headers.get("origin");
  if (origin) {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
    const self = new Set<string>([`https://${host}`, `http://${host}`]);
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
    if (appUrl) self.add(appUrl);
    if (self.has(origin.replace(/\/+$/, ""))) return true;
    return false; // a browser Origin that is not ours → cross-site caller
  }
  // No Origin: same-origin browser GETs (fetch spec omits Origin for GET).
  // Require the full browser fingerprint so a bare curl cannot pass by
  // forging one header: browsers ALWAYS send sec-fetch-mode + user-agent
  // alongside sec-fetch-site.
  if (
    req.headers.get("sec-fetch-site") === "same-origin" &&
    req.headers.has("sec-fetch-mode") &&
    (req.headers.get("user-agent") ?? "").length > 0
  ) {
    return true;
  }
  return false;
}

function apiShield(req: NextRequest): NextResponse | null {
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

  // (2) Opt-in app token gate. Requests from the app's own pages are
  // exempt (see isOwnAppRequest) — otherwise the gate would lock the
  // browser UI out of its own API.
  const appToken = process.env.APP_ACCESS_TOKEN?.trim();
  if (appToken && !PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) {
    if (req.headers.get("x-app-token") !== appToken && !isOwnAppRequest(req)) {
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    }
  }

  return null; // no objection — continue
}

const intl = createMiddleware({
  locales,
  defaultLocale,
  // Don't prefix the default locale (e.g., /about instead of /en/about)
  localePrefix: "as-needed",

  // Always serve `defaultLocale` (en) at root, regardless of the visitor's
  // Accept-Language header. The user opts into Polish via the LanguageSwitcher.
  localeDetection: false,
});

export default function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // API paths: the shield (it allowed /api and everything under it before —
  // keep the exact same coverage). Non-API paths: locale routing.
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return apiShield(req) ?? NextResponse.next();
  }
  return intl(req);
}

export const config = {
  matcher: [
    // The API shield's surface (was middleware.ts's matcher).
    "/api/:path*",
    // next-intl's routing set: all pathnames except /api, /_next, /_vercel,
    // /static, root files (favicon, robots, …) and the app-router metadata
    // convention routes (icon, apple-icon, opengraph-image, twitter-image,
    // manifest, robots, sitemap) — dotless generated URLs that must not be
    // redirected to /{locale}/… → 404.
    "/((?!api|_next|_vercel|static|icon$|apple-icon$|opengraph-image$|twitter-image$|manifest|robots$|sitemap$|.*\\..*).*)",
  ],
};
