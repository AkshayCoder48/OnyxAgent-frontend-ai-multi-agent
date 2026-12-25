import { NextResponse, type NextRequest } from "next/server";
import { provisionCloudflareInfrastructure } from "@/lib/cloudflare";
import { authorizeCloudflareRequest, safeErrorResponse } from "../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let apiToken = "";
  let hfToken = "";
  let e2bApiKey = "";
  try {
    const body = (await req.json()) as {
      userId?: string;
      apiToken?: string;
      accountId?: string;
      hfToken?: string;
      hfRepo?: string;
      e2bApiKey?: string;
      stream?: boolean;
      /** Current vault record's names/secrets so re-provisioning upgrades
       *  resources in place instead of duplicating them. */
      existing?: Record<string, string | null | undefined>;
    };
    const auth = authorizeCloudflareRequest(req, body.userId);
    if (!auth.ok) return auth.response;

    apiToken = (body.apiToken ?? "").trim();
    hfToken = (body.hfToken ?? "").trim();
    e2bApiKey = (body.e2bApiKey ?? "").trim();
    const accountId = (body.accountId ?? "").trim();
    const existing =
      body.existing && typeof body.existing === "object" && (body.existing.workerName || body.existing.queueName)
        ? (body.existing as {
            workerName?: string;
            queueName?: string;
            dlqName?: string;
            hfRepo?: string;
            hfToken?: string;
            workerAuthSecret?: string;
            lastSuccessfulJobAt?: string | null;
          })
        : null;

    if (body.stream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const send = (obj: unknown) => {
            controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
          };
          const result = await provisionCloudflareInfrastructure({
            userId: auth.userId,
            apiToken,
            accountId,
            hfToken: hfToken || undefined,
            hfRepo: body.hfRepo,
            e2bApiKey: e2bApiKey || undefined,
            existing,
            onProgress: (ev) => send({ type: "progress", ...ev }),
          });
          send({ type: "result", ...result });
          controller.close();
        },
      });
      const res = new NextResponse(stream, {
        status: 200,
        headers: { "content-type": "application/x-ndjson; charset=utf-8" },
      });
      return auth.attachCookie(res);
    }

    const result = await provisionCloudflareInfrastructure({
      userId: auth.userId,
      apiToken,
      accountId,
      hfToken: hfToken || undefined,
      hfRepo: body.hfRepo,
      e2bApiKey: e2bApiKey || undefined,
      existing,
    });
    const res = NextResponse.json(result, { status: result.ok ? 200 : 400 });
    return auth.attachCookie(res);
  } catch (err) {
    return safeErrorResponse(err, [apiToken, hfToken, e2bApiKey], 400);
  }
}
