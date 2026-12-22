// Task 65 — the cloak-browser skill ships in the master library AND the
// use_browser tool is gone from the live registry (browser automation is
// now code execution + the skill, nothing else).
import { describe, expect, it } from "vitest";
import { Buffer } from "node:buffer";
import {
  MASTER_SKILLS,
  MASTER_SKILLS_COUNT,
  findMasterSkill,
} from "@/lib/agent/master-skills";
import { MASTER_SKILLS_ZIP_BASE64 } from "@/lib/agent/master-skills-zip";
import { listTools } from "@/lib/tools/registry";
import "@/lib/tools";

describe("cloak-browser skill in the master library (Task 65)", () => {
  it("the skill is indexed by name (the agent picks it from MASTER-INDEX)", () => {
    const s = findMasterSkill("cloak-browser");
    expect(s).not.toBeNull();
    expect(s?.category).toBe("Agent Toolbox");
    // the description must tell the model WHEN to reach for it
    expect(s?.description).toMatch(/run_python/);
    expect(s?.description).toMatch(/self-healing/i);
    expect(MASTER_SKILLS_COUNT).toBe(MASTER_SKILLS.length);
    expect(MASTER_SKILLS_COUNT).toBeGreaterThanOrEqual(56);
  });

  it("the zip payload actually contains the skill + its index entry", () => {
    const bytes = Buffer.from(MASTER_SKILLS_ZIP_BASE64, "base64");
    // local file headers carry the path uncompressed — a plain substring
    // check works regardless of deflate compression of the contents.
    expect(bytes.includes(Buffer.from("cloak-browser/SKILL.md"))).toBe(true);
    expect(bytes.includes(Buffer.from("MASTER-INDEX.md"))).toBe(true);
    // the bundle payload is a real zip (PK signature), not truncated
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes.length).toBeGreaterThan(1_000_000);
  });
});

describe("the use_browser tool is GONE (Task 65)", () => {
  it("no registered tool is named use_browser — the browser runs through code execution", () => {
    const names = listTools().map((t) => t.name);
    expect(names).not.toContain("use_browser");
    // the replacement surface IS present: run_python / run_terminal ship
    // DIRECTLY (the code_exec umbrella was removed by the Agent-Honesty
    // PRD §8) — what the cloak-browser skill runs through — and the skill
    // itself is in the library.
    expect(names).toContain("run_python");
    expect(names).toContain("run_terminal");
    expect(findMasterSkill("cloak-browser")).not.toBeNull();
  });
});
