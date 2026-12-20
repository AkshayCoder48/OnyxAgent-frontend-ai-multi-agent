/**
 * GenUI block source extraction / replacement (View Code editor identity).
 *
 * The editor must show the ACTUAL source of each block — the raw JSON
 * between the sentinels — and rewrite exactly one block without touching
 * the surrounding text.
 */

import { describe, expect, it } from "vitest";
import {
  extractGenUIBlockSources,
  replaceGenUIBlockSource,
} from "./stream-parser";

const SPEC_A = `{"nodes":[{"type":"header","props":{"title":"A"}}]}`;
const SPEC_B = `{"nodes":[{"type":"stat","props":{"label":"B"}}]}`;

describe("extractGenUIBlockSources", () => {
  it("returns nothing for text without sentinels", () => {
    expect(extractGenUIBlockSources("just text")).toEqual([]);
    expect(extractGenUIBlockSources("")).toEqual([]);
  });

  it("extracts one block's raw source", () => {
    const text = `Before text.\n<<<genui>>>\n${SPEC_A}\n<<</genui>>>\nAfter text.`;
    expect(extractGenUIBlockSources(text)).toEqual([SPEC_A]);
  });

  it("extracts multiple blocks in order", () => {
    const text = `<<<genui>>>${SPEC_A}<<</genui>>> middle <<<genui>>>${SPEC_B}<<</genui>>>`;
    expect(extractGenUIBlockSources(text)).toEqual([SPEC_A, SPEC_B]);
  });

  it("stops at an unterminated (streaming) block", () => {
    const text = `<<<genui>>>${SPEC_A}<<</genui>>><<<genui>>>{"nodes":[`;
    expect(extractGenUIBlockSources(text)).toEqual([SPEC_A]);
  });

  it("captures a block whose close marker was a wrongly-written second open", () => {
    // The #1 model mistake: `<<<genui>>>` used as the close (findBlockEnd
    // treats it as the close). The editor still needs the raw source.
    const text = `<<<genui>>>${SPEC_A}<<<genui>>> tail`;
    expect(extractGenUIBlockSources(text)).toEqual([SPEC_A]);
  });
});

describe("replaceGenUIBlockSource", () => {
  it("replaces the targeted block and preserves everything around it", () => {
    const text = `Intro\n<<<genui>>>${SPEC_A}<<</genui>>>\nBetween\n<<<genui>>>${SPEC_B}<<</genui>>>\nOutro`;
    const NEW = `{"nodes":[{"type":"badge","props":{"text":"new"}}]}`;
    const out = replaceGenUIBlockSource(text, 1, NEW);
    expect(out).toContain("Intro\n<<<genui>>>");
    expect(out).toContain(NEW);
    expect(out).toContain("\nBetween\n");
    expect(out).toContain("Outro");
    // The untouched block keeps its source.
    expect(out).toContain(SPEC_A);
    expect(out).not.toContain(SPEC_B);
  });

  it("returns the text unchanged for a nonexistent block index", () => {
    const text = `<<<genui>>>${SPEC_A}<<</genui>>>`;
    expect(replaceGenUIBlockSource(text, 3, "x")).toBe(text);
  });

  it("round-trips with extract", () => {
    const text = `<<<genui>>>${SPEC_A}<<</genui>>>`;
    const out = replaceGenUIBlockSource(text, 0, SPEC_B);
    expect(extractGenUIBlockSources(out)).toEqual([SPEC_B]);
  });
});
