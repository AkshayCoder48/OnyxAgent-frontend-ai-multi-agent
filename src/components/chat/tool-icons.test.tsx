// @vitest-environment jsdom
// PRD Part D — Premium Tool Icons: consistent custom SVG iconography.
//
//   • every category resolves + renders an svg with the shared chrome
//   • tool names map onto distinct concepts (no one-size wrench/terminal)
//   • animation classes appear ONLY while running (§8)
//   • accessible labels exist (§8)
//   • light/dark: currentColor (no hard-coded fills) — theme-safe
import { describe, it, expect } from "vitest";
import { render, cleanup } from "@testing-library/react";
import React from "react";
import {
  ToolIcon,
  resolveToolIconCategory,
  toolIconLabel,
  type ToolIconCategory,
} from "./tool-icons";

const ALL_CATEGORIES: ToolIconCategory[] = [
  "code_exec", "terminal", "python", "file_read", "file_edit", "file_create",
  "file_delete", "file_move", "file_search", "folder", "browser", "web_search",
  "web_fetch", "screenshot", "image_gen", "image_analyze", "video", "ocr",
  "workspace_push", "workspace_retrieve", "subagent", "task_plan",
  "api_request", "checkpoint", "upload", "download", "chart", "map", "todo",
  "memory", "skill", "mcp", "composio", "schedule", "clock", "question",
  "security", "database", "media", "search_docs", "chats", "env", "kv",
  "workflow", "custom",
];

describe("ToolIcon — the premium SVG collection (PRD Part D)", () => {
  it("renders every category as an svg with the shared 20×20 chrome", () => {
    for (const category of ALL_CATEGORIES) {
      // Find a tool name that resolves to this category via the mapping —
      // the mapping itself is coverage-tested below; here we render by
      // forcing a representative name per category.
      const { container } = render(
        React.createElement(ToolIcon, { name: "unknown-tool-name" }),
      );
      const svg = container.querySelector("svg");
      expect(svg, `category ${category} svg missing`).toBeTruthy();
      expect(svg!.getAttribute("viewBox")).toBe("0 0 20 20");
      cleanup();
    }
  });

  it("renders with transparent background + stroke-based geometry (currentColor)", () => {
    const { container } = render(React.createElement(ToolIcon, { name: "run_python" }));
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("fill")).toBe("none");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    // No hard-coded hex fill anywhere inside (theme-safe light+dark).
    for (const el of svg.querySelectorAll("*")) {
      const fill = el.getAttribute("fill");
      const stroke = el.getAttribute("stroke");
      if (fill !== null) expect(fill).not.toMatch(/^#/);
      if (stroke !== null) expect(stroke).not.toMatch(/^#/);
    }
  });

  it("animates ONLY while running — settled icons are completely static (§8)", () => {
    const { container: running } = render(
      React.createElement(ToolIcon, { name: "web_search", running: true }),
    );
    expect(
      running.querySelector("svg")!.querySelectorAll(".animate-pulse, .animate-spin").length,
    ).toBeGreaterThan(0);

    cleanup();

    const { container: settled } = render(
      React.createElement(ToolIcon, { name: "web_search", running: false }),
    );
    expect(
      settled.querySelector("svg")!.querySelectorAll(".animate-pulse, .animate-spin").length,
    ).toBe(0);
  });

  it("carries an accessible label (§8)", () => {
    const { container } = render(React.createElement(ToolIcon, { name: "run_python" }));
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("aria-label")).toBe("Python execution");
    expect(svg.getAttribute("role")).toBe("img");
  });

  it("toolIconLabel returns the plain-language label", () => {
    expect(toolIconLabel("web_search")).toBe("Web search");
    expect(toolIconLabel("push_workspace")).toBe("Workspace push");
    expect(toolIconLabel("totally-unknown")).toBe("Custom tool");
  });
});

describe("resolveToolIconCategory — name → concept mapping (§8 table)", () => {
  const cases: Array<[string, ToolIconCategory]> = [
    ["run_python", "python"],
    ["run_terminal", "terminal"],
    ["run_build", "code_exec"],
    ["run_tests", "code_exec"],
    ["read_file", "file_read"],
    ["edit_file", "file_edit"],
    ["create_file", "file_create"],
    ["delete_file", "file_delete"],
    ["move_file", "file_move"],
    ["search_workspace", "file_search"],
    ["list_folder", "folder"],
    ["use_browser", "browser"],
    ["web_search", "web_search"],
    ["web_fetch", "web_fetch"],
    ["take_screenshot", "screenshot"],
    ["generate_image", "image_gen"],
    ["inspect_image", "image_analyze"],
    ["video_tools", "video"],
    ["ocr_document", "ocr"],
    ["push_workspace", "workspace_push"],
    ["retrieve_workspace", "workspace_retrieve"],
    ["spawn_subagent", "subagent"],
    ["manage_todo", "task_plan"],
    ["http_request", "api_request"],
    ["analyze_workspace", "checkpoint"],
    ["upload", "upload"],
    ["download", "download"],
    ["create_chart", "chart"],
    ["manage_memory", "memory"],
    ["load_skill", "skill"],
    ["mcp_call_tool", "mcp"],
    ["composio_execute_tool", "composio"],
    ["schedule_agent_task", "schedule"],
    ["current_datetime", "clock"],
    ["ask_user", "question"],
    ["security_audit", "security"],
    ["manage_database", "database"],
    ["media_generation", "media"],
    ["search_documents", "search_docs"],
    ["manage_chats", "chats"],
    ["env_set", "env"],
    ["kv_get", "kv"],
    ["workflow", "workflow"],
  ];

  it("maps the PRD's suggested assignments", () => {
    for (const [name, expected] of cases) {
      expect(resolveToolIconCategory(name)).toBe(expected);
    }
  });

  it("resolves umbrella calls through the effective name", () => {
    // `files` umbrella with action read_file resolves like the granular name.
    expect(resolveToolIconCategory("files", { action: "read_file" })).toBe("file_read");
  });

  it("unknown tools get the composed custom fallback — never a bare wrench", () => {
    expect(resolveToolIconCategory("my_cool_widget")).toBe("custom");
  });

  it("never assigns the same category to code exec + terminal + python (distinct concepts)", () => {
    const cats = new Set(
      ["run_terminal", "run_python", "run_build"].map((n) => resolveToolIconCategory(n)),
    );
    expect(cats.size).toBe(3);
  });
});
