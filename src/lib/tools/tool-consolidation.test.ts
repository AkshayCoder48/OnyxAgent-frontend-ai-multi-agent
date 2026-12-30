// @vitest-environment node
/**
 * TOOL-CONSOLIDATION PRD (2026-12-23) — acceptance tests.
 *
 * 1. clear_todo no longer exists; manage_todo carries the clear subtool.
 * 2. Every removed standalone tool is absent from the registry ENTIRELY
 *    (not merely hidden) — listTools() and getTool() both miss it.
 * 3. Terminal + Python execution tools remain functional/registered.
 * 4. Snapshot, skill, browser and persistence infrastructure stays intact.
 * 5. The `schedule` umbrella is gone from the umbrella maps.
 * 6. The system-prompt sources (runtime prompt + Onyx.md manual + digest)
 *    contain no tool-level references to the removed tools and no new
 *    "how to replace them" instructions naming them.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import "@/lib/tools/index"; // side-effect: registers every built-in tool
import { listTools, getTool, isToolHidden } from "@/lib/tools/registry";
import { UMBRELLA_TOOLS } from "@/lib/agent/tool-umbrella";
import { ONYX_MD_DIGEST, ONYX_MD_DIGEST_TOOLS } from "@/lib/agent/onyx-md-digest";
import { ONYX_MD } from "@/lib/agent/onyx-md";
import { webSession as webSessionDriver } from "@/lib/tools/code_web_session";

/** §2 The removed standalone tools. */
const REMOVED = [
  "clear_todo",
  "workspace_time_machine",
  "visual_intelligence",
  "skill_intelligence",
  "browser_intelligence",
  "analyze_js_bundle",
  "autonomous_qa",
  "verify_evidence",
  "video_to_frames",
  "cloud_toolbox",
  "manage_mcp",
  "workflow",
  "schedule_agent_task",
  "list_scheduled_tasks",
  "control_scheduled_task",
  "remove_scheduled_task",
  "start_web_session",
  "manage_web_session",
  "local_ocr",
  "video_tools",
  "image_tools",
  "route_tool",
  "plan_task",
] as const;

const visibleNames = (): string[] => listTools().map((t) => t.name);

describe("Tool-Consolidation PRD §1 — clear_todo", () => {
  it("clear_todo is not registered at all", () => {
    expect(visibleNames()).not.toContain("clear_todo");
    expect(getTool("clear_todo")).toBeUndefined();
  });

  it("manage_todo is registered and advertises the clear action", () => {
    const manage = getTool("manage_todo");
    expect(manage).toBeDefined();
    const schema = manage!.parameters as { properties?: Record<string, { enum?: string[] }> };
    const action = schema.properties?.action;
    expect(action?.enum).toContain("clear");
    expect(manage!.description).toMatch(/clear/i);
  });
});

describe("Tool-Consolidation PRD §2 — removed standalone tools", () => {
  it("none of the removed tools is model-visible OR registered", () => {
    const visible = visibleNames();
    for (const name of REMOVED) {
      expect(visible, `${name} must not be model-visible`).not.toContain(name);
      expect(getTool(name), `${name} must not be registered (not even hidden)`).toBeUndefined();
      expect(ONYX_MD_DIGEST_TOOLS, `${name} must not be in the digest`).not.toContain(name);
    }
  });

  it("the schedule umbrella is gone from the umbrella maps", () => {
    expect(UMBRELLA_TOOLS.schedule).toBeUndefined();
    expect(visibleNames()).not.toContain("schedule");
    expect(ONYX_MD_DIGEST).not.toMatch(/^- schedule /m);
  });
});

describe("Tool-Consolidation PRD §3 — execution capabilities stay", () => {
  it("run_terminal and run_python remain model-visible", () => {
    for (const keeper of ["run_terminal", "run_python"]) {
      const def = getTool(keeper);
      expect(def, `${keeper} must stay registered`).toBeDefined();
      expect(isToolHidden(keeper)).toBe(false);
      expect(visibleNames()).toContain(keeper);
    }
  });
});

describe("Tool-Consolidation PRD §6 — infrastructure stays intact", () => {
  it("snapshot / persistence suite stays registered behind the workspace umbrella", () => {
    for (const t of ["push_workspace", "git_commit", "retrieve_workspace", "git_pull", "compare_snapshots", "restore_snapshot_files", "search_snapshots", "fuse_snapshots"]) {
      expect(getTool(t), `${t} must stay registered`).toBeDefined();
    }
    expect(UMBRELLA_TOOLS.workspace).toContain("push_workspace");
    expect(UMBRELLA_TOOLS.workspace).toContain("compare_snapshots");
  });

  it("skill infrastructure stays (manage_skill / list_skill) and the MCP meta-tool surface stays", () => {
    for (const t of ["manage_skill", "list_skill", "ask_user", "current_datetime", "analyze_workspace"]) {
      expect(getTool(t), `${t} must stay registered`).toBeDefined();
    }
    // mcp_search_tools / mcp_call_tool register PER-TURN via loadMCPTools —
    // their permanent home is the integrations umbrella's action list.
    expect(UMBRELLA_TOOLS.integrations).toContain("mcp_search_tools");
    expect(UMBRELLA_TOOLS.integrations).toContain("mcp_call_tool");
    expect(ONYX_MD_DIGEST_TOOLS).toContain("integrations");
  });

  it("web-session DRIVER infra survives (webSession export, no AI tool registration)", () => {
    // The driver module keeps exporting its helpers for the code tools —
    // importing it must NOT register the removed AI tools.
    expect(webSessionDriver).toBeTruthy();
    expect(webSessionDriver.ensureDriver).toBeTypeOf("function");
    expect(getTool("start_web_session")).toBeUndefined();
    expect(getTool("manage_web_session")).toBeUndefined();
  });
});

describe("Tool-Consolidation PRD §4 — no removed-tool instructions in the prompt sources", () => {
  const runtimeSource = readFileSync(join(process.cwd(), "src/lib/agent/runtime.ts"), "utf8");

  it("runtime.ts contains no tool-level (backticked/quoted) references to removed tools", () => {
    for (const name of REMOVED) {
      // Tool references in the prompt are always backticked or quoted.
      const toolRef = new RegExp("(`|\"|')" + name + "(`|\"|')");
      expect(runtimeSource.match(toolRef), `runtime.ts still references ${name} as a tool`).toBeNull();
    }
  });

  it("the full Onyx.md manual has no compendium row for any removed tool", () => {
    for (const name of REMOVED) {
      expect(ONYX_MD.match(new RegExp("\\| \\*\\*" + name + "\\*\\*")), `Onyx.md still documents ${name}`).toBeNull();
    }
  });

  it("the digest (injected into EVERY system prompt) never lists a removed tool", () => {
    const listed = [...ONYX_MD_DIGEST.matchAll(/^- ([a-z0-9_]+)[ —[]/gm)].map((m) => m[1]!);
    for (const name of REMOVED) {
      expect(listed, `digest still lists ${name}`).not.toContain(name);
    }
  });

  it("the REA skills repository instruction tells the AI to clone the real skills", () => {
    expect(ONYX_MD).toContain("https://github.com/AkshayCoder48/REA_Skill");
    expect(ONYX_MD).toMatch(/git clone --depth 1 https:\/\/github\.com\/AkshayCoder48\/REA_Skill/);
    // PRD 2 §B (2026-12-30): the instruction MIGRATED into Onyx.md — the
    // runtime prompt is now the lightweight bootstrap pointing at the file.
    expect(runtimeSource).toContain("ONYX.MD — YOUR COMPLETE OPERATING MANUAL");
  });
});
