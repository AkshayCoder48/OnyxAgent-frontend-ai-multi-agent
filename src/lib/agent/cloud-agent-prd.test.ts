// @vitest-environment node
/**
 * AUTONOMOUS CLOUD AGENT PRD wiring tests — the net-new pieces of the
 * 2026-12-22 implementation: the skill router prompt injection, the
 * full-stack execution loop + anti-hallucination rules, the cloud_toolbox,
 * the auto-retrieve boot lane, and the settings row behind it.
 * (The save-policy flip itself is pinned by src/lib/tools/save-policy.test.ts.)
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(process.cwd(), "src");

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

describe("skill router wiring (PRD Parts 1–3)", () => {
  it("the router module ships the trigger registry + formatter", async () => {
    const { routeSkills, formatSkillRouteBlock, SKILL_TRIGGERS } = await import("@/lib/skills/skill-router");
    expect(SKILL_TRIGGERS.length).toBeGreaterThanOrEqual(55);
    const r = routeSkills("Build a 3D game with three.js");
    expect(r.skills.map((s) => s.name)).toContain("threejs-game-webdev");
    const block = formatSkillRouteBlock(r);
    expect(block).toContain("TASK-MATCHED SKILLS");
    expect(block).toContain("read_file /home/user/skills/threejs-game-webdev/SKILL.md");
  });

  it("the runtime injects the route block + the executed-not-read mandate", () => {
    const src = read("lib/agent/runtime.ts");
    expect(src).toMatch(/buildSkillRouteText/);
    expect(src).toMatch(/TASK-MATCHED SKILLS/);
    expect(src).toMatch(/EXECUTED, not merely read/);
    expect(src).toMatch(/COMPOSE SKILLS/);
    expect(src).toMatch(/api-anything FIRST/);
  });
});

describe("full-stack delivery + anti-hallucination (PRD Parts 6, 8, 12)", () => {
  it("the runtime carries the execution loop", () => {
    const src = read("lib/agent/runtime.ts");
    expect(src).toMatch(/PLAN → EXECUTE → VERIFY → REPAIR → PERSIST → REPORT/);
    expect(src).toMatch(/ANTI-HALLUCINATION EXECUTION RULES/i);
    expect(src).toMatch(/An app is NOT done because its files exist/);
  });

  it("cloud_toolbox is documented in the compendium + digest", () => {
    const onyx = read(join("..", "Onyx.md"));
    expect(onyx).toContain("**cloud_toolbox**");
    const digest = read("lib/agent/onyx-md-digest.ts");
    expect(digest).toContain("cloud_toolbox");
  });
});

describe("auto-retrieve on app start (PRD §8)", () => {
  it("the boot controller exists in providers", () => {
    expect(read("app/providers.tsx")).toContain("AutoWorkspaceRetrieve");
  });

  it("the setting exists with a default-ON read", () => {
    const svc = read("lib/services/index.ts");
    expect(svc).toContain("auto_workspace_retrieve");
    expect(svc).toMatch(/auto_workspace_retrieve: row\.extra\?\.auto_workspace_retrieve !== false/);
  });

  it("the toggle exists in Settings → API Keys", () => {
    expect(read("components/settings/section-api-keys.tsx")).toContain("Auto-retrieve workspace on app start");
  });

  it("the module guards against clobbering newer local work", () => {
    const mod = read("lib/hf/auto-retrieve.ts");
    expect(mod).toContain("skipped_has_work");
    expect(mod).toContain("skipped_disabled");
    expect(mod).toContain("skipped_separate_mode");
  });
});

describe("cloud_toolbox (PRD Parts 4–6)", () => {
  it("is registered + indexed", async () => {
    await import("@/lib/tools"); // side-effect: registers every built-in tool
    const { hasTool } = await import("@/lib/tools/registry");
    expect(hasTool("cloud_toolbox")).toBe(true);
    const src = read("lib/tools/cloud_toolbox.ts");
    expect(src).toMatch(/ensure_browser/);
    expect(src).toMatch(/trycloudflare/);
    expect(src).toMatch(/localtunnel/);
  });

  it("rides the CORE surface + an intent rule", () => {
    const scoping = read("lib/tools/request-scoping.ts");
    expect(scoping).toMatch(/"cloud_toolbox", \/\/ environment check/);
    expect(scoping).toMatch(/tools: \["cloud_toolbox"\]/);
  });
});
