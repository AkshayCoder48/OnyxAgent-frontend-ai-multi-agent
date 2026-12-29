// @vitest-environment node
/**
 * THE FOREGROUND REPETITION GUARD'S NEAR-DUPLICATE LAYER — the TS twin of
 * the sandbox runner's ApproachLoopController (Anti-Repetition PRD §3).
 * The user's reported pattern — dozens of re-worded "Let me try fetching
 * the generator page through a different approach / a different proxy /
 * with different headers" sentences — never tripped the old EXACT
 * narration equality. Containment token-set similarity catches it while
 * leaving genuinely different sentences alone.
 */
import { describe, expect, it } from "vitest";
import { narrationNearDuplicate, narrationTokens } from "./runtime";

const VARIANTS = [
  "Let me try fetching the generator page through a different approach.",
  "Let me try to find the token by looking at the bridge source code.",
  "Let me try fetching the generator page through a different proxy.",
  "Let me try examining the bridge source more carefully.",
  "Let me try fetching the generator page with different headers.",
];

describe("narrationNearDuplicate (the reported re-worded loop)", () => {
  it("the exact user-report variants compare as near-duplicates of each other", () => {
    // The generator-page fetch variants (r1/r3/r5 in the report) share the
    // core content tokens {generator} — containment 1.0.
    expect(
      narrationNearDuplicate(narrationTokens(VARIANTS[0]!), narrationTokens(VARIANTS[2]!)),
    ).toBe(true);
    expect(
      narrationNearDuplicate(narrationTokens(VARIANTS[0]!), narrationTokens(VARIANTS[4]!)),
    ).toBe(true);
    // The bridge-source variants (r2/r4) likewise.
    expect(
      narrationNearDuplicate(narrationTokens(VARIANTS[1]!), narrationTokens(VARIANTS[3]!)),
    ).toBe(true);
  });

  it("genuinely different sentences are NOT near-duplicates", () => {
    expect(
      narrationNearDuplicate(narrationTokens(VARIANTS[0]!), narrationTokens(VARIANTS[1]!)),
    ).toBe(false);
    expect(
      narrationNearDuplicate(
        narrationTokens("I'll check the environment first."),
        narrationTokens("Now let me create the server file."),
      ),
    ).toBe(false);
  });

  it("stopwords are stripped: re-worded route chatter does not rescue a repeat", () => {
    // Same core, one has extra route words — still a duplicate.
    expect(
      narrationNearDuplicate(
        narrationTokens("Let me try fetching the generator page."),
        narrationTokens(
          "Let me try fetching the generator page through a different proxy with different headers.",
        ),
      ),
    ).toBe(true);
  });

  it("empty token sets never match (no false trip on empty narration)", () => {
    expect(narrationNearDuplicate(new Set(), new Set(["word"]))).toBe(false);
    expect(narrationNearDuplicate(new Set(["word"]), new Set())).toBe(false);
  });

  it("a healthy multi-step narration sequence never self-matches", () => {
    const steps = [
      "I'll check the environment first.",
      "Now let me read the README to understand the scaffold.",
      "Let me look up the caching best practices in the official docs.",
      "Time to create the server file.",
      "Let me verify the server responds with a real request.",
    ];
    for (let i = 0; i < steps.length; i++) {
      for (let j = i + 1; j < steps.length; j++) {
        expect(
          narrationNearDuplicate(narrationTokens(steps[i]!), narrationTokens(steps[j]!)),
          `steps ${i}/${j} should not be near-duplicates`,
        ).toBe(false);
      }
    }
  });
});
