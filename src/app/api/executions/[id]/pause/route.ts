import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { execPause } from "@/lib/e2b/exec-controller";
import { execRouteParams, connectSandbox } from "@/lib/e2b/exec-rest";

/** POST /api/executions/:id/pause — PAUSE (user action): freeze the sandbox VM mid-flight — the run is not cancelled. */
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const p = execRouteParams(req);
  if (!p.apiKey) return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  const sandbox = await connectSandbox(p);
  if (!sandbox) return NextResponse.json({ error: "Missing or unreachable sandboxId" }, { status: 400 });
  return NextResponse.json(await execPause(sandbox, { executionId: id }));
}
