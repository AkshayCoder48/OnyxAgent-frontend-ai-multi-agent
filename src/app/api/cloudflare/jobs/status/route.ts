import { NextResponse, type NextRequest } from "next/server";
import { executionManager } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
    if (!auth.ok) return auth.response;

    const jobId = req.nextUrl.searchParams.get("jobId");
    const conversationId = req.nextUrl.searchParams.get("conversationId");

    if (jobId) {
      const job = await executionManager.getJobStatus(auth.userId, jobId);
      if (!job) return auth.attachCookie(NextResponse.json({ error: "Job not found" }, { status: 404 }));
      return auth.attachCookie(NextResponse.json({ job }));
    }

    const jobs = await executionManager.listJobs(auth.userId, conversationId);
    return auth.attachCookie(NextResponse.json({ jobs }));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
