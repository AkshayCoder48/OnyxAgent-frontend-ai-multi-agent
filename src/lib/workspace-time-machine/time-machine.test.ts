import { describe, expect, it } from "vitest";
import { diffSnapshots, diffLines } from "./diff";
import { planFusion, type FusionSource } from "./fusion";
import { searchSnapshots } from "./search";
import { listSnapshotFiles, snapshotDirectories } from "./historical";
import type { SnapshotFileMeta, WorkspaceSnapshotRow } from "./types";

function meta(path: string, sha: string, size = 10, binary = false): SnapshotFileMeta {
  return { path, sha256: sha, size, binary };
}

function row(id: string, manifest: SnapshotFileMeta[], createdDaysAgo = 1): WorkspaceSnapshotRow {
  return {
    id,
    user_id: "u1",
    conversation_id: null,
    name: `snapshot ${id}`,
    description: "",
    kind: "manual",
    created_at: Date.now() - createdDaysAgo * 86400_000,
    file_count: manifest.length,
    total_bytes: manifest.reduce((s, m) => s + m.size, 0),
    partial: false,
    manifest,
    integrity: { status: "unverified", verifiedAt: null, filesChecked: 0, mismatches: [] },
  };
}

function fusionSource(r: WorkspaceSnapshotRow): FusionSource {
  return { snapshotId: r.id, name: r.name, createdAt: r.created_at, manifest: r.manifest };
}

describe("snapshot diff (PRD §5.2)", () => {
  const a = row("a", [
    meta("src/app.tsx", "h1"),
    meta("src/old.ts", "h2"),
    meta("logo.png", "h3", 2048, true),
    meta("src/lib/util.ts", "h4"),
  ]);
  const b = row("b", [
    meta("src/app.tsx", "h1"),          // unchanged
    meta("src/app2.tsx", "h2"),          // renamed from src/old.ts (same content)
    meta("logo.png", "h9", 2048, true),  // modified binary
    meta("src/lib/util.ts", "h5"),       // modified text
    meta("docs/README.md", "h6"),        // added (new directory)
  ]);
  const contentsA = new Map([["src/lib/util.ts", "line1\nline2\nline3"]]);
  const contentsB = new Map([["src/lib/util.ts", "line1\nline2-changed\nline3"]]);
  const readA = async (p: string) => contentsA.get(p) ?? "";
  const readB = async (p: string) => contentsB.get(p) ?? "";

  it("classifies added / modified / renamed / unchanged", async () => {
    const diff = await diffSnapshots(a.id, a.manifest, b.id, b.manifest, readA, readB);
    expect(diff.added.map((f) => f.path)).toEqual(["docs/README.md"]);
    expect(diff.modified.map((f) => f.path).sort()).toEqual(["logo.png", "src/lib/util.ts"]);
    expect(diff.renamed).toEqual([
      expect.objectContaining({ path: "src/app2.tsx", renamedFrom: "src/old.ts" }),
    ]);
    expect(diff.deleted).toHaveLength(0); // src/old.ts was a rename, not a delete
    expect(diff.unchanged).toBe(1);
    expect(diff.directories.added).toEqual(["docs"]);
  });

  it("produces line-level content diffs for text files only", async () => {
    const diff = await diffSnapshots(a.id, a.manifest, b.id, b.manifest, readA, readB);
    const text = diff.modified.find((f) => f.path === "src/lib/util.ts")!;
    expect(text.lines).toBeDefined();
    expect(text.lines!.added).toBe(1);
    expect(text.lines!.removed).toBe(1);
    const bin = diff.modified.find((f) => f.path === "logo.png")!;
    expect(bin.lines).toBeUndefined(); // binary — no line diff
  });

  it("diffLines matches classic LCS behavior", () => {
    const d = diffLines("a\nb\nc", "a\nX\nc");
    expect(d.added).toBe(1);
    expect(d.removed).toBe(1);
    expect(d.hunks.length).toBeGreaterThan(0);
    expect(d.hunks[0]!.lines.some((l) => l.op === "-" && l.text === "b")).toBe(true);
    expect(d.hunks[0]!.lines.some((l) => l.op === "+" && l.text === "X")).toBe(true);
  });
});

