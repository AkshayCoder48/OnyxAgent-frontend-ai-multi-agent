"use client";

/**
 * ANALYZE_JS_BUNDLE tool (PRD §"JavaScript Bundle Intelligence") — the
 * dedicated bundle inspection workflow: inventory → source-map detection →
 * dependency analysis → module mapping → findings report. Operates ONLY on
 * files inside the user's sandbox workspace (authorized assets); secrets
 * are detected but redacted; reconstruction is labeled approximate unless
 * a real source map carried sourcesContent.
 */

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import { analyzeBundle } from "@/lib/bundle/analyzer";

const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const MAX_MAP_BYTES = 6 * 1024 * 1024;

/** Workspace-bounded path: absolute inside /home/user, no traversal. */
function workspacePath(raw: string): string | null {
  const p = raw.trim().replace(/^\/+/, "");
  if (!p || p.includes("..")) return null;
  if (p.startsWith("home/user/")) return "/" + p.slice(5);
  return `/home/user/${p}`;
}

export function registerAnalyzeJsBundleTool(): void {
  registerTool(
    "analyze_js_bundle",
    `Inspect a JavaScript bundle in the workspace (authorized debugging only): inventory (size, minified, container type), framework detection, source-map detection and parsing, webpack/ESM module-boundary mapping, routes, API endpoints, asset refs, styling signatures, dependency hints and redacted secret detection. Produces a structured findings report with an HONESTY section — original source is claimed recovered ONLY when a source map with sourcesContent was actually present; everything else is labeled approximate behavior reconstruction. Use the findings to guide implementation fidelity of a reconstruction.`,
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace path of the bundle (e.g. \"dist/app.js\" or \"uploads/bundle.js\").",
        },
        include_map: {
          type: "boolean",
          description: "Also read `<path>.map` when it exists (default true).",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const path = workspacePath((args as { path: string }).path);
      if (!path) return { error: "invalid path — must be a file inside the workspace (no ..)" };
      const sbx = await chatSandboxForCtx(ctx);
      if (!sbx) return { error: "sandbox not available — a sandbox API key is required" };
      const includeMap = (args as { include_map?: boolean }).include_map !== false;

      const text = await sbx.client.readFile(path);
      if (text === null || text === "") return { error: `file not found or empty: ${path}` };
      if (text.length > MAX_BUNDLE_BYTES) {
        return { error: `bundle exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024}MB analysis cap (${Math.round(text.length / 1024)}KB)` };
      }
      let mapJson: string | null = null;
      if (includeMap) {
        try {
          const m = await sbx.client.readFile(`${path}.map`);
          if (m && m.length > 0 && m.length < MAX_MAP_BYTES) mapJson = m;
        } catch {
          mapJson = null;
        }
      }
      const bytes = new TextEncoder().encode(text.slice(0, 1024 * 1024));
      const report = analyzeBundle({ file: path, bytes, text, sourceMapJson: mapJson });
      return {
        success: true,
        output: {
          report,
          workflow_guidance: [
            "1. Read the honesty block first: is original source recovered, or is this approximate-behavior reconstruction?",
            "2. Frameworks + dependencies → the implementation stack to mirror.",
            "3. Modules/routes/endpoints → application structure to reproduce (compare with any screenshots you have).",
            "4. If secrets were detected: report their TYPE + location only, and recommend rotation — never print values.",
            "5. Build the implementation plan from these findings; never claim original source was recovered unless honesty.source_recovered is true.",
          ],
        },
      };
    },
    false,
    "exec",
  );
}

registerAnalyzeJsBundleTool();
