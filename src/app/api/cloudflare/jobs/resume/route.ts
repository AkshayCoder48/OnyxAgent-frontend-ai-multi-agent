import { NextResponse, type NextRequest } from "next/server";
import { parseWorkerContext } from "@/lib/cloudflare/deployment-record";
import { recoverJobIfStalled } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      userId?: string;
      jobId?: string;
      worker?: Record<string, unknown>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    if (!body.jobId) {
      return NextResponse.json({ error: "jobId is required" }, { status: 400 });
    }

    const worker = parseWorkerContext(body.worker ?? null);
    const result = await recoverJobIfStalled(auth.userId, body.jobId, worker);
    return auth.attachCookie(NextResponse.json(result));
  } catch (err) {
    return safeErrorResponse(err, [], 400);
  }
}
