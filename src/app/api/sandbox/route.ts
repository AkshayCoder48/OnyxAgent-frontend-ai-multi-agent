import { exec as execCb } from "node:child_process";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { NextResponse, type NextRequest } from "next/server";

// ============================================================================
// LOCAL WORKSPACE SANDBOX — the minimal server-side exec lane.
//
// Frontend-only architecture: the Cloudflare Worker orchestration, the job
// manager, the SSE bridge and the scheduler that used to live in this route
// are RETIRED (the agent loop executes in the browser). What remains is the
// one consumer that still needs this route: the unified SEARCH egress
// (/api/search → lib/search/yandex-sandbox.ts + ddg-e2b.ts) self-calls this
// route's `exec` action to run its search scripts on the app server's local
// workspace (self-hosted deployments; serverless falls back to the direct
// providers). The browser never calls this route directly.
// ============================================================================

const execAsync = promisify(execCb);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WORKSPACES_ROOT = path.join(os.tmpdir(), "onyx-workspaces");

function safeWorkspaceId(userId: string, conversationId?: string | null, mode?: string): string {
  const raw =
    mode === "separate" && conversationId
      ? `${userId}__${conversationId}`
      : `${userId}__shared`;
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
}

function ensureWorkspaceRoot(workspaceKey: string): string {
  const dir = path.join(WORKSPACES_ROOT, workspaceKey);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Resolve the acting user id: the explicit body/header id (the search
 *  route's self-call), a best-effort default for anonymous local use. The
 *  id only names the LOCAL tmp workspace directory — no secret, no
 *  cross-user surface (every workspace is confined to its own tmp dir). */
function resolveLocalUserId(req: NextRequest, explicitUserId?: string | null): string {
  const clean = (explicitUserId ?? req.headers.get("x-onyx-user-id") ?? "").trim();
  return clean || "local-owner";
}

/** GET — health/no-op probe (kept so legacy callers get a JSON answer). */
export async function GET() {
  return NextResponse.json({
    ok: true,
    lane: "local-workspace",
  });
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const action = String(body.action ?? "");
  const args = (body.args && typeof body.args === "object" ? body.args : {}) as Record<string, unknown>;
  const conversationId = typeof body.conversationId === "string" ? body.conversationId : null;
  const mode = typeof body.sandboxMode === "string" ? body.sandboxMode : "shared";

  const userId = resolveLocalUserId(req, typeof body.userId === "string" ? body.userId : null);
  const workspaceId =
    (typeof body.sandboxId === "string" && body.sandboxId.trim()) ||
    safeWorkspaceId(userId, conversationId, mode);
  const wsRoot = ensureWorkspaceRoot(workspaceId);

  switch (action) {
    case "create":
    case "keepalive": {
      return NextResponse.json({ ok: true, sandboxId: workspaceId });
    }
    case "exec": {
      const command = String(args.command ?? "").trim();
      if (!command) return NextResponse.json({ error: "command required" }, { status: 400 });
      const cwdArg = typeof args.cwd === "string" ? args.cwd : "";
      const cwd = cwdArg
        ? path.resolve(wsRoot, cwdArg.replace(/^\/+/, "").replace(/\.{2,}/g, "")) 
        : wsRoot;
      if (cwd !== wsRoot && !cwd.startsWith(`${wsRoot}${path.sep}`)) {
        return NextResponse.json({ error: `Path outside workspace root: ${cwdArg}` }, { status: 400 });
      }
      const timeoutMs = Math.min(Number(args.timeout ?? 60) * 1000 || 60_000, 600_000);
      try {
        const { stdout, stderr } = await execAsync(command, { cwd, timeout: timeoutMs });
        return NextResponse.json({ sandboxId: workspaceId, stdout, stderr, exit_code: 0 });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
        return NextResponse.json({
          sandboxId: workspaceId,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? (e.message || "Command failed"),
          exit_code: typeof e.code === "number" ? e.code : 1,
        });
      }
    }
    default: {
      return NextResponse.json(
        { error: `Unknown action "${action}" — this route only serves the local workspace exec lane.` },
        { status: 400 },
      );
    }
  }
}
