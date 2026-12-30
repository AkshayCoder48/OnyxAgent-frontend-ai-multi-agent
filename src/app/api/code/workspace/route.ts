import { NextResponse, type NextRequest } from "next/server";
import { getWorkspace } from "@/lib/agent/code-workspace";
import { gateServerEnvKey } from "@/lib/server-key-gate";
import { checkRateLimit, clientIpFrom, tooManyRequests } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Workspace files listing for the Code Mode creation prompt (@file tagging)
 * and the header. Read-only — writes happen through the agent's tools.
 *
 * GATE (2026-12-21 hacker-audit): any anonymous caller could enumerate any
 * workspace's file names/sizes. The listing serves the app's own Code-mode
 * UI (same-origin browser), so the server-key gate applies.
 */
export async function GET(request: NextRequest) {
  if (!gateServerEnvKey(request).allowed) {
    return NextResponse.json(
      { error: "This endpoint is only available to the app itself." },
      { status: 403 },
    );
  }
  const rl = checkRateLimit(`code-ws:${clientIpFrom(request)}`, 120, 60_000);
  if (!rl.ok) return tooManyRequests(rl.retryAfterSec);
  const workspace = request.nextUrl.searchParams.get("workspace");
  const workspaceId = workspace && workspace.trim().length > 0 ? workspace.trim() : null;
  if (!workspaceId) {
    return NextResponse.json({ error: "A workspace id is required." }, { status: 400 });
  }
  const ws = await getWorkspace(workspaceId);
  // Object.keys guarantees each path exists — `?? 0` only satisfies
  // noUncheckedIndexedAccess.
  const files = Object.keys(ws.files)
    .sort()
    .map((path) => ({ path, bytes: ws.files[path]?.length ?? 0 }));
  return NextResponse.json({
    files,
    fileCount: files.length,
    appMeta: ws.appMeta,
    updatedAt: ws.updatedAt,
  });
}
