// @vitest-environment node
/**
 * SKILL ROUTER tests (Autonomous Cloud Agent PRD Parts 1–3 + acceptance
 * Test 1/Test 2): the router must surface the right skills for the PRD's
 * own task examples, compose multiple skills, never auto-activate mental
 * -wellbeing skills, and never force matches onto irrelevant tasks.
 */

import { describe, expect, it } from "vitest";
import {
  routeSkills,
  formatSkillRouteBlock,
  SKILL_TRIGGERS,
} from "./skill-router";
import { MASTER_SKILLS, MASTER_SKILLS_COUNT } from "@/lib/agent/master-skills";

const names = (route: ReturnType<typeof routeSkills>) => route.skills.map((s) => s.name);

describe("skill-router trigger registry", () => {
  it("covers every master-library skill", () => {
    const registry = new Set(SKILL_TRIGGERS.map((s) => s.name));
    for (const s of MASTER_SKILLS) {
      expect(registry.has(s.name), `skill '${s.name}' missing from the trigger registry`).toBe(true);
    }
  });

  it("mental-wellbeing skills have NO auto-activation triggers", () => {
    for (const name of ["2-beers", "anxiety", "doubt", "fury", "melancholy", "paranoia"]) {
      const entry = SKILL_TRIGGERS.find((s) => s.name === name);
      expect(entry?.triggers, `${name} must not carry triggers`).toEqual([]);
    }
  });
});

describe("skill-router routing (PRD acceptance Test 1 + Test 2)", () => {
  it("Three.js game → threejs-game-webdev (+ supporting webapp-testing)", () => {
    const r = routeSkills("Build a complete 3D browser game with three.js — player movement, enemies, score");
    expect(names(r)).toContain("threejs-game-webdev");
    expect(r.supporting).toContain("webapp-testing");
  });

  it("website scraping → api-anything or just-scrape (never silently absent)", () => {
    const r = routeSkills("Scrape product information from this website into a table");
    expect(names(r).length).toBeGreaterThan(0);
    expect(names(r).some((n) => n === "api-anything" || n === "just-scrape")).toBe(true);
  });

  it("premium animated website → frontend-design + silk-design (multi-skill composition, PRD §2.4)", () => {
    const r = routeSkills("Make a website that looks extremely premium and has buttery animations");
    const got = names(r);
    expect(got).toContain("silk-design");
    expect(got).toContain("frontend-design");
  });

  it("PDF generation → pdf skills", () => {
    const r = routeSkills("Generate a professional PDF report from this markdown");
    expect(names(r).some((n) => n === "pdf-generation" || n === "pdf")).toBe(true);
  });

  it("PowerPoint → ppt/pptx", () => {
    const r = routeSkills("Create a PowerPoint presentation with speaker notes");
    expect(names(r).some((n) => n === "ppt" || n === "pptx")).toBe(true);
  });

  it("Excel workbook → xlsx family", () => {
    const r = routeSkills("Edit my Excel workbook and fix the formulas");
    expect(names(r).some((n) => n === "excel-xlsx" || n === "xlsx")).toBe(true);
  });

  it("video transcript download → video-transcript-downloader", () => {
    const r = routeSkills("Download this video and get the subtitles as a transcript");
    expect(names(r)).toContain("video-transcript-downloader");
  });

  it("Remotion video → a remotion skill", () => {
    const r = routeSkills("Create a Remotion video with animated charts and captions");
    expect(names(r).some((n) => n.startsWith("remotion"))).toBe(true);
  });

  it("MCP server build → mcp-builder", () => {
    const r = routeSkills("Build an MCP server that wraps this REST API");
    expect(names(r)).toContain("mcp-builder");
  });

  it("docx deliverable → docx", () => {
    const r = routeSkills("Write this report as a Word docx file");
    expect(names(r)).toContain("docx");
  });

  it("full-stack app test → webapp-testing composes with frontend design", () => {
    const r = routeSkills("Build a full-stack web app with a polished frontend and then test the frontend in a real browser");
    const got = names(r);
    expect(got).toContain("frontend-design");
    expect(got).toContain("webapp-testing");
  });
});

describe("skill-router discipline (PRD §2.2 / §3.G)", () => {
  it("irrelevant/simple tasks get NO forced matches", () => {
    expect(routeSkills("What time is it in Tokyo?").skills).toEqual([]);
    expect(routeSkills("Tell me a fun fact.").skills).toEqual([]);
    expect(routeSkills("summarize this in one sentence").skills).toEqual([]);
  });

  it("mental-wellbeing skills NEVER route, even on emotionally loaded text", () => {
    const r = routeSkills("I feel anxiety, doubt and melancholy about this project, help me relax");
    const got = names(r);
    for (const banned of ["2-beers", "anxiety", "doubt", "melancholy"]) {
      expect(got).not.toContain(banned);
    }
  });

  it("user-installed (extra) skills score on their description", () => {
    const r = routeSkills("Scrape this site's product listing", {
      extraSkills: [{ name: "my-custom-scraper", description: "Scrapes e-commerce product listings into CSV" }],
    });
    const match = r.skills.find((s) => s.name === "my-custom-scraper");
    expect(match?.source).toBe("user");
  });

  it("respects max + minScore caps", () => {
    const r = routeSkills("Build a premium animated website with three.js, then export a PDF report and a PowerPoint", { max: 2 });
    expect(r.skills.length).toBeLessThanOrEqual(2);
    expect(r.supporting.length).toBeLessThanOrEqual(3);
  });
});

describe("formatSkillRouteBlock", () => {
  it("renders read_file paths for master-library matches and stays compact", () => {
    const r = routeSkills("Build a 3D game with three.js");
    const block = formatSkillRouteBlock(r);
    expect(block).toContain("TASK-MATCHED SKILLS");
    expect(block).toContain("threejs-game-webdev");
    expect(block).toContain("read_file /home/user/skills/threejs-game-webdev/SKILL.md");
    expect(block.length).toBeLessThan(1400);
  });

  it("empty route renders an empty block (no noise)", () => {
    expect(formatSkillRouteBlock({ skills: [], supporting: [] })).toBe("");
  });

  it("never invents a library path for user skills", () => {
    const r = routeSkills("Scrape this site", {
      extraSkills: [{ name: "my-custom-scraper", description: "Scrapes e-commerce product listings" }],
    });
    const block = formatSkillRouteBlock(r);
    if (block.includes("my-custom-scraper")) {
      expect(block).toContain('manage_skill action "read"');
      expect(block).not.toContain("/home/user/skills/my-custom-scraper");
    }
  });
});

describe("master library sanity", () => {
  it("registry size matches the shipped count", () => {
    expect(MASTER_SKILLS.length).toBe(MASTER_SKILLS_COUNT);
  });
});
