import { NextResponse, type NextRequest } from "next/server";
import { getDeploymentStatusPublic, refreshDeploymentHealth } from "@/lib/cloudflare";
import { authorizeCloudflareRequest } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
  if (!auth.ok) return auth.response;

  const health = await refreshDeploymentHealth(auth.userId);
  const deployment = await getDeploymentStatusPublic(auth.userId);
  if (!health) {
    return auth.attachCookie(
      NextResponse.json(
        { connected: false, health: null, deployment },
        { status: 200 },
      ),
    );
  }
  return auth.attachCookie(
    NextResponse.json({
      connected: deployment.connected,
      health,
      deployment,
    }),
  );
}
