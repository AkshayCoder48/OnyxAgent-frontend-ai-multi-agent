import { describe, expect, it } from "vitest";
import { classifySkillSecurity, isDiscoverable } from "./security-classify";

describe("classifySkillSecurity (PRD §8.6)", () => {
  it("development categories are safe by default", () => {
    expect(
      classifySkillSecurity({ name: "understand", category: "codebase-understanding", description: "Analyze a codebase" }),
    ).toBe("safe");
    expect(
      classifySkillSecurity({ name: "design-review", category: "design-taste" }),
    ).toBe("safe");
  });

  it("weaponized / credential-theft / stealth / evasion patterns are blocked regardless of category", () => {
    expect(classifySkillSecurity({ name: "payloads-injection" })).toBe("blocked");
    expect(classifySkillSecurity({ name: "credential-stealer", category: "codebase-understanding" })).toBe("blocked");
    expect(classifySkillSecurity({ name: "backdoor", description: "persistence implant" })).toBe("blocked");
    expect(classifySkillSecurity({ name: "wifi-cracking-password" })).toBe("blocked");
  });

  it("security-sensitive categories are review (gated behind explicit opt-in)", () => {
    expect(classifySkillSecurity({ name: "web-exploit", category: "exploit-dev" })).toBe("review");
    expect(classifySkillSecurity({ name: "gtfobins", category: "gtfobins" })).toBe("review");
  });

  it("unknown categories fail safe to review", () => {
    expect(classifySkillSecurity({ name: "mystery", category: "something-new" })).toBe("review");
  });

  it("rea-* core skills are safe unless they mention offensive terms", () => {
    expect(classifySkillSecurity({ name: "rea-full-code-recovery", category: "rea-core" })).toBe("safe");
    expect(classifySkillSecurity({ name: "rea-attack-toolkit", category: "rea-core", description: "exploit payloads" })).toBe("review");
  });

  it("isDiscoverable: safe always, review only when enabled, blocked never", () => {
    expect(isDiscoverable("safe", false)).toBe(true);
    expect(isDiscoverable("review", false)).toBe(false);
    expect(isDiscoverable("review", true)).toBe(true);
    expect(isDiscoverable("blocked", true)).toBe(false);
  });
});
