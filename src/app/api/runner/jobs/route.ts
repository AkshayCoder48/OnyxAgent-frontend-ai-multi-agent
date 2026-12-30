import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { readVpsAuth } from "@/lib/vps/request-auth";
import { runnerCreateJob, runnerListJobs } from "@/lib/vps/runner-client";
import type { VpsJobConfig } from "@/lib/runner/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST /api/runner/jobs — create a persistent job on the user's VPS
 * (Multi-Runner PRD §5/§6). Fire-and-forget: the job runs inside the VPS
 * runner daemon, fully independent of the browser. Auth via the x-vps-auth
 * BYOK header; the job config (provider, model, seed messages) rides to
 * the VPS over SSH, never persisted on this backend.
 */
export async function POST(req: NextRequest) {
  const auth = readVpsAuth(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "Missing VPS credentials" }, { status: 401 });
  }
  let job: VpsJobConfig;
  try {
    job = (await req.json()) as VpsJobConfig;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid body" }, { status: 400 });
  }
  if (
    !job ||
    typeof job.prompt !== "string" ||
    !job.chatId ||
    !job.conversationId ||
    !job.chatUrl ||
    !job.model
  ) {
    return NextResponse.json(
      { ok: false, error: "Job config is missing required fields (chatId, conversationId, prompt, chatUrl, model)" },
      { status: 400 },
    );
  }
  try {
    const created = await runnerCreateJob(auth.config, job);
    return NextResponse.json(created, { status: created.ok ? 201 : 502 });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error:
          err instanceof Error ? err.message : "The VPS runner could not be reached to create the job",
      },
      { status: 502 },
    );
  }
}

/**
 * GET /api/runner/jobs?conversationId= — list jobs on the VPS (status
 * dashboard / reconnect discovery).
 */
export async function GET(req: NextRequest) {
  const auth = readVpsAuth(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "Missing VPS credentials" }, { status: 401 });
  }
  const conversationId = req.nextUrl.searchParams.get("conversationId") ?? undefined;
  try {
    return NextResponse.json(await runnerListJobs(auth.config, conversationId));
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to list jobs" },
      { status: 502 },
    );
  }
}
