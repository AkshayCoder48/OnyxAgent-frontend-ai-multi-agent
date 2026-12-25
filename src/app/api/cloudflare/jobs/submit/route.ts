import { NextResponse, type NextRequest } from "next/server";
import { executionManager, type ExecutionJobInput } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let apiKeySecret = "";
  try {
    const body = (await req.json()) as Partial<ExecutionJobInput>;
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    apiKeySecret = body.provider?.apiKey ?? "";
    if (!body.conversationId || !body.workspaceId || !body.userMessage || !body.provider?.chatUrl || !body.provider?.model) {
      return NextResponse.json(
        { error: "Missing required job fields (conversationId, workspaceId, userMessage, provider)" },
        { status: 400 },
      );
    }
    if (!body.worker?.workerUrl || !body.worker?.workerAuthSecret) {
      return NextResponse.json(
        { error: "Cloudflare Worker infrastructure is not connected. Connect Cloudflare in Settings → API Keys first." },
        { status: 400 },
      );
    }

    const result = await executionManager.submitJob({
      ...body,
      userId: auth.userId,
      conversationId: body.conversationId,
      workspaceId: body.workspaceId,
      userMessage: body.userMessage,
      provider: body.provider,
    });

    return auth.attachCookie(NextResponse.json(result, { status: 202 }));
  } catch (err) {
    return safeErrorResponse(err, [apiKeySecret], 400);
  }
}