describe("snapshot fusion (PRD §5.4)", () => {
  const s1 = row("s1", [meta("a.txt", "h1"), meta("shared.txt", "hX")], 3);
  const s2 = row("s2", [meta("b.txt", "h2"), meta("shared.txt", "hY")], 1);
  const f1 = fusionSource(s1);
  const f2 = fusionSource(s2);

  it("merges unique files and auto-merges identical duplicates", () => {
    const same = planFusion({
      sources: [f1, { ...f1, snapshotId: "s1-copy" }],
      policy: "identical",
    });
    expect(same.aborted).toBe(false);
    expect(same.merged.size).toBe(2);
    expect(same.identicalDuplicates).toBe(2);
  });

  it("NEVER silently overwrites conflicting versions (default policy)", () => {
    const plan = planFusion({ sources: [f1, f2], policy: "identical" });
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0]!.path).toBe("shared.txt");
    expect(plan.unresolved).toContain("shared.txt");
    expect(plan.merged.get("shared.txt")!.sha256).toBe("hX"); // oldest kept, not "won"
  });

  it("manual resolution picks the declared winner", () => {
    const plan = planFusion({
      sources: [f1, f2],
      policy: "manual",
      resolutions: { "shared.txt": "s2" },
    });
    expect(plan.unresolved).toHaveLength(0);
    expect(plan.merged.get("shared.txt")!.sha256).toBe("hY");
  });

  it("latest policy prefers the newest snapshot's version", () => {
    const plan = planFusion({ sources: [f1, f2], policy: "latest" });
    expect(plan.merged.get("shared.txt")!.sha256).toBe("hY"); // s2 is newer
  });

  it("fail policy aborts on the first conflict", () => {
    const plan = planFusion({ sources: [f1, f2], policy: "fail" });
    expect(plan.aborted).toBe(true);
    expect(plan.abortReason).toContain("shared.txt");
  });

  it("manual resolution with an UNKNOWN snapshot id stays unresolved", () => {
    const plan = planFusion({ sources: [f1, f2], policy: "manual", resolutions: { "shared.txt": "ghost" } });
    expect(plan.unresolved).toContain("shared.txt");
  });
});

describe("snapshot search (PRD §5.3)", () => {
  const rows = [
    row("sn1", [meta("src/animation-engine.ts", "h1"), meta("notes/api.md", "h2")]),
    row("sn2", [meta("src/animation-engine.ts", "h3"), meta("docs/deep.md", "h4")]),
  ];
  const reader = async (snapshotId: string, path: string) => {
    if (path === "src/animation-engine.ts") return "module animation engine { export const t = 1 }";
    if (path === "notes/api.md") return "the previous API implementation lived here";
    if (path === "docs/deep.md") return "animation engine internals: the animation engine drives timing";
    return "";
  };

  it("finds every snapshot containing a file name", async () => {
    const results = await searchSnapshots(rows, reader, { mode: "filename", query: "animation-engine.ts" });
    expect(results.length).toBe(2);
    expect(results.every((r) => r.matchType === "filename")).toBe(true);
  });

  it("searches by extension and folder", async () => {
    const ext = await searchSnapshots(rows, reader, { mode: "extension", query: "md" });
    expect(ext.length).toBe(2);
    const folder = await searchSnapshots(rows, reader, { mode: "folder", query: "docs" });
    expect(folder.length).toBe(1);
    expect(folder[0]!.snapshotId).toBe("sn2");
  });

  it("content search returns excerpts with the match", async () => {
    const results = await searchSnapshots(rows, reader, { mode: "content", query: "previous API implementation" });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.excerpt).toContain("previous API implementation");
  });

  it("semantic search uses documented keyword scoring (no fake embeddings)", async () => {
    const results = await searchSnapshots(rows, reader, { mode: "semantic", query: "animation engine timing" });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.matchType).toBe("semantic");
    expect(results[0]!.score).toBeGreaterThan(0);
    expect(results[0]!.score).toBeLessThanOrEqual(1);
  });
});

describe("historical inspection (PRD §5.5)", () => {
  it("lists a snapshot's filesystem, optionally scoped to a directory", () => {
    const r = row("sn", [meta("src/a.ts", "h"), meta("src/lib/b.ts", "h2"), meta("root.txt", "h3")]);
    const all = listSnapshotFiles(r);
    expect(all.length).toBe(3);
    const scoped = listSnapshotFiles(r, { dir: "src/lib" });
    expect(scoped.map((f) => f.path)).toEqual(["src/lib/b.ts"]);
    const dirs = snapshotDirectories(r);
    expect(dirs.get("src/lib")).toBe(1);
  });
});
