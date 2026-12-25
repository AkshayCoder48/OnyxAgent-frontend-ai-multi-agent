import { NextResponse, type NextRequest } from "next/server";
import { disconnectCloudflareDeployment, parseDeploymentRecord } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stateless: the caller's vault record arrives in the body; remote
 * resources are torn down and the CLIENT clears its vault copy (there is no
 * server-side row to delete anymore).
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: string;
      deleteRemote?: boolean;
      deployment?: Record<string, unknown>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    const { rec } = parseDeploymentRecord(body.deployment ?? null);
    const result = await disconnectCloudflareDeployment({
      record: rec.workerName ? rec : null,
      deleteRemote: Boolean(body.deleteRemote),
    });
    return auth.attachCookie(NextResponse.json(result, { status: result.ok ? 200 : 400 }));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
