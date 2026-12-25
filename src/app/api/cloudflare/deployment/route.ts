import { NextResponse, type NextRequest } from "next/server";
import { parseDeploymentRecord, redeployUserWorker } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stateless: the deployment record lives in the caller's encrypted browser
 * vault, so every request carries it. There is no GET anymore — the UI
 * reads its vault directly (settingsService.getCloudflareDeployment).
 */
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
      /** Current vault record (required — supplies worker names + secrets). */
      deployment?: Record<string, unknown>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    newApiToken = (body.apiToken ?? "").trim();
    if (typeof body.hfToken === "string") newHfToken = body.hfToken.trim();

    const { rec, missing } = parseDeploymentRecord(body.deployment ?? null);
    if (missing.length) {
      return auth.attachCookie(
        NextResponse.json(
          {
            ok: false,
            error: `Cloudflare deployment record is incomplete (missing: ${missing.join(", ")}). Re-provision from Settings → API Keys.`,
          },
          { status: 400 },
        ),
      );
    }

    const result = await redeployUserWorker({
      record: rec,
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
