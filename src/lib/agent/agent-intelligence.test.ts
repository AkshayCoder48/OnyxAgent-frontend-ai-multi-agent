import { describe, expect, it, beforeEach, afterAll } from "vitest";
import { candidatesFor, routeOperation, CAPABILITY_PREFERENCES } from "./tool-router";
import { registerTool, unregisterTool, clearTools, getTool, type ToolContext } from "@/lib/tools/registry";
import { suggestRoles, SUBAGENT_ROLES } from "./subagent-roles";
import { planTask } from "@/lib/planning/task-planner";

const CTX = { userId: "u1", emit: () => {} } as unknown as ToolContext;

describe("universal tool router (PRD §6.3)", () => {
  beforeEach(() => {
    clearTools();
  });
  afterAll(() => {
    clearTools();
  });

  it("has a preference table for known capabilities", () => {
    expect(CAPABILITY_PREFERENCES.web_search![0]).toBe("web_search");
    expect(CAPABILITY_PREFERENCES.visual_compare![0]).toBe("visual_intelligence");
  });

  it("routes to the available tool and inspects its REAL output", async () => {
    registerTool("router_test_ok", "test tool", { type: "object", properties: {} }, async () => ({ ok: true, files: ["a"] }));
    const result = await routeOperation("router_test_ok", {}, CTX);
    expect(result.chosen).toBe("router_test_ok");
    expect(result.executed).toBe(true);
    expect(result.attempts).toHaveLength(1);
    expect((result.result as { ok: boolean }).ok).toBe(true);
  });

  it("falls back to the next candidate when the first fails", async () => {
    registerTool("router_test_fail", "test", { type: "object", properties: {} }, async () => ({ error: "boom" }));
    registerTool("router_test_alt", "test", { type: "object", properties: {} }, async () => ({ ok: true }));
    // "router test" scores both candidates by name; registration order puts
    // the failing one first → the router must fall back to the second.
    const result = await routeOperation("router test", {}, CTX);
    expect(result.executed).toBe(true);
    expect(result.chosen).toBe("router_test_alt");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]!.ok).toBe(false);
    expect(result.attempts[0]!.errorSnippet).toContain("boom");
  });

  it("reports honestly when NO tool provides the capability", async () => {
    const result = await routeOperation("teleportation", {}, CTX);
    expect(result.executed).toBe(false);
    expect(result.chosen).toBeNull();
    expect(result.note).toContain("No tool provides");
  });

  it("candidatesFor returns only registry-visible tools, best first", () => {
    registerTool("web_search_probe_best", "web search thing", { type: "object", properties: {} }, async () => ({}));
    registerTool("web_search_probe_second", "web search other", { type: "object", properties: {} }, async () => ({}));
    const cands = candidatesFor("web search probe");
    expect(cands.length).toBeGreaterThan(0);
    expect(getTool(cands[0]!.name)).toBeTruthy();
    unregisterTool("web_search_probe_best");
    unregisterTool("web_search_probe_second");
  });
});

describe("subagent roles (PRD §9.1)", () => {
  it("covers the specialist roster from the PRD", () => {
    const roles = SUBAGENT_ROLES.map((r) => r.role);
    for (const expected of ["Architect", "Frontend Engineer", "Backend Engineer", "Database Engineer", "Visual Designer", "Animation Engineer", "Browser Tester", "QA Engineer", "Performance Reviewer", "Documentation Agent"]) {
      expect(roles).toContain(expected);
    }
  });

  it("every role prompt carries the shared-workspace rules", () => {
    for (const r of SUBAGENT_ROLES) {
      expect(r.systemPrompt).toContain("SHARED sandbox workspace");
    }
  });

  it("suggestRoles maps task categories to specialists (max 4)", () => {
    const browserRoles = suggestRoles(["browser", "testing"]);
    expect(browserRoles.map((r) => r.role)).toContain("Browser Tester");
    const designRoles = suggestRoles(["design", "frontend"]);
    expect(designRoles.map((r) => r.role)).toContain("Frontend Engineer");
    const many = suggestRoles(["design", "frontend", "browser", "testing", "database", "performance"]);
    expect(many.length).toBeLessThanOrEqual(4);
  });

  it("planTask recommends roles only for complex tasks", () => {
    const simple = planTask("fix the typo in readme");
    expect(simple.recommendedRoles).toHaveLength(0);
    const complex = planTask("recreate this dashboard screenshot as a complete working website end-to-end and test it");
    expect(complex.recommendedRoles.length).toBeGreaterThan(0);
    expect(complex.recommendedRoles[0]!.reason).toContain("task needs");
  });
});
