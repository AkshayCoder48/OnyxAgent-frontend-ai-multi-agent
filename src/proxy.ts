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
  // Image relay — plain <img> tags cannot attach the x-app-token header, so
  // the media proxy must stay reachable when the token gate is on. It is
  // GET-only, SSRF-guarded (private hosts refused), rate-limited, and can
  // only ever respond with image bytes — not a state-changing surface.
  "/api/media-proxy",
];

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

  // (2) Opt-in app token gate.
  const appToken = process.env.APP_ACCESS_TOKEN?.trim();
  if (appToken && !PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) {
    if (req.headers.get("x-app-token") !== appToken) {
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
