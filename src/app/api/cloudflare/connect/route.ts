import { NextResponse, type NextRequest } from "next/server";
import { CloudflareApiClient } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let apiToken = "";
  try {
    const body = (await req.json()) as {
      userId?: string;
      apiToken?: string;
      accountId?: string;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    apiToken = (body.apiToken ?? "").trim();
    const accountId = (body.accountId ?? "").trim();
    const client = new CloudflareApiClient(apiToken, accountId);
    const result = await client.verifyPermissions();

    const res = NextResponse.json(result, { status: result.valid ? 200 : 400 });
    return auth.attachCookie(res);
  } catch (err) {
    return safeErrorResponse(err, [apiToken], 400);
  }
}
