import { NextResponse, type NextRequest } from "next/server";
import { executionManager, isTerminalJobStatus } from "@/lib/execution";
import { authorizeCloudflareRequest } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
  if (!auth.ok) return auth.response;

  const jobId = req.nextUrl.searchParams.get("jobId");
  const afterSeq = Number(req.nextUrl.searchParams.get("after") ?? "0") || 0;
  const wantsSse =
    req.nextUrl.searchParams.get("stream") === "1" ||
    (req.headers.get("accept") ?? "").includes("text/event-stream");

  if (!jobId) {
    return NextResponse.json({ error: "jobId query parameter is required" }, { status: 400 });
  }

  if (!wantsSse) {
    const [job, events] = await Promise.all([
      executionManager.getJobStatus(auth.userId, jobId),
      executionManager.getJobEvents(auth.userId, jobId, afterSeq),
    ]);
    if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
    return auth.attachCookie(NextResponse.json({ job, events }));
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let cursor = afterSeq;
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      const started = Date.now();
      try {
        while (!req.signal.aborted && Date.now() - started < 55_000) {
          const events = await executionManager.getJobEvents(auth.userId, jobId, cursor);
          for (const ev of events) {
            send(ev.type, ev);
            if (ev.seq > cursor) cursor = ev.seq;
          }
          const job = await executionManager.getJobStatus(auth.userId, jobId);
          if (!job) {
            send("error", { message: "Job not found" });
            break;
          }
          send("status", { status: job.status, checkpointId: job.checkpointId, round: job.currentRound });
          if (isTerminalJobStatus(job.status)) {
            send("done", { status: job.status, job });
            break;
          }
          await new Promise((r) => setTimeout(r, 1200));
        }
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          // stream already closed
        }
      }
    },
  });

  const res = new NextResponse(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
  return auth.attachCookie(res);
}
