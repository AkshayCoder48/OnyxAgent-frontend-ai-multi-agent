import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { readVpsAuth } from "@/lib/vps/request-auth";
import {
  restartRunner,
  stopRunner,
  startRunner,
  verifyRunner,
} from "@/lib/vps/runner-control";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST /api/runner/control — Runner controls (Multi-Runner PRD §10):
 * restart | stop | start | verify. Destructive confirmation happens in the
 * UI before the request reaches here.
 */
export async function POST(req: NextRequest) {
  const auth = readVpsAuth(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "Missing VPS credentials" }, { status: 401 });
  }
  let action = "";
  try {
    const body = (await req.json()) as { action?: string };
    action = body.action ?? "";
  } catch {
    /* fallthrough */
  }
  try {
    switch (action) {
      case "restart":
        return NextResponse.json(await restartRunner(auth.config));
      case "stop":
        return NextResponse.json(await stopRunner(auth.config));
      case "start":
        return NextResponse.json(await startRunner(auth.config));
      case "verify":
        return NextResponse.json(await verifyRunner(auth.config));
      default:
        return NextResponse.json(
          { ok: false, error: "Unknown action — expected restart|stop|start|verify" },
          { status: 400 },
        );
    }
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Runner control failed" },
      { status: 502 },
    );
  }
}
