import type { NextRequest } from "next/server";
import { readVpsAuth } from "@/lib/vps/request-auth";
import { runnerCancelJob } from "@/lib/vps/runner-client";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/runner/jobs/:id/cancel — cooperative cancel of a running VPS
 * job (Multi-Runner PRD §6 "Cancelled" status). The worker finishes
 * cleanly (SIGTERM → checkpoint preserved); partial results stay in the
 * event log.
 */
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const auth = readVpsAuth(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "Missing VPS credentials" }, { status: 401 });
  }
  try {
    return NextResponse.json(await runnerCancelJob(auth.config, id));
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Cancel failed" },
      { status: 502 },
    );
  }
}
