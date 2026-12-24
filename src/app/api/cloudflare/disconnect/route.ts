import { NextResponse, type NextRequest } from "next/server";
import { disconnectCloudflareDeployment } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: string;
      deleteRemote?: boolean;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    const result = await disconnectCloudflareDeployment({
      userId: auth.userId,
      deleteRemote: Boolean(body.deleteRemote),
    });
    return auth.attachCookie(NextResponse.json(result));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
