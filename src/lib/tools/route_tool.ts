"use client";

/**
 * ROUTE_TOOL (PRD §6.3) — the universal tool router as an agent tool:
 * name the CAPABILITY (web_search, file_write, run_code, visual_compare,
 * snapshot, qa, …), pass the operation's arguments, and the router picks
 * the best available tool, executes it, inspects the real output, and
 * falls back to alternatives on failure. Failures are reported honestly.
 */

import { registerTool } from "./registry";
import { routeOperation } from "@/lib/agent/tool-router";

export function registerRouteTool(): void {
  registerTool(
    "route_tool",
    `Universal tool router: execute an operation by CAPABILITY instead of a hardwired tool name. The router finds the tools that provide the capability, tries the best one, inspects the actual output, and falls back to the next candidate on failure. Use when multiple tools can do the job or when a direct tool call failed. Known capabilities: web_search, read_web_page, file_write, file_read, file_list, run_code, screenshot, visual_compare, bundle_analysis, snapshot, qa, skill_discovery, browser_diagnostics, evidence, planning.`,
    {
      type: "object",
      properties: {
        capability: { type: "string", description: "The capability to execute (e.g. \"web_search\", \"file_write\"). Unknown capabilities are matched against tool names/descriptions." },
        arguments: { type: "object", description: "The operation's arguments, as the target tool expects them." },
      },
      required: ["capability", "arguments"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as { capability: string; arguments: Record<string, unknown> };
      if (!a.capability) return { error: "capability is required" };
      const result = await routeOperation(a.capability, a.arguments ?? {}, ctx);
      return {
        success: result.executed,
        output: result,
        error: result.executed ? undefined : result.note,
      };
    },
    false,
    "general",
  );
}

registerRouteTool();
