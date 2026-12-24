import { NextResponse, type NextRequest } from "next/server";
import { redeployUserWorker } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: string;
      rotateWorkerSecret?: boolean;
      e2bApiKey?: string;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    const result = await redeployUserWorker({
      userId: auth.userId,
      rotateWorkerSecret: Boolean(body.rotateWorkerSecret),
      newE2BApiKey: body.e2bApiKey ?? null,
    });
    return auth.attachCookie(NextResponse.json(result, { status: result.ok ? 200 : 400 }));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
