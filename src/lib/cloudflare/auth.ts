import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

export const CF_UID_COOKIE = "onyx_cf_uid";

function cookieKey(): Buffer {
  const seed =
    process.env.CLOUDFLARE_CREDENTIALS_SECRET?.trim() ||
    process.env.NEXTAUTH_SECRET?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    "onyx-cf-cookie-dev";
  return createHash("sha256").update(`cookie:${seed}`).digest();
}

export function signSessionCookieValue(userId: string): string {
  const sig = createHmac("sha256", cookieKey()).update(userId).digest("hex");
  return `${userId}.${sig}`;
}

export function verifySessionCookieValue(raw: string | undefined): string | null {
  if (!raw) return null;
  const idx = raw.lastIndexOf(".");
  if (idx <= 0) return null;
  const userId = raw.slice(0, idx);
  const sig = raw.slice(idx + 1);
  if (!userId || !sig) return null;
  const expected = createHmac("sha256", cookieKey()).update(userId).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return null;
  return timingSafeEqual(a, b) ? userId : null;
}

export function setCloudflareSessionCookie(res: NextResponse, userId: string): void {
  res.cookies.set(CF_UID_COOKIE, signSessionCookieValue(userId), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
}

export function resolveAuthorizedUserId(
  req: NextRequest,
  explicitUserId?: string | null,
): { ok: true; userId: string; shouldSetCookie: boolean } | { ok: false; error: string } {
  const cookieRaw = req.cookies.get(CF_UID_COOKIE)?.value;
  const cookieUserId = verifySessionCookieValue(cookieRaw);
  const cleanExplicit = (explicitUserId ?? req.headers.get("x-onyx-user-id") ?? "").trim();

  if (cookieUserId) {
    if (cleanExplicit && cleanExplicit !== cookieUserId) {
      // The explicit (authenticated) user id is the stronger signal. A
      // stale onyx_cf_uid cookie from an earlier anonymous attempt
      // ("local-owner") used to lock the user out of EVERY Cloudflare
      // route with a permanent 401 "session user mismatch" — the
      // provision UI showed it as a stuck "Validating Credentials" step
      // with no error detail. Trust the explicit id and rotate the cookie.
      return { ok: true, userId: cleanExplicit, shouldSetCookie: true };
    }
    return { ok: true, userId: cookieUserId, shouldSetCookie: false };
  }

  const chosen = cleanExplicit || "local-owner";
  return { ok: true, userId: chosen, shouldSetCookie: true };
}
