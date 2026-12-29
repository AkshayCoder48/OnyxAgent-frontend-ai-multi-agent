import { describe, expect, it } from "vitest";
import { stripFunctionCallTags } from "@/lib/text-sanitizer";

/**
 * Display-side sanitizer — bracket wire-compat tool-call echo lines
 * ("[Calling web_fetch with {…}]") must never render as ordinary text,
 * whether they arrive whole, cut mid-args, or as a bare opener stub.
 */
describe("stripFunctionCallTags — bracket tool-call echoes", () => {
  it("strips a complete echo line but keeps surrounding prose", () => {
    const out = stripFunctionCallTags(
      'Here is what I found.\n[Calling web_fetch with {"url":"https://x.dev/a.zip"}]\nSummary below.',
    );
    expect(out).toContain("Here is what I found.");
    expect(out).toContain("Summary below.");
    expect(out).not.toContain("[Calling");
    expect(out).not.toContain("web_fetch");
  });

  it("strips a cut-off echo line (auto-stop mid-args)", () => {
    const out = stripFunctionCallTags(
      'Partial answer.\n[Calling web_fetch with {"url":"https://user.uploads.dev/file/abc',
    );
    expect(out).toContain("Partial answer.");
    expect(out).not.toContain("[Calling");
  });

  it("strips a bare opener stub", () => {
    const out = stripFunctionCallTags("Answer.\n[Calling web_fetch");
    expect(out).toContain("Answer.");
    expect(out).not.toContain("[Calling");
  });

  it("keeps ordinary bracketed prose", () => {
    expect(stripFunctionCallTags("See [the docs] for details.")).toBe(
      "See [the docs] for details.",
    );
    expect(stripFunctionCallTags("Arrays in Java start at index [0].")).toBe(
      "Arrays in Java start at index [0].",
    );
  });

  it("still strips the XML-style function-call tags it always handled", () => {
    const out = stripFunctionCallTags("Before.<function_calls>secret</function_calls>After.");
    expect(out).toBe("Before.After.");
  });
});
