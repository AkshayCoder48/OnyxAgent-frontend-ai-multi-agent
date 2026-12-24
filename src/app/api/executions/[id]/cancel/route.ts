import { NextResponse, type NextRequest } from "next/server";
import { executionManager } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../../../cloudflare/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await ctx.params;
    const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
    if (!auth.ok) return auth.response;
    const res = await executionManager.cancelJob(auth.userId, id);
    return auth.attachCookie(NextResponse.json(res));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
