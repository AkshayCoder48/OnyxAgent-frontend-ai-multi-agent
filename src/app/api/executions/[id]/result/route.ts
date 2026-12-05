import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { execGet } from "@/lib/e2b/exec-controller";
import { execRouteParams, connectSandbox } from "@/lib/e2b/exec-rest";

/** GET /api/executions/:id/result — the terminal result (null until
 *  durably persisted; completed responses appear ONLY after persistence). */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const p = execRouteParams(req);
  if (!p.apiKey) return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  const sandbox = await connectSandbox(p);
  if (!sandbox) return NextResponse.json({ error: "Missing or unreachable sandboxId" }, { status: 400 });
  const state = await execGet(sandbox, { executionId: id });
  return NextResponse.json({
    executionId: id,
    terminal: state.terminal ?? false,
    result: (state.result as Record<string, unknown> | null) ?? null,
  });
}
