import { NextResponse, type NextRequest } from "next/server";
import {
  redactSecrets,
  resolveAuthorizedUserId,
  setCloudflareSessionCookie,
} from "@/lib/cloudflare";

export function authorizeCloudflareRequest(req: NextRequest, explicitUserId?: string | null) {
  const auth = resolveAuthorizedUserId(req, explicitUserId);
  if (!auth.ok) {
    return {
      ok: false as const,
      response: NextResponse.json({ error: auth.error }, { status: 401 }),
    };
  }
  return {
    ok: true as const,
    userId: auth.userId,
    attachCookie: (res: NextResponse) => {
      if (auth.shouldSetCookie) setCloudflareSessionCookie(res, auth.userId);
      return res;
    },
  };
}

export function safeErrorResponse(err: unknown, secrets: string[] = [], status = 500): NextResponse {
  const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
  return NextResponse.json({ error: msg }, { status });
}
