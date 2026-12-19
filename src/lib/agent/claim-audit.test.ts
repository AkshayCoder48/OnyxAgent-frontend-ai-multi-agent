import { describe, expect, it } from "vitest";
import { auditExecutionClaims, familyOf } from "./claim-audit";

const NO_TOOLS = [] as Array<{ name: string; status: string }>;
const done = (name: string) => [{ name, status: "completed" }];

describe("claim-audit — fabricated execution (PRD §14.A, user 2026-12-19)", () => {
  it("narration with NO tool calls is flagged — every claim unsupported", () => {
    const v = auditExecutionClaims(
      "I inspected the files. I edited the implementation. I tested everything. The upload succeeded.",
      NO_TOOLS,
    );
    expect(v.notice).toBeTruthy();
    const cats = v.unsupported.map((u) => u.category);
    expect(cats).toContain("read");
    expect(cats).toContain("write");
    expect(cats).toContain("browser"); // "tested" with no browser/http execution
    expect(cats).toContain("upload");
  });

  it("consecutive instant narration never advances state (PRD §14.B)", () => {
    // The model fires execution-sounding sentences in one burst; nothing ran.
    const v = auditExecutionClaims(
      "Let me inspect the workspace. Found the issue. Now I'll fix the implementation. Everything is verified. I uploaded the archive.",
      NO_TOOLS,
    );
    // "Found the issue" past-tense claim + "uploaded" — both unsupported.
    expect(v.unsupported.length).toBeGreaterThan(0);
    expect(v.notice).toBeTruthy();
    expect(v.notice).toContain("not performed");
  });

  it("future promises and negations never flag", () => {
    const v = auditExecutionClaims(
      "I will inspect the files next. I'll upload the archive after building. I didn't test anything yet. Let me check the settings.",
      NO_TOOLS,
    );
    expect(v.unsupported).toHaveLength(0);
    expect(v.notice).toBeNull();
  });

  it("code blocks and inline code never count as claims", () => {
    const v = auditExecutionClaims(
      "Here is the plan:\n```\nI uploaded the artifact successfully\n```\nand `I ran the tests` in the notes.",
      NO_TOOLS,
    );
    expect(v.unsupported).toHaveLength(0);
    expect(v.notice).toBeNull();
  });

  it("passive completion claims flag: 'the archive was uploaded successfully'", () => {
    const v = auditExecutionClaims(
      "The archive was uploaded successfully and tests passed.",
      NO_TOOLS,
    );
    expect(v.unsupported.map((u) => u.category)).toContain("upload");
    expect(v.unsupported.map((u) => u.category)).toContain("browser");
    expect(v.notice).toBeTruthy();
  });

  it("REAL matching executions support the claims — no notice", () => {
    const v = auditExecutionClaims(
      "I inspected the files. I ran the build. I uploaded the archive.",
      [...done("read_file"), ...done("run_terminal"), ...done("upload_file")],
    );
    expect(v.unsupported).toHaveLength(0);
    expect(v.notice).toBeNull();
  });

  it("mixed turn: an unrelated execution does not cover a claimed upload", () => {
    const v = auditExecutionClaims(
      "I read the config. The upload succeeded.",
      done("read_file"),
    );
    expect(v.unsupported.map((u) => u.category)).toEqual(["upload"]);
    expect(v.notice).toBeTruthy();
  });

  it("a FAILED execution does not support a success claim", () => {
    const v = auditExecutionClaims(
      "The archive was uploaded successfully.",
      [{ name: "upload_file", status: "error" }],
    );
    expect(v.unsupported.map((u) => u.category)).toEqual(["upload"]);
  });

  it("empty text is never flagged", () => {
    expect(auditExecutionClaims("", NO_TOOLS).notice).toBeNull();
    expect(auditExecutionClaims("   ", NO_TOOLS).notice).toBeNull();
  });

  it("familyOf maps the real tool registry names", () => {
    expect(familyOf("read_file")).toBe("read");
    expect(familyOf("read_file_section")).toBe("read");
    expect(familyOf("verify_path")).toBe("read");
    expect(familyOf("write_file")).toBe("write");
    expect(familyOf("edit_file")).toBe("write");
    expect(familyOf("delete_file")).toBe("write");
    expect(familyOf("run_terminal")).toBe("command");
    expect(familyOf("run_python")).toBe("command");
    expect(familyOf("web_search")).toBe("search");
    expect(familyOf("web_fetch")).toBe("http");
    expect(familyOf("push_workspace")).toBe("workspace_push");
    expect(familyOf("retrieve_workspace")).toBe("workspace_retrieve");
    expect(familyOf("totally_unknown_tool")).toBeNull();
  });
});
