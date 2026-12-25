import { NextResponse, type NextRequest } from "next/server";
import { parseWorkerContext, type WorkerDeploymentContext } from "@/lib/cloudflare/deployment-record";
import { executionManager, isTerminalJobStatus } from "@/lib/execution";
import { authorizeCloudflareRequest } from "../../_shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST — preferred: the worker context (from the caller's browser vault)
 * arrives in the body, so events are read from the live Worker even on
 * deployments without DATABASE_URL. EventSource cannot send a body (and
 * query params would leak the signing secret into server logs — the same
 * reason the sandbox lane moved to fetch streaming), so the client uses a
 * fetch-based POST stream reader. GET remains as a mirror-only fallback.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as {
    userId?: string;
    jobId?: string;
    after?: number;
    stream?: boolean;
    worker?: Record<string, unknown>;
  };
  const auth = authorizeCloudflareRequest(req, body.userId);
  if (!auth.ok) return auth.response;

  const jobId = body.jobId;
  const afterSeq = Number(body.after ?? 0) || 0;
  const worker = parseWorkerContext(body.worker ?? null);
  const wantsSse =
    body.stream === true || (req.headers.get("accept") ?? "").includes("text/event-stream");

  if (!jobId) {
    return NextResponse.json({ error: "jobId is required" }, { status: 400 });
  }

  if (!wantsSse) {
    const [job, events] = await Promise.all([
      executionManager.getJobStatus(auth.userId, jobId, worker),
      executionManager.getJobEvents(auth.userId, jobId, afterSeq, worker),
    ]);
    if (!job) return auth.attachCookie(NextResponse.json({ error: "Job not found" }, { status: 404 }));
    return auth.attachCookie(NextResponse.json({ job, events }));
  }

  const stream = makeEventStream(auth.userId, jobId, afterSeq, worker, req.signal.aborted);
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
    if (!job) return auth.attachCookie(NextResponse.json({ error: "Job not found" }, { status: 404 }));
    return auth.attachCookie(NextResponse.json({ job, events }));
  }

  const stream = makeEventStream(auth.userId, jobId, afterSeq, null, req.signal.aborted);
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

function makeEventStream(
  userId: string,
  jobId: string,
  afterSeq: number,
  worker: WorkerDeploymentContext | null,
  aborted: boolean,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      let cursor = afterSeq;
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      const started = Date.now();
      try {
        while (!aborted && Date.now() - started < 55_000) {
          const events = await executionManager.getJobEvents(userId, jobId, cursor, worker ?? undefined);
          for (const ev of events) {
            send(ev.type, ev);
            if (ev.seq > cursor) cursor = ev.seq;
          }
          const job = await executionManager.getJobStatus(userId, jobId, worker ?? undefined);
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
}
