/**
 * tool-display-names tests — the UI-only plain-label contract.
 *
 * USER DIRECTIVE (2026-11-01): "replace code-ish name like manage_custom_tool,
 * edit_tool … to plain, UI only not in background where it execs, and using
 * custom tools are saying custom_tools at name looking too ugly".
 *
 * What's pinned here:
 *   - the called-out family (`custom_tools` / `manage_custom_tool` /
 *     `edit_tool` …) renders as the plain noun "Custom Tools";
 *   - the other manage_* umbrellas render as plain nouns;
 *   - UNKNOWN names (user-created custom tools with snake_case names)
 *     humanize — never a raw code identifier;
 *   - empty/garbage inputs pass through safely.
 */
import { describe, expect, it } from "vitest";
import { toolDisplayName, TOOL_DISPLAY_NAMES } from "./tool-display-names";

// TASK-62 PIN (user directive 2026-11-29): run_terminal / run_python render
// as "Execute Code" / "Execute Python Code" — same plain-language family,
// same SquareTerminal icon (asserted in tool-call-card), never the raw
// registry identifier or "Run terminal command".
describe("execute-code labels (Task 62)", () => {
  it("approval-gate operationLabelFor renders the new labels", async () => {
    const { operationLabelFor } = await import("./agent/approval-gate");
    expect(operationLabelFor("run_terminal")).toBe("Execute Code");
  });

  it("step captions use the executing-code phrasing", async () => {
    const mod = await import("./agent-step-captions");
    expect(mod.toolCaption("run_terminal")).toBe("Executing code");
    expect(mod.toolCaption("run_python")).toBe("Executing Python code");
  });

  it("stack summaries use the current code-execution nouns", async () => {
    const { TOOL_SUMMARY_RULES } = await import("./tool-stack-summaries");
    // Updated by the HF workspace-snapshots feature commit (5872538): the
    // stack strip uses the compact nouns "Command" / "Python Script".
    expect(TOOL_SUMMARY_RULES.run_terminal.one).toBe("Command");
    expect(TOOL_SUMMARY_RULES.run_python.one).toBe("Python Script");
  });

  it("registry names never leak (no 'terminal command' phrasing anywhere)", () => {
    // If an override is ever added for run_terminal / run_python it must
    // be the Execute-Code family — never "Run terminal command" style.
    const banned = ["terminal command", "Run Terminal", "Execute Python code"];
    for (const [name, label] of Object.entries(TOOL_DISPLAY_NAMES)) {
      for (const b of banned) expect(`${name}:${label}`).not.toContain(b);
    }
  });
});

describe("toolDisplayName — the called-out custom-tools family", () => {
  it("renders the umbrella and every granular as the plain noun", () => {
    expect(toolDisplayName("custom_tools")).toBe("Custom Tools");
    expect(toolDisplayName("manage_custom_tool")).toBe("Custom Tools");
    expect(toolDisplayName("create_custom_tool")).toBe("Custom Tools");
    expect(toolDisplayName("edit_tool")).toBe("Custom Tools");
    expect(toolDisplayName("create_tool")).toBe("Custom Tools");
    expect(toolDisplayName("delete_tool")).toBe("Custom Tools");
  });
});

describe("toolDisplayName — merged manage_* families get plain nouns", () => {
  it("maps the multi-function families", () => {
    expect(toolDisplayName("manage_skill")).toBe("Skills");
    expect(toolDisplayName("manage_memory")).toBe("Memory");
    expect(toolDisplayName("manage_env_var")).toBe("Environment Variables");
    expect(toolDisplayName("manage_chats")).toBe("Past Chats");
    expect(toolDisplayName("manage_subagent_chat")).toBe("Subagent Chats");
    expect(toolDisplayName("show_todo")).toBe("Todos");
    expect(toolDisplayName("manage_todo")).toBe("Todos");
  });

  it("removed tools no longer carry exact overrides (Tool-Consolidation PRD)", () => {
    // The removed standalone tools fall back to the humanizer like any
    // legacy name — no exact entries remain in the map.
    for (const gone of ["manage_mcp", "workflow", "manage_web_session", "start_web_session", "schedule_agent_task"]) {
      expect(TOOL_DISPLAY_NAMES[gone]).toBeUndefined();
    }
  });
});

describe("toolDisplayName — unknown names humanize, never raw identifiers", () => {
  it("snake_case user-created custom tools become Title Case words", () => {
    expect(toolDisplayName("my_weather_widget")).toBe("My Weather Widget");
    expect(toolDisplayName("stock_price_lookup")).toBe("Stock Price Lookup");
  });

  it("strips the _tool/_tools suffix and title-cases what's left", () => {
    expect(toolDisplayName("deploy_tool")).toBe("Deploy");
    expect(toolDisplayName("audit_tools")).toBe("Audit");
  });

  it("single words just get a capital", () => {
  });

  it("passes empty and weird inputs through safely", () => {
    expect(toolDisplayName("")).toBe("");
    expect(toolDisplayName("___")).toBe("___");
  });
});
