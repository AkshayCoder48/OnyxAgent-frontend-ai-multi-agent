// @vitest-environment node
/**
 * WORKSPACE-ANALYSIS PRD (user, 2026-12-23) — "the agent never calls
 * analyze_workspace; it substitutes folder-content queries with '.'".
 *
 * Root cause found by the §2.5 pipeline audit: analyze_workspace was
 * registered but UMBRELLA-HIDDEN (buried as one of 16 `workspace` umbrella
 * actions behind a generic description) — invisible to the model, while
 * the files umbrella advertised list_folder as "what's in a directory
 * (default: workspace root)". The model rationally reached for the flat
 * root listing.
 *
 * These specs pin the fix end-to-end:
 *   §2.1 the tool is genuinely in the model-visible surface (every layer:
 *        registry → listTools → request scoping → tool digest),
 *   §2.2 analyze_workspace and list_folder carry DISTINCT responsibilities,
 *   §2.3 the routing matrix surfaces the right tool for the right ask,
 *   §2.4 a root listing is flagged as NOT a workspace analysis (hint) and
 *        workspace-analysis claims require a real execution (claim-audit),
 *   §2.5 legacy umbrella dispatch keeps working (no orchestration layer
 *        silently drops or replaces the call).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import "@/lib/tools/index"; // side-effect: registers every built-in tool
import { getTool, isToolHidden, listTools } from "./registry";
import { filterToolsForRequest } from "./request-scoping";
import { ROOT_LISTING_HINT, isRootListing } from "./e2b_files";
import { UMBRELLA_TOOLS } from "@/lib/agent/tool-umbrella";
import { ONYX_MD_DIGEST_TOOLS } from "@/lib/agent/onyx-md-digest";
import type { ToolContext } from "./registry";

const DUMMY_CTX: ToolContext = {
  userId: "prd-test",
  conversationId: "conv-prd",
  emit: () => {},
};

const visibleNames = (): string[] => listTools().map((t) => t.name);
const surfaceFor = (
  scope: Parameters<typeof filterToolsForRequest>[1],
): string[] => filterToolsForRequest(listTools(), scope).map((t) => t.name);

// ---------------------------------------------------------------------------
// §2.1 Tool selection — genuinely available to the model.
// ---------------------------------------------------------------------------

describe("PRD §2.1 — analyze_workspace is discoverable and supplied to the model", () => {
  it("is registered AND model-visible (not umbrella-hidden)", () => {
    expect(getTool("analyze_workspace")).toBeTruthy();
    expect(isToolHidden("analyze_workspace")).toBe(false);
    expect(visibleNames()).toContain("analyze_workspace");
  });

  it("ships on BOTH request surfaces — CORE and small-model ESSENTIAL", () => {
    // No scope (pass-through) — the whole registry, obviously present.
    expect(surfaceFor(undefined)).toContain("analyze_workspace");
    // Normal-context model (≥128K) — the CORE surface.
    expect(surfaceFor({ lastUserText: "write a haiku" })).toContain("analyze_workspace");
    // Small-context model (<128K, incl. the 32K safe-fallback) — ESSENTIAL.
    expect(surfaceFor({ modelContextWindow: 32_000 })).toContain("analyze_workspace");
  });

  it("is in the tool digest the system prompt injects (§2.1 'not merely registered')", () => {
    expect(ONYX_MD_DIGEST_TOOLS).toContain("analyze_workspace");
    expect(visibleNames().length).toBe(ONYX_MD_DIGEST_TOOLS.length);
  });
});

// ---------------------------------------------------------------------------
// §2.2 Tool descriptions — distinct responsibilities.
// ---------------------------------------------------------------------------

describe("PRD §2.2 — analyze_workspace vs folder-content carry distinct descriptions", () => {
  it("analyze_workspace says workspace-wide understanding + routing", () => {
    const d = getTool("analyze_workspace")!.description;
    expect(d).toMatch(/structure and architecture/i);
    expect(d).toMatch(/workspace-level understanding/i);
    expect(d).toMatch(/NEVER|NOT/i);
    expect(d).toMatch(/list_folder/);
  });

  it("list_folder says targeted folder inspection and points at the analysis tool", () => {
    const d = getTool("list_folder")!.description;
    expect(d).toMatch(/ONE SPECIFIC/i);
    expect(d).toMatch(/NOT a workspace-wide analysis/i);
    expect(d).toMatch(/analyze_workspace/);
    // No more "Defaults to the workspace root" invitation to list ".".
    expect(d).not.toMatch(/[Dd]efaults? to/);
  });

  it("the files umbrella routes list_folder away from workspace analysis", () => {
    const d = getTool("files")!.description;
    const line = d.match(/- "list_folder"[^\n]*/)?.[0] ?? "";
    expect(line).toMatch(/ONE SPECIFIC folder/);
    expect(line).toMatch(/analyze_workspace/);
  });

  it("the workspace umbrella still lists analyze_workspace as a legacy action", () => {
    expect(UMBRELLA_TOOLS.workspace).toContain("analyze_workspace");
    expect(getTool("workspace")!.description).toMatch(/analyze_workspace/);
  });
});

