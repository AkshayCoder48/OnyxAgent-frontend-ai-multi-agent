/**
 * UNIVERSAL TOOL ROUTER (PRD §6.3) — for a requested capability, find the
 * available tools that provide it, pick the best one, execute it, inspect
 * the ACTUAL output, and fall back to the next candidate on failure.
 * Registry-driven: multiple tools can provide the same capability and the
 * router chooses intelligently instead of depending on one hardwired name.
 */

import { listTools, getTool, type ToolContext, type ToolDefinition } from "@/lib/tools/registry";

/** Known capability → preferred tool names (first = best). */
export const CAPABILITY_PREFERENCES: Readonly<Record<string, readonly string[]>> = {
  web_search: ["web_search", "web_fetch", "use_browser"],
  read_web_page: ["web_fetch", "use_browser"],
  file_write: ["create_file", "write_file"],
  file_read: ["read_file", "read_file_section"],
  file_list: ["list_folder"],
  run_code: ["run_python", "run_terminal"],
  screenshot: ["use_browser"],
  visual_compare: ["visual_intelligence"],
  bundle_analysis: ["analyze_js_bundle"],
  snapshot: ["workspace_time_machine"],
  qa: ["autonomous_qa"],
  skill_discovery: ["skill_intelligence", "manage_skill"],
  browser_diagnostics: ["browser_intelligence", "use_browser"],
  evidence: ["verify_evidence"],
  planning: ["plan_task"],
};

export interface RouteAttempt {
  tool: string;
  ok: boolean;
  errorSnippet?: string;
}

export interface RouteResult {
  capability: string;
  chosen: string | null;
  executed: boolean;
  attempts: RouteAttempt[];
  result: unknown;
  note: string;
}

/** Score a tool definition against a capability phrase. */
function score(def: ToolDefinition, capability: string): number {
  const cap = capability.toLowerCase();
  const words = cap.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  if (def.name === cap.replace(/\s+/g, "_")) return 100; // exact name
  let score = 0;
  if (def.name.includes(cap.replace(/\s+/g, "_"))) score += 50;
  for (const w of words) {
    if (def.name.includes(w)) score += 25;
    if (def.description.toLowerCase().includes(w)) score += 8;
    if (def.category === w) score += 12;
  }
  return score;
}

export function candidatesFor(capability: string): ToolDefinition[] {
  const preferred = CAPABILITY_PREFERENCES[capability];
  const visible = listTools();
  if (preferred) {
    const byName = new Map(visible.map((t) => [t.name, t]));
    const ranked = preferred.map((n) => byName.get(n)).filter((t): t is ToolDefinition => Boolean(t));
    if (ranked.length > 0) return ranked;
  }
  return visible
    .map((t) => ({ t, s: score(t, capability) }))
    .filter((x) => x.s >= 20)
    .sort((a, b) => b.s - a.s)
    .slice(0, 3)
    .map((x) => x.t);
}

export async function routeOperation(
  capability: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<RouteResult> {
  const candidates = candidatesFor(capability);
  const attempts: RouteAttempt[] = [];
  if (candidates.length === 0) {
    return {
      capability,
      chosen: null,
      executed: false,
      attempts,
      result: null,
      note: `No tool provides capability "${capability}" — report this honestly; do not improvise with an unrelated tool.`,
    };
  }
  for (const def of candidates) {
    try {
      const result = await def.handler(args, ctx);
      const ok =
        result !== null &&
        typeof result === "object" &&
        !("error" in (result as Record<string, unknown>) && (result as Record<string, unknown>).error);
      attempts.push({ tool: def.name, ok });
      if (ok) {
        return {
          capability,
          chosen: def.name,
          executed: true,
          attempts,
          result,
          note: `Executed ${def.name} (attempt ${attempts.length}). Inspect the result yourself before building on it.`,
        };
      }
      const errStr = String((result as Record<string, unknown>).error ?? "").slice(0, 160);
      attempts[attempts.length - 1]!.errorSnippet = errStr;
    } catch (err) {
      attempts.push({
        tool: def.name,
        ok: false,
        errorSnippet: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
      });
    }
  }
  return {
    capability,
    chosen: null,
    executed: false,
    attempts,
    result: null,
    note: `All candidate tools failed: ${attempts.map((t) => `${t.tool} (${t.errorSnippet ?? "error"})`).join("; ")}. Report the failure honestly — do not fabricate a result.`,
  };
}
