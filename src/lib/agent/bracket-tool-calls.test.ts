import { describe, expect, it } from "vitest";
import {
  parseBracketToolCalls,
  redactBase64Payloads,
} from "@/lib/agent/runtime";

/**
 * Bracket text-mode tool calls — the wire-compat toolText echo path.
 *
 * When a strict gateway forces history into toolText mode, the model learns
 * the "[Calling <name> with <args>]" format from its own prior turns and
 * echoes it back as TEXT. These parsers convert that echo into REAL tool
 * calls (which then execute through the normal pipeline) and strip the raw
 * lines so internal payloads never surface as assistant content.
 */

const TOOLS = new Set(["web_fetch", "create_file", "read_file", "push_workspace"]);

describe("parseBracketToolCalls", () => {
  it("returns null when no bracket opener exists", () => {
    expect(parseBracketToolCalls("Here is your answer.\nNo calls at all.", TOOLS)).toBeNull();
  });

  it("parses a complete single call line", () => {
    const text = `I'll fetch that zip.\n[Calling web_fetch with {"url":"https://example.com/a.zip","action":"web_fetch"}]\nDone.`;
    const r = parseBracketToolCalls(text, TOOLS);
    expect(r).not.toBeNull();
    expect(r!.toolCalls).toHaveLength(1);
    expect(r!.toolCalls[0]).toMatchObject({
      id: "bracket_0",
      name: "web_fetch",
      arguments: `{"url":"https://example.com/a.zip","action":"web_fetch"}`,
    });
    // The raw call line is stripped from the visible text.
    expect(r!.cleanText).toBe("I'll fetch that zip.\nDone.");
  });

  it("parses multiple calls and keeps their order and stable ids", () => {
    const text =
      `[Calling read_file with {"path":"a.txt"}]\n` +
      `[Calling create_file with {"path":"b.txt","content":"x"}]`;
    const r = parseBracketToolCalls(text, TOOLS);
    expect(r!.toolCalls).toHaveLength(2);
    expect(r!.toolCalls[0]!.name).toBe("read_file");
    expect(r!.toolCalls[0]!.id).toBe("bracket_0");
    expect(r!.toolCalls[1]!.name).toBe("create_file");
    expect(r!.toolCalls[1]!.id).toBe("bracket_1");
    expect(r!.cleanText.trim()).toBe("");
  });

  it("does NOT execute a prose line that merely matches the shape (unknown tool)", () => {
    const text = `[Calling your bluff with {nothing}]`;
    const r = parseBracketToolCalls(text, TOOLS);
    // Stripped (internal-format echo) but never executed.
    expect(r!.toolCalls).toHaveLength(0);
    expect(r!.cleanText.trim()).toBe("");
  });

  it("does not execute a known-tool echo whose args are not usable JSON", () => {
    const text = `[Calling web_fetch with {not json at all}]`;
    const r = parseBracketToolCalls(text, TOOLS);
    expect(r!.toolCalls).toHaveLength(0);
    expect(r!.cleanText.trim()).toBe("");
  });

  it("keeps a partial (stream-cut) line out of the visible text", () => {
    // Auto-stop mid-args: the raw payload must NEVER surface as content.
    const text = `Let me read it.\n[Calling web_fetch with {"url":"https://user.uploads.dev/file/abc.zip`;
    const r = parseBracketToolCalls(text, TOOLS);
    expect(r!.cleanText).toBe("Let me read it.");
  });

  it("strips a bare opener stub with no ` with ` yet", () => {
    const text = `Answer:\n[Calling web_fetch\nMore prose.`;
    const r = parseBracketToolCalls(text, TOOLS);
    expect(r!.toolCalls).toHaveLength(0);
    expect(r!.cleanText).toBe("Answer:\nMore prose.");
  });

  it("executes a partial line for a known tool when the stream was cut mid-args", () => {
    const text = `[Calling create_file with {"path":"a.txt","content":"hello`;
    const r = parseBracketToolCalls(text, TOOLS);
    // Partial (cut) lines yield the call — parseToolCallArguments repairs
    // downstream and the premature-cut guard drops unrepairable ones.
    expect(r!.toolCalls).toHaveLength(1);
    expect(r!.toolCalls[0]!.name).toBe("create_file");
  });
});

describe("redactBase64Payloads (model-visible tool results)", () => {
  it("redacts a long data URL, keeping the mime and the length", () => {
    const b64 = "A".repeat(2000);
    const out = redactBase64Payloads(`{"url":"data:image/jpeg;base64,${b64}","description":"a cat"}`);
    expect(out).toContain("data:image/jpeg;base64,");
    expect(out).toContain("2000 chars omitted");
    expect(out).not.toContain(b64);
    expect(out).toContain('"description":"a cat"');
  });

  it("redacts a standalone long base64 run", () => {
    const b64 = "QUJD".repeat(500); // 2000 chars of base64 alphabet
    const out = redactBase64Payloads(`prefix ${b64} suffix`);
    expect(out).toContain("2000 chars omitted");
    expect(out).not.toContain(b64);
    expect(out).toContain("prefix ");
    expect(out).toContain(" suffix");
  });

  it("leaves short base64 and normal text untouched", () => {
    const text = `{"hash":"ABCD1234","tiny":"SGVsbG8=","code":"const x = 1;"}`;
    expect(redactBase64Payloads(text)).toBe(text);
  });

  it("ignores inputs below the threshold entirely", () => {
    expect(redactBase64Payloads("short")).toBe("short");
  });

  it("does not redact prose (mixed punctuation never forms a 400-char run)", () => {
    const prose =
      "The quick brown fox jumps over the lazy dog. ".repeat(30) +
      "Still just words, no base64 blob here whatsoever at all.";
    expect(redactBase64Payloads(prose)).toBe(prose);
  });
});
