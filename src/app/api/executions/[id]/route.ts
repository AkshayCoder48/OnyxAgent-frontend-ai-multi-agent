import { NextResponse, type NextRequest } from "next/server";
import { executionManager, isTerminalJobStatus } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../../cloudflare/_shared";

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
    const job = await executionManager.getJobStatus(auth.userId, id);
    if (!job) return NextResponse.json({ error: "Execution not found" }, { status: 404 });
    return auth.attachCookie(
      NextResponse.json({
        executionId: id,
        terminal: isTerminalJobStatus(job.status),
        runnerAlive: !isTerminalJobStatus(job.status),
        job,
        result: job.result ?? null,
      }),
    );
  } catch (err) {
    return safeErrorResponse(err);
  }
}
