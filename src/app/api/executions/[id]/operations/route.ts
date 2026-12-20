import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { execOperations } from "@/lib/e2b/exec-controller";
import { execRouteParams, connectSandbox } from "@/lib/e2b/exec-rest";

/** GET /api/executions/:id/operations — See Raw: the actually-recorded API
 *  operations (AI provider requests + tool executions; secrets masked). */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const p = execRouteParams(req);
  if (!p.apiKey) return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  const sandbox = await connectSandbox(p);
  if (!sandbox) return NextResponse.json({ error: "Missing or unreachable sandboxId" }, { status: 400 });
  return NextResponse.json(await execOperations(sandbox, { executionId: id }));
}
