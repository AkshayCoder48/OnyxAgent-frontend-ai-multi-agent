import { NextResponse, type NextRequest } from "next/server";
import { parseDeploymentRecord, updateWorkerSecrets } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Lightweight key sync: push the caller's E2B / HF keys into the EXISTING
 * Worker as secrets (Cloudflare per-secret PUT — new script version, code
 * and bindings preserved). No re-provision, no delete. The vault record
 * arrives in the body; the updated record is returned for the client to
 * persist.
 */
export async function POST(req: NextRequest) {
  let e2bApiKey = "";
  let hfToken = "";
  try {
    const body = (await req.json()) as {
      userId?: string;
      e2bApiKey?: string;
      hfToken?: string;
      deployment?: Record<string, unknown>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    e2bApiKey = (body.e2bApiKey ?? "").trim();
    hfToken = (body.hfToken ?? "").trim();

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

    const result = await updateWorkerSecrets({
      record: rec,
      e2bApiKey: e2bApiKey || undefined,
      hfToken: hfToken || undefined,
    });
    return auth.attachCookie(
      NextResponse.json(
        {
          ok: result.ok,
          record: result.record,
          deployment: result.deployment,
          health: result.health,
          error: result.error,
        },
        { status: result.ok ? 200 : 400 },
      ),
    );
  } catch (err) {
    return safeErrorResponse(err, [e2bApiKey, hfToken], 400);
  }
}
