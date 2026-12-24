import { NextResponse, type NextRequest } from "next/server";
import { getDeploymentStatusPublic, redeployUserWorker } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
  if (!auth.ok) return auth.response;
  const deployment = await getDeploymentStatusPublic(auth.userId);
  return auth.attachCookie(NextResponse.json({ deployment }));
}

export async function PATCH(req: NextRequest) {
  let newApiToken = "";
  let newHfToken = "";
  try {
    const body = (await req.json()) as {
      userId?: string;
      apiToken?: string;
      hfToken?: string | null;
      hfRepo?: string | null;
      e2bApiKey?: string;
      rotateWorkerSecret?: boolean;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    newApiToken = (body.apiToken ?? "").trim();
    if (typeof body.hfToken === "string") newHfToken = body.hfToken.trim();

    const result = await redeployUserWorker({
      userId: auth.userId,
      newApiToken: newApiToken || undefined,
      newHfToken: body.hfToken === null ? null : body.hfToken !== undefined ? newHfToken : undefined,
      newHfRepo: body.hfRepo,
      newE2BApiKey: body.e2bApiKey ?? null,
      rotateWorkerSecret: Boolean(body.rotateWorkerSecret),
    });

    return auth.attachCookie(NextResponse.json(result, { status: result.ok ? 200 : 400 }));
  } catch (err) {
    return safeErrorResponse(err, [newApiToken, newHfToken], 400);
  }
}
