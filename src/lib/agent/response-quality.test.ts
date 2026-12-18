// PRD Part J — Response formatting & citation integrity tests (§14–§17).
import { describe, it, expect } from "vitest";
import {
  sanitizeFinalResponse,
  stripUngroundedCitations,
  splitLongParagraphs,
  closeUnbalancedFences,
  validateResponseStructure,
  extractMarkdownCitedIndices,
} from "./response-quality";
import type { SourceItem } from "@/lib/chat-sources";

const source = (index: number): SourceItem =>
  ({
    index,
    title: `Source ${index}`,
    url: `https://example.com/${index}`,
    host: "example.com",
    snippet: "",
    kind: "web",
  }) as unknown as SourceItem;

describe("citation integrity — PRD §16", () => {
  it("strips unexplained bare citations when no sources exist", () => {
    const text = "Cats sleep a lot [2][5][7]. This is well documented [12].";
    expect(stripUngroundedCitations(text, undefined)).toBe(
      "Cats sleep a lot . This is well documented .",
    );
  });

  it("keeps citations whose index exists among the real sources", () => {
    const text = "Cats sleep a lot [1]. They dream too [2]. Also see [9].";
    const out = stripUngroundedCitations(text, [source(1), source(2)]);
    expect(out).toContain("[1]");
    expect(out).toContain("[2]");
    expect(out).not.toContain("[9]");
  });

  it("keeps bracket lists partially when only some are grounded", () => {
    const text = "Claim [1, 7] stands.";
    const out = stripUngroundedCitations(text, [source(1)]);
    expect(out).toBe("Claim [1] stands.");
  });

  it("keeps citations the response itself defines via reference definitions", () => {
    const text = "Claim [3].\n\n[3]: https://example.com/refs";
    expect(stripUngroundedCitations(text, undefined)).toContain("[3]");
  });

  it("extracts markdown-defined reference indices", () => {
    const md = "Body [1].\n\n[1]: https://a.example\n[2]: https://b.example\n";
    expect(Array.from(extractMarkdownCitedIndices(md)).sort()).toEqual([1, 2]);
  });

  it("NEVER touches citations inside fenced code blocks (§17)", () => {
    const text = "Intro.\n\n```python\nprint(1) # [2][5]\nx = \"[7]\"\n```\n\nDone.";
    expect(stripUngroundedCitations(text, undefined)).toBe(text);
  });

  it("never touches markdown links like [title](url)", () => {
    const text = "See [the docs](https://example.com) for details.";
    expect(stripUngroundedCitations(text, undefined)).toBe(text);
  });
});

describe("code fence closure — broken Markdown (§14)", () => {
  it("closes an unclosed fence", () => {
    const text = "Here is code:\n\n```js\nconsole.log(1);";
    expect(closeUnbalancedFences(text).endsWith("```")).toBe(true);
  });

  it("leaves balanced fences alone", () => {
    const text = "```\ncode\n```";
    expect(closeUnbalancedFences(text)).toBe(text);
  });
});

describe("paragraph splitting — §14 short paragraphs", () => {
  const wall = Array.from({ length: 22 }, (_, i) => `Sentence number ${i + 1} talks about an interesting topic in detail.`).join(" ");

  it("splits a wall-of-text paragraph into shorter paragraphs", () => {
    const out = splitLongParagraphs(wall);
    expect(out).not.toBe(wall);
    const paragraphs = out.split("\n\n");
    expect(paragraphs.length).toBeGreaterThan(1);
    // No sentence was lost or altered.
    expect(out.replace(/\n+/g, " ")).toBe(wall);
    for (const p of paragraphs) {
      expect(p.split(". ").length).toBeLessThanOrEqual(5);
    }
  });

  it("leaves short responses untouched (no forced structure, §17)", () => {
    const short = "Sure — done. It works.";
    expect(splitLongParagraphs(short)).toBe(short);
  });

  it("never splits inside fenced code blocks (§17)", () => {
    const code = "```js\n" + "const x = 1;\n".repeat(40) + "```";
    expect(splitLongParagraphs(code)).toBe(code);
  });

  it("never splits list items or headings", () => {
    const list = "## Plan\n\n- item one\n- item two\n- item three";
    expect(splitLongParagraphs(list)).toBe(list);
  });
});

describe("sanitizeFinalResponse — the composed entry point", () => {
  it("strips ungrounded citations, closes fences, and normalizes blank lines", () => {
    const text = "Answer [8].\n\n\n\nDone\n\n```js\nvar x = 1;";
    const out = sanitizeFinalResponse(text, [source(8)]);
    expect(out).toContain("[8]");
    expect(out.endsWith("```")).toBe(true);
    expect(out).not.toMatch(/\n{3,}/);
  });

  it("is idempotent (a second pass changes nothing)", () => {
    const text = "Answer [8].\n\n" + Array.from({ length: 14 }, (_, i) => `Point ${i + 1} is valid.`).join(" ") + "\n\n```js\nlet a = 1;";
    const once = sanitizeFinalResponse(text, undefined);
    expect(sanitizeFinalResponse(once, undefined)).toBe(once);
  });

  it("preserves meaning — only formatting and ungrounded markers change", () => {
    const text = "The sky is blue. Grass is green. Water is wet.";
    expect(sanitizeFinalResponse(text, undefined)).toBe(text);
  });
});

describe("validateResponseStructure — deterministic advisory checks (§17)", () => {
  it("flags a long response with no headings and no lists", () => {
    const long = Array.from({ length: 500 }, (_, i) => `Word${i}`).join(" ");
    const issues = validateResponseStructure(long, undefined);
    expect(issues.some((i) => i.kind === "missing_headings")).toBe(true);
  });

  it("flags unexplained citations", () => {
    const issues = validateResponseStructure(
      "A sufficiently long response body to pass the length gate that the " +
        "validator applies before it inspects anything at all, padded with " +
        "further explanatory words. It references [42] without grounding " +
        "anywhere in the response or the sources.",
      undefined,
    );
    expect(issues.some((i) => i.kind === "unexplained_citations")).toBe(true);
  });

  it("flags broken fences", () => {
    const issues = validateResponseStructure(
      "A long enough body. " + "More words. ".repeat(20) + "\n\n```\nunclosed",
      undefined,
    );
    expect(issues.some((i) => i.kind === "broken_fences")).toBe(true);
  });

  it("does NOT force headings onto short conversational responses (§17)", () => {
    const issues = validateResponseStructure("Just a quick answer.", undefined);
    expect(issues).toEqual([]);
  });
});
