import type { NextRequest } from "next/server";
import { readVpsAuth } from "@/lib/vps/request-auth";
import { runnerStream } from "@/lib/vps/runner-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

/**
 * GET /api/runner/jobs/:id/stream?after=N — the browser's live event view
 * into a VPS job (Multi-Runner PRD §7).
 *
 * Proxies the runner daemon's SSE stream over the SSH tunnel: first the
 * REPLAY of every event with i > after (missed while disconnected), then
 * the live tail, then the terminal `done` marker. The cursor (`after`)
 * makes reconnects after a tab close/refresh/resume gap exactly-once —
 * no duplicated tool calls, no duplicated assistant text, no restart from
 * the beginning.
 *
 * The stream is a VIEW: closing it never interrupts the job (the VPS
 * runner keeps executing and recording events durably).
 */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const auth = readVpsAuth(req);
  if (!auth) {
    return new Response("Missing VPS credentials", { status: 401 });
  }
  const after = parseInt(req.nextUrl.searchParams.get("after") || "0", 10) || 0;

  try {
    const upstream = await runnerStream(auth.config, id, after);
    if (!upstream.ok || !upstream.body) {
      return new Response("Runner stream unavailable", { status: 502 });
    }
    // Pass the SSE bytes straight through with no buffering.
    return new Response(upstream.body, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Runner stream failed";
    return new Response(message, { status: 502 });
  }
}
