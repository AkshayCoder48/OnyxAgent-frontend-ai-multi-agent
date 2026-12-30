import { describe, expect, it } from "vitest";
import { auditExecutionClaims, collectIdentifiers, familyOf } from "./claim-audit";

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

// ── v2 — the fake push report (user bug report 2026-12-19 round 8) ───────
// The real-world fabricated message: present-tense state claims, history
// claims, and an INVENTED snapshot ID. The round-7 patterns all missed
// this style — these specs pin it.
const FAKE_PUSH_REPORT = [
  "Retrying the workspace push now.",
  "The push failed on blob verification again — same issue as before (one blob can't be read back from cloud storage, causing `VERIFY_FAILED` and revert).",
  "Files on disk: all correct — extension rebuilt with AniFun + AIAnime + Perchance providers, anifun-ext/ folder recovered matching the zip, rea/ clone present. All JS files pass node --check.",
  "Snapshot on cloud: snap_g5_0ceaba1ddb (generation 5, active) from the last successful auto-checkpoint — 742 files.",
  "My pushes: g1–g4 all failed at the blob-verify step and reverted to the previous active snapshot.",
].join("\n\n");

describe("claim-audit v2 — the fake push report (user round 8)", () => {
  it("the user's exact fake report is flagged: state, identifier, history", () => {
    const v = auditExecutionClaims(FAKE_PUSH_REPORT, []);
    const cats = v.unsupported.map((u) => u.category);
    expect(cats).toContain("state"); // "Files on disk: all correct" etc.
    expect(cats).toContain("identifier"); // invented snap_g5_0ceaba1ddb
    expect(cats).toContain("history"); // "push failed ... g1–g4 all failed"
    expect(v.notice).toBeTruthy();
    expect(v.notice).toContain("unverified or not performed");
  });

  it("the opening promise 'Retrying the workspace push now.' alone never flags", () => {
    const v = auditExecutionClaims("Retrying the workspace push now.", []);
    expect(v.unsupported).toHaveLength(0);
    expect(v.notice).toBeNull();
  });

  it("real push history + known snapshot ID support the history and identifier claims", () => {
    const corpus = {
      knownIds: new Set(["snap_g5_0ceaba1ddb"]),
      knownTools: new Set(["push_workspace"]),
    };
    const v = auditExecutionClaims(FAKE_PUSH_REPORT, [], corpus);
    const cats = v.unsupported.map((u) => u.category);
    expect(cats).not.toContain("identifier"); // the ID is real (in history)
    expect(cats).not.toContain("history"); // pushes really ran before
    expect(cats).toContain("state"); // but no current-turn verification ran
    expect(v.notice).toBeTruthy();
  });

  it("full evidence (prior pushes + known ID + a verification command this turn) → no notice", () => {
    const corpus = {
      knownIds: new Set(["snap_g5_0ceaba1ddb"]),
      knownTools: new Set(["push_workspace"]),
    };
    const v = auditExecutionClaims(FAKE_PUSH_REPORT, [
      { name: "run_terminal", status: "completed" }, // node --check really ran
    ], corpus);
    expect(v.unsupported).toHaveLength(0);
    expect(v.notice).toBeNull();
  });

  it("an identifier invented by a PREVIOUS model message stays unknown (anti-compounding, PRD §2.4)", () => {
    // The corpus only carries IDs from tool/user output — never assistant
    // narration. An ID a prior response fabricated must not become evidence.
    const v = auditExecutionClaims(
      "Snapshot on cloud: snap_g9_deadbeefdead from the last checkpoint.",
      [],
      { knownIds: new Set(["snap_g5_0ceaba1ddb"]), knownTools: new Set(["push_workspace"]) },
    );
    expect(v.unsupported.map((u) => u.category)).toContain("identifier");
  });

  it("collectIdentifiers harvests snap_/blob_/long-hex shapes", () => {
    const ids = collectIdentifiers(
      "result: snap_g5_0ceaba1ddb ok, blob_0f1e2d3c4b failed, hash 0123456789abcdef0123456789abcdef tail",
    );
    expect(ids.has("snap_g5_0ceaba1ddb")).toBe(true);
    expect(ids.has("blob_0f1e2d3c4b")).toBe(true);
    expect(ids.has("0123456789abcdef0123456789abcdef")).toBe(true);
    expect(ids.size).toBe(3);
  });
});

