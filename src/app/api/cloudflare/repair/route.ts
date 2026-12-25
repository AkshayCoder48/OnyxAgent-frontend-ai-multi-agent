import { NextResponse, type NextRequest } from "next/server";
import { parseDeploymentRecord, repairUserInfrastructure } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stateless repair — re-provisions using the vault record in the body. */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: string;
      e2bApiKey?: string;
      deployment?: Record<string, unknown>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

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

    const result = await repairUserInfrastructure(auth.userId, rec, {
      e2bApiKey: body.e2bApiKey,
    });
    return auth.attachCookie(NextResponse.json(result, { status: result.ok ? 200 : 400 }));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
