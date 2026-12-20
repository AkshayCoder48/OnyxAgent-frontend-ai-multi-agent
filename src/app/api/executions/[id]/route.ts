import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { execGet } from "@/lib/e2b/exec-controller";
import { execRouteParams, connectSandbox } from "@/lib/e2b/exec-rest";

/** GET /api/executions/:id — the execution record (meta + result +
 *  liveness). Poll this while active; stop when terminal. The backend is
 *  authoritative — polling only observes, it never drives the run. */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const p = execRouteParams(req);
  if (!p.apiKey) return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  const sandbox = await connectSandbox(p);
  if (!sandbox) return NextResponse.json({ error: "Missing or unreachable sandboxId" }, { status: 400 });
  const includeHistory = req.nextUrl.searchParams.get("includeHistory") === "true";
  return NextResponse.json(await execGet(sandbox, { executionId: id, includeHistory }));
}
