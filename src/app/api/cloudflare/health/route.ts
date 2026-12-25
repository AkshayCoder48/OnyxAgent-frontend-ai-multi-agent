import { NextResponse, type NextRequest } from "next/server";
import { parseDeploymentRecord, refreshDeploymentHealth } from "@/lib/cloudflare";
import { authorizeCloudflareRequest } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stateless live health probe of the user's Worker. The current deployment
 * record arrives in the body (from the browser vault); the fresh health +
 * updated record are returned for the client to persist.
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: string;
      deployment?: Record<string, unknown>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    const { rec } = parseDeploymentRecord(body.deployment ?? null);
    const result = await refreshDeploymentHealth(rec.workerUrl ? rec : null);
    return auth.attachCookie(
      NextResponse.json({
        connected: result.deployment.connected,
        health: result.health,
        record: result.record,
        deployment: result.deployment,
      }),
    );
  } catch (err) {
    return NextResponse.json(
      {
        connected: false,
        health: null,
        error: err instanceof Error ? err.message : "Health check failed",
      },
      { status: 500 },
    );
  }
}
