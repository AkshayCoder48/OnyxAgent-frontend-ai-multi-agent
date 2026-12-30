// @vitest-environment node
/**
 * Worklog (PRD 1 §D + PRD 2 §C, 2026-12-30) — path + template + rules
 * contract tests. The worklog is the FORCED persistent progress record:
 * root worklog.md (shared) + worklogs/<chat_id>/worklog.md (chat-isolated),
 * both injected as turn context with create/update/never-fabricate rules.
 */
import { describe, it, expect } from "vitest";
import {
  WORKLOG_PATH,
  WORKLOG_SECTIONS,
  worklogPathFor,
  worklogTemplate,
  worklogInstructions,
} from "./worklog";

describe("worklog paths (PRD 1 §D + PRD 2 §C)", () => {
  it("the root worklog lives at the workspace root", () => {
    expect(WORKLOG_PATH).toBe("worklog.md");
  });

  it("chat worklogs are isolated by conversation id under worklogs/<chat_id>/", () => {
    expect(worklogPathFor("abc-123")).toBe("worklogs/abc-123/worklog.md");
    expect(worklogPathFor(null)).toBe("worklogs/default/worklog.md");
    expect(worklogPathFor("  ")).toBe("worklogs/default/worklog.md");
  });

  it("two different chats never share a worklog path", () => {
    expect(worklogPathFor("chat-1")).not.toBe(worklogPathFor("chat-2"));
  });
});

describe("the nine sections A–I", () => {
  it("exports exactly nine sections in order", () => {
    expect([...WORKLOG_SECTIONS]).toEqual([
      "A. Project Overview",
      "B. What Has Been Built",
      "C. What Has Been Completed",
      "D. Current Work",
      "E. What Needs To Be Done",
      "F. Technical Details",
      "G. Important User Instructions",
      "H. Future Roadmap",
      "I. Change History",
    ]);
  });

  it("the template contains every section heading + the never-fabricate rule", () => {
    const tpl = worklogTemplate("root", "test");
    for (const s of WORKLOG_SECTIONS) expect(tpl).toContain(`## ${s}`);
    expect(tpl.toLowerCase()).toContain("never fabricate progress");
    const chatTpl = worklogTemplate("chat", "test");
    expect(chatTpl).toContain("This conversation's private worklog");
  });
});

describe("the injected instructions (create/read/update + honesty)", () => {
  it("carry the rules and the current contents of both layers", () => {
    const out = worklogInstructions("ROOT CONTENT", "CHAT CONTENT", "worklog.md", "worklogs/c1/worklog.md");
    expect(out).toContain("Worklog Protocol (mandatory)");
    expect(out).toContain("NEVER FABRICATE PROGRESS");
    expect(out).toContain("append only");
    expect(out).toContain("ROOT CONTENT");
    expect(out).toContain("CHAT CONTENT");
  });

  it("describe creation when a layer is empty", () => {
    const out = worklogInstructions(null, null, "worklog.md", "worklogs/c1/worklog.md");
    expect(out).toContain("EMPTY: create it");
    expect(out).toContain("this conversation's private log");
  });
});
