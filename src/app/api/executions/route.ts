import { NextResponse, type NextRequest } from "next/server";
import { executionManager, type ExecutionJobInput } from "@/lib/execution";
import { authorizeCloudflareRequest, safeErrorResponse } from "../cloudflare/_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const auth = authorizeCloudflareRequest(
      req,
      typeof body.userId === "string" ? body.userId : null,
    );
    if (!auth.ok) return auth.response;

    const config = (body.config && typeof body.config === "object" ? body.config : body) as Record<
      string,
      unknown
    >;
    const submitRes = await executionManager.submitJob({
      jobId: typeof body.executionId === "string" ? body.executionId : undefined,
      userId: auth.userId,
      conversationId: String(config.conversation_id ?? config.conversationId ?? ""),
      workspaceId: String(body.sandboxId ?? config.workspaceId ?? `${auth.userId}__shared`),
      executionMode: "background",
      userMessage: String(config.prompt ?? config.userMessage ?? ""),
      systemPrompt: typeof config.system_prompt === "string" ? config.system_prompt : undefined,
      provider: {
        chatUrl: String(config.chat_url ?? (config.provider as ExecutionJobInput["provider"] | undefined)?.chatUrl ?? ""),
        apiKey: typeof config.api_key === "string" ? config.api_key : (config.provider as ExecutionJobInput["provider"] | undefined)?.apiKey,
        model: String(config.model ?? (config.provider as ExecutionJobInput["provider"] | undefined)?.model ?? ""),
      },
    });
    return auth.attachCookie(
      NextResponse.json({
        ...submitRes,
        executionId: submitRes.jobId,
        status: submitRes.status.toLowerCase(),
      }),
    );
  } catch (err) {
    return safeErrorResponse(err, [], 400);
  }
}

export async function GET(req: NextRequest) {
  try {
    const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
    if (!auth.ok) return auth.response;
    const conversationId = req.nextUrl.searchParams.get("conversationId");
    const jobs = await executionManager.listJobs(auth.userId, conversationId);
    return auth.attachCookie(NextResponse.json({ executions: jobs }));
  } catch (err) {
    return safeErrorResponse(err);
  }
}
