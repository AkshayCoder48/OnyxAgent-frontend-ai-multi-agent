import { NextResponse, type NextRequest } from "next/server";
import { executionManager } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../../../cloudflare/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await ctx.params;
    const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
    if (!auth.ok) return auth.response;
    const events = await executionManager.getJobEvents(auth.userId, id, 0);
    return auth.attachCookie(NextResponse.json({ executionId: id, operations: events }));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
