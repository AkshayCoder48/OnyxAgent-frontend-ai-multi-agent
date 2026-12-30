import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { readVpsAuth } from "@/lib/vps/request-auth";
import { closeConnection, connectionIdFor } from "@/lib/vps/connection-registry";
import { stopRunner } from "@/lib/vps/runner-control";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST /api/runner/disconnect — "Disconnect VPS" / "Remove VPS
 * Configuration" (Multi-Runner PRD §10).
 *
 * action: "disconnect" — close the server-side session + stop the runner
 *   (job records + workspace data are preserved; reconnect any time).
 * action: "remove" — same as disconnect; the CLIENT additionally drops its
 *   vault-encrypted SSH config. Destructive actions require the client's
 *   explicit confirmation before reaching this endpoint.
 */
export async function POST(req: NextRequest) {
  const auth = readVpsAuth(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "Missing VPS credentials" }, { status: 401 });
  }
  let action = "disconnect";
  try {
    const body = (await req.json().catch(() => ({}))) as { action?: string };
    if (body.action === "remove") action = "remove";
  } catch {
    /* default disconnect */
  }
  const connectionId = connectionIdFor(auth.config);
  try {
    const stopped = await stopRunner(auth.config);
    closeConnection(connectionId);
    return NextResponse.json({
      ok: true,
      action,
      detail:
        action === "remove"
          ? "Runner stopped and the server session closed. Your stored SSH configuration was removed from this browser."
          : stopped.detail,
    });
  } catch (err) {
    // The runner may already be gone — still close the session.
    closeConnection(connectionId);
    return NextResponse.json({
      ok: true,
      action,
      detail:
        err instanceof Error
          ? `Disconnected (runner stop did not fully succeed: ${err.message})`
          : "Disconnected",
    });
  }
}
