import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { readVpsAuth } from "@/lib/vps/request-auth";
import { runnerGetJob } from "@/lib/vps/runner-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/runner/jobs/:id — one job's durable record (status poll /
 * landing fetch). The backend is authoritative; polling only observes,
 * it never drives the job (the VPS runner owns execution).
 */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const auth = readVpsAuth(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "Missing VPS credentials" }, { status: 401 });
  }
  try {
    return NextResponse.json(await runnerGetJob(auth.config, id));
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to read the job" },
      { status: 502 },
    );
  }
}
