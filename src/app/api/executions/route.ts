import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { execCreate, execList } from "@/lib/e2b/exec-controller";
import { execRouteParams, connectSandbox, resolveApiKey } from "@/lib/e2b/exec-rest";
import { Sandbox } from "@e2b/code-interpreter";

/**
 * POST /api/executions — CREATE (fire-and-forget): persist the execution
 * record (full association tuple) BEFORE dispatch, spawn the detached
 * runner inside the addressed E2B sandbox, and return the immediate
 * acknowledgement {executionId, status:"queued"|"running"}. Never waits
 * for the agent. (Primary creation stays on /api/sandbox's exec_create —
 * same controller — when a fresh sandbox must be minted; this facade
 * addresses an existing sandbox by id.)
 */
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  // Gated (server-key-gate): BYOK passes through; the operator env key only
  // serves same-origin / app-token / local callers.
  const apiKey = resolveApiKey(body.apiKey, req);
  if (!apiKey) return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  const sandboxId = typeof body.sandboxId === "string" ? body.sandboxId : null;
  const config = body.config;
  if (!config || typeof config !== "object") {
    return NextResponse.json({ error: "Missing config" }, { status: 400 });
  }
  if (!sandboxId) {
    return NextResponse.json(
      { error: "sandboxId required for facade creation (the primary exec_create mints fresh sandboxes)" },
      { status: 400 },
    );
  }
  let sandbox: import("@e2b/code-interpreter").Sandbox;
  try {
    sandbox = await Sandbox.connect(sandboxId, { apiKey });
  } catch (e) {
    return NextResponse.json(
      { error: `Cannot reach sandbox: ${e instanceof Error ? e.message : String(e)}` },
      { status: 502 },
    );
  }
  const executionId =
    typeof body.executionId === "string" ? body.executionId : undefined;
  const result = await execCreate(sandbox, { executionId, config: config as Record<string, unknown> });
  return NextResponse.json({
    executionId: result.executionId,
    sandboxId: result.sandboxId,
    status: result.queued === true ? "queued" : result.started === false ? "failed" : "running",
    ...result,
  });
}

/** GET /api/executions?conversationId=... — list executions for a chat. */
export async function GET(req: NextRequest) {
  const p = execRouteParams(req);
  if (!p.apiKey) return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  const conversationId = req.nextUrl.searchParams.get("conversationId");
  const sandbox = await connectSandbox(p);
  if (!sandbox) return NextResponse.json({ error: "Missing or unreachable sandboxId" }, { status: 400 });
  const result = await execList(sandbox, { conversationId: conversationId ?? undefined, limit: 50 });
  return NextResponse.json(result);
}
