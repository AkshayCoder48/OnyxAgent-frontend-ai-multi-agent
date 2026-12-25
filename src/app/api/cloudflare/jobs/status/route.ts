import { NextResponse, type NextRequest } from "next/server";
import { parseWorkerContext } from "@/lib/cloudflare/deployment-record";
import { executionManager } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST — preferred: the worker context (from the browser vault) arrives in
 * the body, so the live Worker is queried even on deployments without
 * DATABASE_URL. GET remains as a mirror-only fallback (returns DB-less
 * instances an empty picture).
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: string;
      jobId?: string;
      conversationId?: string;
      worker?: Record<string, unknown>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    const worker = parseWorkerContext(body.worker ?? null);

    if (body.jobId) {
      const job = await executionManager.getJobStatus(auth.userId, body.jobId, worker);
      if (!job) return auth.attachCookie(NextResponse.json({ error: "Job not found" }, { status: 404 }));
      return auth.attachCookie(NextResponse.json({ job }));
    }

    const jobs = await executionManager.listJobs(auth.userId, body.conversationId ?? null);
    return auth.attachCookie(NextResponse.json({ jobs }));
  } catch (err) {
    return safeErrorResponse(err);
  }
}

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