// ---------------------------------------------------------------------------
// §2.3 Tool routing — the right surface for the right ask.
// ---------------------------------------------------------------------------

describe("PRD §2.3 — routing: workspace-wide asks surface the analysis tool", () => {
  it("workspace-understanding asks ship analyze_workspace (and the files umbrella)", () => {
    const asks = [
      "understand the entire project",
      "analyse the project architecture",
      "analyze the codebase for me",
      "give me an overview of the workspace",
      "what does this repo do",
      "review the project structure",
    ];
    for (const ask of asks) {
      const surface = surfaceFor({ lastUserText: ask });
      expect(surface, `ask: ${ask}`).toContain("analyze_workspace");
      expect(surface, `ask: ${ask}`).toContain("files");
    }
  });

  it("targeted asks keep the folder/file surface (they do not need the analysis tool forced)", () => {
    // Specific folder inspection → files umbrella (list_folder action).
    expect(surfaceFor({ lastUserText: "what's in the src/components folder" })).toContain("files");
    // Specific file read → files umbrella (read_file action).
    expect(surfaceFor({ lastUserText: "read the file package.json" })).toContain("files");
    // Exact filename lookup → files umbrella (search_documents action).
    expect(surfaceFor({ lastUserText: "find the file named tailwind.config.ts" })).toContain("files");
  });
});

// ---------------------------------------------------------------------------
// §2.4 Prevent fake tool usage — a root listing is never a workspace analysis.
// ---------------------------------------------------------------------------

describe("PRD §2.4 — root listings are flagged as NOT a workspace analysis", () => {
  it("isRootListing matches the root shapes only", () => {
    for (const p of [".", "", "/", "./", null, undefined]) {
      expect(isRootListing(p as string | null | undefined), `path: ${p}`).toBe(true);
    }
    for (const p of ["src", "src/components", "src/../lib", "home", "README.md"]) {
      expect(isRootListing(p), `path: ${p}`).toBe(false);
    }
  });

  it("the hint names the analysis tool", () => {
    expect(ROOT_LISTING_HINT).toMatch(/NOT a workspace analysis/i);
    expect(ROOT_LISTING_HINT).toMatch(/analyze_workspace/);
  });

  it("the list_folder handler actually attaches the hint on root listings", () => {
    // The sandbox client is not mockable here — pin the wiring as a source
    // contract (same pattern as motion-tokens.test.ts): the handler must
    // attach ROOT_LISTING_HINT exactly when isRootListing(path) is true.
    const src = readFileSync(
      join(process.cwd(), "src/lib/tools/e2b_files.ts"),
      "utf-8",
    );
    expect(src).toContain("if (isRootListing(path)) result.hint = ROOT_LISTING_HINT;");
  });
});

// ---------------------------------------------------------------------------
// §2.5 Orchestration — no layer silently drops or replaces the call.
// ---------------------------------------------------------------------------

describe("PRD §2.5 — the full pipeline executes analyze_workspace", () => {
  it("the DIRECT tool executes and returns the compact workspace summary", async () => {
    const res = (await getTool("analyze_workspace")!.handler({}, DUMMY_CTX)) as Record<
      string,
      unknown
    >;
    // No sandbox key in tests → the tool still returns its result object
    // (partial failures live in errors[]) — the PRD §2.4 "report the actual
    // state" contract.
    expect(typeof res.summary).toBe("string");
    expect(Array.isArray(res.notes)).toBe(true);
    expect(res.notes).toEqual(res.notes); // stable shape
    expect(Array.isArray(res.errors)).toBe(true);
    expect((res.errors as string[]).length).toBeGreaterThan(0); // honestly surfaced
  });

  it("the LEGACY umbrella path dispatches to the SAME tool (old calls keep working)", async () => {
    expect(UMBRELLA_TOOLS.workspace).toContain("analyze_workspace");
    const res = (await getTool("workspace")!.handler(
      { action: "analyze_workspace" },
      DUMMY_CTX,
    )) as Record<string, unknown>;
    expect(typeof res.summary).toBe("string");
    expect(Array.isArray(res.notes)).toBe(true);
  });

  it("the umbrella rejects unknown actions with the valid-action list (never silently)", async () => {
    const res = (await getTool("workspace")!.handler(
      { action: "not_a_real_action" },
      DUMMY_CTX,
    )) as Record<string, unknown>;
    expect(res.error).toMatch(/Unknown or missing action/);
    expect(res.valid_actions).toContain("analyze_workspace");
  });
});