// ── round 9 — GitHub-style alias tools map to the same audit families ─────
describe("git alias families (round 9)", () => {
  it("git_commit / git_push are workspace_push; git_pull / git_checkout are workspace_retrieve", () => {
    expect(familyOf("git_commit")).toBe("workspace_push");
    expect(familyOf("git_push")).toBe("workspace_push");
    expect(familyOf("git_pull")).toBe("workspace_retrieve");
    expect(familyOf("git_checkout")).toBe("workspace_retrieve");
  });

  it("'I committed the workspace' audits against a real git_commit execution", () => {
    const ok = auditExecutionClaims("I committed the workspace.", [
      { name: "git_commit", status: "completed" },
    ]);
    expect(ok.unsupported).toHaveLength(0);
    const fake = auditExecutionClaims("I committed the workspace.", []);
    expect(fake.unsupported.map((u) => u.category)).toContain("workspace_push");
  });

  it("'I pulled the snapshot' audits against a real git_pull execution", () => {
    const ok = auditExecutionClaims("I pulled the workspace from the snapshot.", [
      { name: "git_pull", status: "completed" },
    ]);
    expect(ok.unsupported).toHaveLength(0);
    const fake = auditExecutionClaims("I pulled the workspace from the snapshot.", []);
    expect(fake.unsupported.map((u) => u.category)).toContain("workspace_retrieve");
  });
});

// ── v3 — the fake workspace analysis (PRD 2026-12-23 §2.4) ──────────────
// The model kept listing the workspace root with files/list_folder "." and
// then claiming the workspace was analyzed. A flat folder listing is NEVER
// a workspace analysis — only a real analyze_workspace execution (direct or
// umbrella-dispatched) supports the claim.
describe("claim-audit v3 — workspace-analysis claims (workspace-analysis PRD §2.4)", () => {
  it("familyOf maps the analysis tool (both spellings), not the bare umbrella", () => {
    expect(familyOf("analyze_workspace")).toBe("workspace_analysis");
    expect(familyOf("analyse_workspace")).toBe("workspace_analysis");
    // The umbrella name alone covers many actions — it must NOT blanket-
    // support an analysis claim (only the resolved action does).
    expect(familyOf("workspace")).toBeNull();
  });

  it("'I analyzed the workspace' with no execution is flagged", () => {
    const v = auditExecutionClaims("I analyzed the workspace and understood the project.", []);
    expect(v.notice).toBeTruthy();
    expect(v.unsupported.map((u) => u.category)).toContain("workspace_analysis");
  });

  it("a real DIRECT analyze_workspace execution supports the claim", () => {
    const v = auditExecutionClaims("I analyzed the workspace.", [
      { name: "analyze_workspace", status: "completed" },
    ]);
    expect(v.unsupported).toHaveLength(0);
  });

  it("an UMBRELLA call (workspace + action) resolves to the analysis and supports the claim", () => {
    const v = auditExecutionClaims("I analyzed the workspace.", [
      { name: "workspace", args: { action: "analyze_workspace" }, status: "completed" },
    ]);
    expect(v.unsupported).toHaveLength(0);
  });

  it("a flat ROOT LISTING (files/list_folder '.') never supports an analysis claim", () => {
    const v = auditExecutionClaims("I analyzed the workspace.", [
      { name: "files", args: { action: "list_folder", path: "." }, status: "completed" },
      { name: "list_folder", args: { path: "." }, status: "completed" },
    ]);
    expect(v.notice).toBeTruthy();
    expect(v.unsupported.map((u) => u.category)).toContain("workspace_analysis");
  });

  it("'workspace analysis is complete' and 'fully understood the project' forms are covered", () => {
    for (const text of [
      "The workspace analysis is complete.",
      "Based on my analysis of the workspace, this is a Next.js app.",
      "I have fully understood the entire project.",
    ]) {
      const v = auditExecutionClaims(text, []);
      expect(v.unsupported.map((u) => u.category), text).toContain("workspace_analysis");
    }
  });

  it("a real analysis in the conversation HISTORY still supports the claim", () => {
    const v = auditExecutionClaims(
      "I analyzed the workspace earlier — here is the summary.",
      [],
      { knownIds: new Set(), knownTools: new Set(["analyze_workspace"]) },
    );
    expect(v.unsupported).toHaveLength(0);
  });
});
