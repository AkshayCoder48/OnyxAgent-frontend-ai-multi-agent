import { NextResponse } from "next/server";
import { isRunnerMode, type RunnerMode } from "@/lib/runner/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/runner — Runner Service capabilities (Multi-Runner PRD §2).
 * The SELECTED mode itself is client-owned state (runner store + persisted
 * per browser); this endpoint reports what the backend supports.
 */
export async function GET() {
  return NextResponse.json({
    ok: true,
    capabilities: ["browser", "vps"] as RunnerMode[],
    features: {
      browser: {
        backgroundExecution: false,
        requiresConnection: false,
      },
      vps: {
        backgroundExecution: true,
        requiresConnection: true,
      },
    },
  });
}

/**
 * POST /api/runner — acknowledge a runner selection (validated; the
 * authoritative mode state lives client-side with the user's browser).
 */
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as { mode?: unknown };
    if (!isRunnerMode(body.mode)) {
      return NextResponse.json({ ok: false, error: "Invalid runner mode" }, { status: 400 });
    }
    return NextResponse.json({
      ok: true,
      mode: body.mode,
      note:
        body.mode === "vps"
          ? "New jobs will execute on the connected VPS. Existing VPS jobs continue independently."
          : "New jobs will execute in this browser session.",
    });
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid body" }, { status: 400 });
  }
}
