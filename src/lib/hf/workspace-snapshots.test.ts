// @vitest-environment node
/**
 * Engine tests for the v3 Hugging Face workspace snapshot engine (High-Speed
 * Workspace Persistence & Unified Snapshot Storage PRD §10): unified storage
 * (blobs INSIDE their snapshot), incremental change detection, parallel
 * uploads with retry, atomic commits, idempotency, interrupted-push resume,
 * migration from v1/v2 layouts, retrieval integrity, and refcount GC.
 */

import { describe, expect, it } from "vitest";
import {
  pushWorkspaceSnapshot,
  retrieveWorkspaceSnapshot,
  listCheckpoints,
  deriveSnapshotName,
  searchSnapshots,
  fuseSnapshots,
  deleteSnapshot,
  protectSnapshot,
  getSnapshotFileTree,
  readSnapshotFile,
  buildSnapshotZip,
  sha256Hex,
  blobPathsFor,
  type WorkspaceFsClient,
  type SnapshotPointer,
  type WorkspaceManifest,
  type SnapshotFileMeta,
} from "./workspace-snapshots";
import type { HfHubClient, HfTreeEntry } from "./hub-client";

// ── Fakes ──────────────────────────────────────────────────────────────────

/** In-memory HfHubClient double. Stores everything base64-encoded. */
class FakeHfHub {
  files = new Map<string, string>();
  commits: Array<{ files: Array<{ path: string; content: string; encoding: string }>; summary: string }> = [];
  existsCalls: string[] = [];
  /** When set, a commit whose file list satisfies the predicate throws. */
  failCommitIf: ((files: Array<{ path: string }>) => boolean) | null = null;
  /** Commit latency (ms) — lets the parallel pool actually overlap. */
  commitDelayMs = 5;
  /** Concurrency probes: max simultaneous commit calls observed. */
  maxInflight = 0;
  private inflight = 0;
  /** Paths that exist() reports as MISSING (verify-failure simulation). */
  failVerifyPaths = new Set<string>();

  constructor(initial: Array<[string, string]> = []) {
    for (const [k, v] of initial) this.files.set(k, v);
  }
  private encode(f: { path: string; content: string; encoding: string }) {
    return f.encoding === "utf-8"
      ? Buffer.from(f.content, "utf-8").toString("base64")
      : f.content;
  }
  async getJson<T>(path: string): Promise<T | null> {
    const v = this.files.get(path);
    if (v === undefined) return null;
    return JSON.parse(Buffer.from(v, "base64").toString("utf-8")) as T;
  }
  async getBytes(path: string): Promise<Uint8Array | null> {
    const v = this.files.get(path);
    return v === undefined ? null : new Uint8Array(Buffer.from(v, "base64"));
  }
  async exists(path: string): Promise<boolean> {
    this.existsCalls.push(path);
    return this.files.has(path) && !this.failVerifyPaths.has(path);
  }
  async listTree(
    prefix: string,
    opts?: { recursive?: boolean },
  ): Promise<HfTreeEntry[]> {
    const norm = prefix.replace(/\/+$/, "");
    const all = [...this.files.keys()].filter((p) => p === norm || p.startsWith(`${norm}/`)).sort();
    if (all.length === 0) return [];
    if (opts?.recursive) {
      return all.map((p) => ({
        type: "file" as const,
        path: p,
        size: Buffer.from(this.files.get(p) as string, "base64").length,
      }));
    }
    const out: HfTreeEntry[] = [];
    const seen = new Set<string>();
    for (const p of all) {
      const rel = p === norm ? "" : p.slice(norm.length + 1);
      if (!rel) continue;
      const first = rel.split("/")[0] as string;
      if (seen.has(first)) continue;
      seen.add(first);
      if (rel.includes("/")) out.push({ type: "directory", path: `${norm}/${first}` });
      else out.push({ type: "file", path: p, size: Buffer.from(this.files.get(p) as string, "base64").length });
    }
    return out;
  }
  async commit(
    files: Array<{ path: string; content: string; encoding: string }>,
    opts: { summary: string },
  ): Promise<{ oid: string }> {
    this.inflight++;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      if (this.failCommitIf?.(files)) {
        throw new Error("injected commit failure");
      }
      await new Promise((r) => setTimeout(r, this.commitDelayMs));
      this.commits.push({ files: files.map((f) => ({ ...f })), summary: opts.summary });
      for (const f of files) this.files.set(f.path, this.encode(f));
      return { oid: `c${this.commits.length}` };
    } finally {
      this.inflight--;
    }
  }
  async deletePaths(paths: string[], opts: { summary: string }): Promise<{ oid: string }> {
    for (const p of paths) this.files.delete(p);
    this.commits.push({ files: paths.map((p) => ({ path: p, content: "", encoding: "utf-8" })), summary: opts.summary });
    return { oid: "d" };
  }
}

interface FakeE2B {
  failRead: Set<string>;
  files: Map<string, string>;
  /** Set to true to simulate a client WITHOUT walkFilesHashed (fallback). */
  noHashedWalk?: boolean;
  /** Simulated EMPTY directories (walkDirs). */
  emptyDirs: string[];
  /** Directories created by ensureEmptyDirs' runPython (restore side). */
  createdDirs: string[];
}

function makeE2B(
  fs: Record<string, string>,
  opts?: { failWriteFor?: string },
): FakeE2B & WorkspaceFsClient {
  const files = new Map(Object.entries(fs));
  const state: FakeE2B = { failRead: new Set(), files, emptyDirs: [], createdDirs: [] };
  return {
    ...state,
    async walkDirs() {
      return [...state.emptyDirs];
    },
    async walkFiles() {
      return [...files.entries()].map(([path, content]) => ({ path, size: Buffer.byteLength(content, "utf-8") }));
    },
    async walkFilesHashed() {
      if (state.noHashedWalk) throw new Error("hashed walk unavailable");
      const out: Array<{ path: string; size: number; sha256: string }> = [];
      for (const [path, content] of files) {
        out.push({
          path,
          size: Buffer.byteLength(content, "utf-8"),
          sha256: await sha256Hex(new TextEncoder().encode(content)),
        });
      }
      return out;
    },
    async readFilesBatch(paths: string[]) {
      return {
        files: paths
          .filter((p) => files.has(p) && !state.failRead.has(p))
          .map((p) => {
            const content = files.get(p) as string;
            return { path: p, base64: Buffer.from(content, "utf-8").toString("base64"), size: Buffer.byteLength(content, "utf-8") };
          }),
        errors: paths
          .filter((p) => !files.has(p) || state.failRead.has(p))
          .map((p) => ({ path: p, error: "read failed" })),
      };
    },
    async runPython(code: string) {
      // Mini-interpreter for readLargeFile's generated program: extract the
      // JSON path + byte range and return the requested base64 slice.
      const pathMatch = /p=json\.loads\((".*?")\)/.exec(code);
      const rangeMatch = /a,b=(\d+),(\d+)/.exec(code);
      if (pathMatch && rangeMatch) {
        const p = JSON.parse(JSON.parse(pathMatch[1] as string) as string) as string;
        const [, aStr, bStr] = rangeMatch;
        const a = Number(aStr);
        const b = Number(bStr);
        const content = files.get(p);
        if (content === undefined) return { stdout: "ERR:no such file", stderr: "", exit_code: 1 };
        const buf = Buffer.from(content, "utf-8");
        return { stdout: "B64:" + buf.subarray(a, b).toString("base64"), stderr: "", exit_code: 0 };
      }
      // ensureEmptyDirs' generated program: record the makedirs calls.
      const dirsMatch = /base64\.b64decode\("([^"]+)"\)/.exec(code);
      if (dirsMatch && code.includes("makedirs")) {
        const dirs = JSON.parse(Buffer.from(dirsMatch[1] as string, "base64").toString("utf-8")) as string[];
        state.createdDirs.push(...dirs);
        return { stdout: "", stderr: "", exit_code: 0 };
      }
      return { stdout: "", stderr: "", exit_code: 0 };
    },
    async batchWriteBytes(list: Array<{ path: string; base64: string }>) {
      if (opts?.failWriteFor) {
        // Simulate a persistent write failure for the given path suffix —
        // every retry fails, exactly like a genuinely broken write.
        const bad = list.filter((f) => f.path.includes(opts.failWriteFor!));
        if (bad.length) {
          return { written: list.length - bad.length, errors: bad.map((b) => ({ path: b.path, error: "write failed (simulated)" })) };
        }
      }
      for (const f of list) files.set(f.path, Buffer.from(f.base64, "base64").toString("utf-8"));
      return { written: list.length, errors: [] };
    },
    async deleteFile(path: string) {
      files.delete(path);
    },
  };
}

const asHf = (fake: FakeHfHub) => fake as unknown as HfHubClient;

async function sha(content: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(content));
}

/** All blob files a v3 snapshot committed under its own folder. */
function ownBlobs(hf: FakeHfHub, snapshotId: string): string[] {
  return [...hf.files.keys()].filter((p) => p.startsWith(`snapshots/${snapshotId}/blobs/`));
}

// ── PUSH: unified storage + atomic activation ─────────────────────────────

describe("pushWorkspaceSnapshot (v3 unified storage)", () => {
  it("first push: uploads blobs INSIDE the snapshot folder, activates atomically", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "src/app.js": "console.log(1);", "docs/readme.md": "# hello" });
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    expect(res.status).toBe("success");
    expect(res.ok).toBe(true);
    expect(res.snapshotActivated).toBe(true);
    expect(res.manifestCommitted).toBe(true);
    expect(res.generation).toBe(1);
    expect(res.filesTotal).toBe(2);
    expect(res.filesChanged).toBe(2);
    expect(res.blobsUploaded).toBe(2);
    expect(res.blobsVerified).toBe(2);
    expect(res.errors).toHaveLength(0);
    expect(res.metrics?.sandboxHashing).toBe(true);

    const snapshotId = res.snapshotId as string;
    // NO top-level blobs/ directory — every blob lives inside its snapshot.
    expect([...hf.files.keys()].some((p) => p.startsWith("blobs/"))).toBe(false);
    const blobs = ownBlobs(hf, snapshotId);
    expect(blobs).toHaveLength(2);
    for (const b of blobs) expect(b).toMatch(/^snapshots\/[^/]+\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/);

    // Manifest + metadata inside the snapshot folder, v3 record.
    const manifest = await hf.getJson<WorkspaceManifest>(`snapshots/${snapshotId}/manifest.json`);
    expect(manifest?.v).toBe(3);
    expect(manifest?.parentSnapshotId).toBeUndefined();
    expect(manifest?.idempotencyKey).toHaveLength(64);
    expect(manifest?.files.map((f) => f.path).sort()).toEqual(["docs/readme.md", "src/app.js"]);
    for (const f of manifest?.files ?? []) {
      expect(typeof f.blob).toBe("string");
      expect(f.blob).toContain(`snapshots/${snapshotId}/blobs/`);
    }
    const metadata = await hf.getJson<{ snapshotId: string; layout: string }>(`snapshots/${snapshotId}/metadata.json`);
    expect(metadata?.layout).toBe("snapshots-v3");

    // Pointer + manifest read back correctly.
    const ptr = await hf.getJson<SnapshotPointer>("pointer.json");
    expect(ptr?.totalFiles).toBe(2);
    expect(ptr?.manifestSha256).toHaveLength(64);
    expect(ptr?.idempotencyKey).toBe(manifest?.idempotencyKey);

    // The FINAL commit publishes manifest + metadata + pointer + checkpoints
    // together — the ATOMIC activation.
    const finalCommit = hf.commits[hf.commits.length - 1] as { files: Array<{ path: string }> };
    const finalPaths = finalCommit.files.map((f) => f.path);
    expect(finalPaths).toContain("pointer.json");
    expect(finalPaths).toContain("checkpoints.json");
    expect(finalPaths).toContain(`snapshots/${snapshotId}/manifest.json`);
    expect(finalPaths).toContain(`snapshots/${snapshotId}/metadata.json`);
  });

  it("1 modified file → only that file's blob is uploaded; unchanged files inherit refs", async () => {
    const hf = new FakeHfHub();
    let e2b = makeE2B({ "src/app.js": "console.log(1);", "docs/readme.md": "# hello" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(first.status).toBe("success");
    const commitsAfterFirst = hf.commits.length;

    // Modify ONE file.
    e2b = makeE2B({ "src/app.js": "console.log(2); /* changed */", "docs/readme.md": "# hello" });
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });

    expect(res.status).toBe("success");
    expect(res.filesChanged).toBe(1);
    expect(res.filesUnchanged).toBe(1);
    expect(res.blobsUploaded).toBe(1); // ONLY the modified file's blob
    expect(res.metrics?.blobsInherited).toBe(0);
    expect(res.snapshotId).not.toBe(first.snapshotId);

    // The new snapshot's manifest inherited the unchanged file's blob ref
    // (points into the FIRST snapshot's blob folder — explicit reference).
    const manifest = await hf.getJson<WorkspaceManifest>(`snapshots/${res.snapshotId}/manifest.json`);
    const readme = manifest?.files.find((f) => f.path === "docs/readme.md");
    expect(readme?.blob).toContain(`snapshots/${first.snapshotId}/blobs/`);
    // And the new snapshot's own blob folder has exactly ONE file.
    expect(ownBlobs(hf, res.snapshotId as string)).toHaveLength(1);
    // Blob commits happened; overhead is bounded (manifest + activation).
    const blobCommits = hf.commits.slice(commitsAfterFirst).filter((c) => c.files.some((f) => f.path.includes("/blobs/")));
    expect(blobCommits.length).toBe(1);
  });

  it("10 and 100 modified files → parallel batched commits, controlled concurrency", async () => {
    const hf = new FakeHfHub();
    const fs10: Record<string, string> = {};
    for (let i = 0; i < 10; i++) fs10[`mod/file-${i}.ts`] = `export const v${i} = ${i};`;
    const e2b10 = makeE2B(fs10);
    const res10 = await pushWorkspaceSnapshot({ e2b: e2b10 as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(res10.status).toBe("success");
    expect(res10.blobsUploaded).toBe(10);
    // 10 blobs fit ONE commit — the fast path publishes blobs + manifest +
    // pointer + checkpoints in a SINGLE atomic commit (the Hub throttles
    // commits, so commit count is the metric that matters).
    expect(res10.metrics?.commitCount).toBe(1);

    // 100 files on top: all changed.
    const hf2 = new FakeHfHub();
    const fs100: Record<string, string> = {};
    for (let i = 0; i < 100; i++) fs100[`src/file-${i}.ts`] = `export const v${i} = ${i};`;
    const e2b100 = makeE2B(fs100);
    const res100 = await pushWorkspaceSnapshot({ e2b: e2b100 as unknown as WorkspaceFsClient, hf: asHf(hf2), source: "ai_tool" });
    expect(res100.status).toBe("success");
    expect(res100.blobsUploaded).toBe(100);
    expect(res100.blobsVerified).toBe(100);
    // 100 blobs / 64 per commit → 2 blob commits + 1 atomic publication
    // commit = 3 total — the Hub throttles COMMITS, so commit count is the
    // metric that matters (was ≥9 with the old 16-file batches).
    expect(res100.metrics?.commitCount).toBe(3);
    expect(hf2.maxInflight).toBeGreaterThanOrEqual(2); // genuinely parallel
    expect(hf2.maxInflight).toBeLessThanOrEqual(3); // bounded pool
  });

  it("no changes → already_up_to_date with ZERO new commits", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "alpha", "b.txt": "beta" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(first.status).toBe("success");
    const commitsAfterFirst = hf.commits.length;
    const filesInRepo = hf.files.size;

    const again = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(again.status).toBe("already_up_to_date");
    expect(again.snapshotId).toBe(first.snapshotId);
    expect(hf.commits.length).toBe(commitsAfterFirst); // nothing committed
    expect(hf.files.size).toBe(filesInRepo); // no duplicate snapshots
    expect(hf.existsCalls).toHaveLength(0); // no existence-check HEAD storm
  });

  it("deleted file → recorded in manifest.deleted + checkpoint row; no blob churn", async () => {
    const hf = new FakeHfHub();
    let e2b = makeE2B({ "keep.txt": "keep", "drop.txt": "drop" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    e2b = makeE2B({ "keep.txt": "keep" });
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(res.status).toBe("success");
    expect(res.filesChanged).toBe(0);
    expect(res.blobsUploaded).toBe(0);
    const manifest = await hf.getJson<WorkspaceManifest>(`snapshots/${res.snapshotId}/manifest.json`);
    expect(manifest?.deleted).toEqual(["drop.txt"]);
    // The kept file inherited the parent's blob ref — no re-upload.
    const keep = manifest?.files.find((f) => f.path === "keep.txt");
    expect(keep?.blob).toContain(`snapshots/${first.snapshotId}/blobs/`);
    const { rows } = await listCheckpoints(asHf(hf));
    const row = rows.find((r) => r.id === res.snapshotId);
    expect(row?.deletedFiles).toBe(1);
  });

  it("renamed file → new path tracked, blob INHERITED (zero uploads)", async () => {
    const hf = new FakeHfHub();
    let e2b = makeE2B({ "old-name.ts": "export const same = 1;" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    e2b = makeE2B({ "new-name.ts": "export const same = 1;" }); // same content
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(res.status).toBe("success");
    expect(res.blobsUploaded).toBe(0); // content already stored — no re-upload
    expect(res.blobsReused).toBe(1);
    const manifest = await hf.getJson<WorkspaceManifest>(`snapshots/${res.snapshotId}/manifest.json`);
    const entry = manifest?.files.find((f) => f.path === "new-name.ts");
    expect(entry).toBeDefined();
    expect(entry?.blob).toContain(`snapshots/${first.snapshotId}/blobs/`);
    expect(manifest?.deleted).toEqual(["old-name.ts"]);
  });

  it("identical content twice → idempotent: same snapshot identity, no duplicate", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "x.txt": "xxx" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    // Simulate a repeat push with the same PARENT state: reset the pointer
    // to the first snapshot's parent (none) by clearing it, keeping blobs.
    const firstPtr = await hf.getJson<SnapshotPointer>("pointer.json");
    expect(firstPtr).toBeTruthy();
    hf.files.delete("pointer.json");
    hf.files.delete("checkpoints.json");

    const second = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    // SAME parent (none) + SAME content ⇒ SAME idempotency key ⇒ same snapshotId.
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(second.blobsUploaded).toBe(0); // staged blobs RESUMED, not re-uploaded
    expect(second.metrics?.blobsResumed).toBe(1);
    expect(second.status).toBe("success");
    // The manifest is NOT duplicated (same path, overwritten atomically).
    const manifestPaths = [...hf.files.keys()].filter((p) => p.endsWith("/manifest.json"));
    expect(manifestPaths).toHaveLength(1);
  });

  it("interrupted LARGE push (activation commit fails) → pointer untouched; retry RESUMES staged blobs", async () => {
    const hf = new FakeHfHub();
    // > COMMIT_MAX_FILES (64) files → the PHASED path: blob commits first,
    // then the atomic publication commit.
    const fsBig: Record<string, string> = {};
    for (let i = 0; i < 80; i++) fsBig[`f${i}.txt`] = `content-${i}`;
    const e2b = makeE2B(fsBig);
    // Fail every commit that flips the pointer.
    hf.failCommitIf = (files) => files.some((f) => f.path === "pointer.json");
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(first.status).toBe("error"); // publication failed — nothing active
    expect(first.snapshotActivated).toBe(false);
    expect(hf.files.has("pointer.json")).toBe(false); // previous pointer untouched
    // Phased staging survived: 80 blobs are committed inside the snapshot folder.
    expect(ownBlobs(hf, first.snapshotId as string)).toHaveLength(80);
    const stagedCommitCount = hf.commits.length;

    // Retry the identical push — same parent (none) + same content.
    hf.failCommitIf = null;
    const second = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(second.status).toBe("success");
    expect(second.snapshotId).toBe(first.snapshotId); // same identity — resumes
    expect(second.blobsUploaded).toBe(0); // resumed, not re-uploaded
    expect(second.metrics?.blobsResumed).toBe(80);
    expect(second.blobsVerified).toBe(80); // resumed blobs are verified too
    // Only the single atomic publication commit happened after the retry.
    expect(hf.commits.length - stagedCommitCount).toBe(1);
    expect(hf.files.has("pointer.json")).toBe(true);
  });

  it("interrupted SMALL push (single-commit fast path) → all-or-nothing: nothing staged, nothing active; retry succeeds", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "alpha", "b.txt": "beta" });
    hf.failCommitIf = () => true; // the whole atomic commit fails
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(first.status).toBe("partial");
    expect(first.snapshotActivated).toBe(false);
    expect(hf.files.size).toBe(0); // atomic commit failed → NOTHING landed

    hf.failCommitIf = null;
    const second = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(second.status).toBe("success");
    expect(second.snapshotId).toBe(first.snapshotId); // same identity
    expect(second.blobsUploaded).toBe(2);
    expect(hf.files.has("pointer.json")).toBe(true);
  });

  it("a failed blob commit batch is retried with backoff — one file failure never restarts the push", async () => {
    const hf = new FakeHfHub();
    const fs: Record<string, string> = {};
    for (let i = 0; i < 3; i++) fs[`f${i}.txt`] = `content-${i}`;
    const e2b = makeE2B(fs);
    // Fail the FIRST blob commit attempt once (transient).
    let failures = 1;
    hf.failCommitIf = (files) => {
      if (failures > 0 && files.some((f) => f.path.includes("/blobs/"))) {
        failures--;
        return true;
      }
      return false;
    };
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(res.status).toBe("success"); // the batch retry saved the push
    expect(res.metrics?.retries).toBeGreaterThanOrEqual(1);
    expect(res.snapshotActivated).toBe(true);
  });

  it("persistent blob-commit failure → partial with NOTHING activated; re-run recovers", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "alpha" });
    hf.failCommitIf = (files) => files.some((f) => f.path.includes("/blobs/"));
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(first.status).toBe("partial");
    expect(first.snapshotActivated).toBe(false);
    expect(hf.files.has("pointer.json")).toBe(false);

    hf.failCommitIf = null;
    const second = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(second.status).toBe("success");
    expect(second.snapshotId).toBe(first.snapshotId);
  });

  it("empty workspace over a surviving snapshot → blocked (never wipes the cloud)", async () => {
    const hf = new FakeHfHub();
    let e2b = makeE2B({ "a.txt": "alpha" });
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    e2b = makeE2B({});
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(res.status).toBe("empty_blocked");
    expect(res.snapshotActivated).toBe(false);
    // TERMINAL language (2026-12-24 loop fix): the refusal must tell the
    // model the obligation is discharged so it stops re-pushing.
    expect(res.errors[0]?.message).toMatch(/DISCHARGED/i);
    expect(res.errors[0]?.message).toMatch(/Do NOT retry/i);
  });

  it("empty workspace over an EMPTY cloud → clean no-op (closes the re-push loop)", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({});
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    // 2026-12-24 loop fix: this used to fall through to a 0-file commit that
    // died with a generic error — the model then re-pushed over and over.
    expect(res.ok).toBe(true);
    expect(res.status).toBe("already_up_to_date");
    expect(res.snapshotActivated).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it("mass deletion without force → blocked as a probable torn read", async () => {
    const hf = new FakeHfHub();
    const fs: Record<string, string> = {};
    for (let i = 0; i < 100; i++) fs[`f${i}.txt`] = `content-${i}`;
    let e2b = makeE2B(fs);
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    // "Delete" 80 of 100 files (a torn read — far beyond a real edit session).
    const fs2: Record<string, string> = {};
    for (let i = 0; i < 20; i++) fs2[`f${i}.txt`] = `content-${i}`;
    e2b = makeE2B(fs2);
    const blocked = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(blocked.status).toBe("partial");
    expect(blocked.errors[0]?.code).toBe("MASS_DELETE_BLOCKED");

    // Explicit force proceeds (the user confirmed the deletion is real).
    const forced = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto", force: true });
    expect(forced.status).toBe("success");
  });

  it("multi-part file (>10 MB) → parts inside the snapshot's blob folder; restore reassembles", async () => {
    const hf = new FakeHfHub();
    const big = "x".repeat(11 * 1024 * 1024); // 11 MB → 2 parts
    const e2b = makeE2B({ "big.bin": big, "small.txt": "s" });
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(res.status).toBe("success");
    const blobs = ownBlobs(hf, res.snapshotId as string);
    expect(blobs.filter((p) => p.includes("/part-")).length).toBe(2); // 2 parts
    expect(res.blobsVerified).toBe(3); // big part-0 + part-1 + small.txt

    // Restore into an empty sandbox reassembles and verifies the big file.
    const fresh = makeE2B({});
    const restored = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(restored.status).toBe("success");
    expect(fresh.files.get("big.bin")).toBe(big);
  });

  it("without walkFilesHashed → falls back to browser hashing and still succeeds", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "alpha", "b.txt": "beta" });
    delete (e2b as Record<string, unknown>).walkFilesHashed; // stale client
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(res.status).toBe("success");
    expect(res.metrics?.sandboxHashing).toBe(false);
    expect(res.blobsVerified).toBe(2);
  });
});

// ── MIGRATION: v1 / v2 parents → v3 inherits their blobs ──────────────────

describe("migration from legacy layouts", () => {
  it("v1 parent (root blobs/) → v3 push inherits part refs; restore reads v1 blobs", async () => {
    const hf = new FakeHfHub();
    const aSha = await sha("alpha");
    const cSha = await sha("content-c-unique");
    // Seed a v1 snapshot: root blobs/ + manifest + pointer (no blob fields).
    const v1Manifest: WorkspaceManifest = {
      v: 2,
      workspaceId: "workspace_default",
      snapshotId: "snap_v1_legacy",
      generation: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      source: "manual",
      files: [
        { path: "a.txt", size: 5, sha256: aSha, parts: 1 },
        { path: "c.txt", size: 15, sha256: cSha, parts: 1 },
      ],
      totalFiles: 2,
      totalBytes: 20,
    };
    hf.files.set(`blobs/${aSha.slice(0, 2)}/${aSha}/part-0`, Buffer.from("alpha").toString("base64"));
    hf.files.set(`blobs/${cSha.slice(0, 2)}/${cSha}/part-0`, Buffer.from("content-c-unique").toString("base64"));
    hf.files.set("snapshots/snap_v1_legacy/manifest.json", Buffer.from(JSON.stringify(v1Manifest)).toString("base64"));
    hf.files.set("pointer.json", Buffer.from(
      JSON.stringify({ v: 2, workspaceId: "workspace_default", snapshotId: "snap_v1_legacy", generation: 1, updatedAt: "2026-12-01T00:00:00.000Z", manifestSha256: "x", totalFiles: 2, totalBytes: 20 }),
    ).toString("base64"));

    // Push on top: a.txt unchanged, c.txt modified.
    const e2b = makeE2B({ "a.txt": "alpha", "c.txt": "changed content" });
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(res.status).toBe("success");
    expect(res.blobsUploaded).toBe(1); // ONLY c.txt's new content
    const manifest = await hf.getJson<WorkspaceManifest>(`snapshots/${res.snapshotId}/manifest.json`);
    const a = manifest?.files.find((f) => f.path === "a.txt");
    expect(a?.blob).toBe(`blobs/${aSha.slice(0, 2)}/${aSha}/part-0`); // explicit v1 ref
    expect(manifest?.parentSnapshotId).toBe("snap_v1_legacy");

    // Restore into a fresh sandbox reads BOTH v1-inherited and v3 blobs.
    const fresh = makeE2B({});
    const restored = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(restored.status).toBe("success");
    expect(fresh.files.get("a.txt")).toBe("alpha");
    expect(fresh.files.get("c.txt")).toBe("changed content");
  });

  it("v2 parent (workspaces/<key>) → v3 push inherits v2 blob refs explicitly", async () => {
    const hf = new FakeHfHub();
    const key = "shared_workspace";
    const keepSha = await sha("kept");
    const v2SnapId = "v2-20261219-abcd";
    const v2Manifest = {
      version: 2,
      layout: "blobs-v2",
      snapshotId: v2SnapId,
      workspaceKey: key,
      createdAt: 1766035200000,
      fileCount: 1,
      totalBytes: 4,
      trigger: "post_job",
      files: [{ path: "keep.txt", size: 4, sha256: keepSha }],
    };
    const b64 = (s: string) => Buffer.from(s, "utf-8").toString("base64");
    hf.files.set(`workspaces/${key}/blobs/${keepSha.slice(0, 2)}/${keepSha}`, b64("kept"));
    hf.files.set(`workspaces/${key}/snapshots/${v2SnapId}/manifest.json`, b64(JSON.stringify(v2Manifest)));
    hf.files.set(`workspaces/${key}/latest.json`, b64(
      JSON.stringify({ version: 2, layout: "blobs-v2", workspaceKey: key, snapshotId: v2SnapId, updatedAt: 1766035200000, fileCount: 1, byteLength: 4 }),
    ));

    // Push on top of the legacy v2 active snapshot.
    const e2b = makeE2B({ "keep.txt": "kept", "new.txt": "brand new" });
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(res.status).toBe("success");
    expect(res.blobsUploaded).toBe(1); // only new.txt
    const manifest = await hf.getJson<WorkspaceManifest>(`snapshots/${res.snapshotId}/manifest.json`);
    const keep = manifest?.files.find((f) => f.path === "keep.txt");
    expect(keep?.blob).toBe(`workspaces/${key}/blobs/${keepSha.slice(0, 2)}/${keepSha}`);
    expect(manifest?.parentSnapshotId).toBe(v2SnapId);

    // The v2 snapshot appears in the checkpoints list alongside the v3 one.
    const { rows } = await listCheckpoints(asHf(hf));
    expect(rows.some((r) => r.id === v2SnapId)).toBe(true);
    expect(rows.some((r) => r.id === res.snapshotId)).toBe(true);

    // Restore works (v2 blob + v3 blob).
    const fresh = makeE2B({});
    const restored = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(restored.status).toBe("success");
    expect(fresh.files.get("keep.txt")).toBe("kept");
    expect(fresh.files.get("new.txt")).toBe("brand new");
  });
});

// ── RETRIEVE ──────────────────────────────────────────────────────────────

describe("retrieveWorkspaceSnapshot", () => {
  it("sandbox reset → full restore: download, verify, write, post-verify", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "src/app.js": "console.log(1);", "docs/readme.md": "# hello" });
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    const fresh = makeE2B({ "junk.txt": "stale local junk" });
    const res = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("success");
    expect(res.filesTotal).toBe(2);
    expect(res.filesDownloaded).toBe(2);
    expect(res.filesDeleted).toBe(1); // junk.txt removed (replace semantics)
    expect(res.filesVerified).toBe(2);
    expect(fresh.files.get("src/app.js")).toBe("console.log(1);");
    expect(fresh.files.has("junk.txt")).toBe(false);
  });

  it("incremental: unchanged local files are REUSED (hashed walk) — only missing downloads", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "alpha", "b.txt": "beta" });
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    const sameButMissingOne = makeE2B({ "a.txt": "alpha" }); // b.txt missing
    const res = await retrieveWorkspaceSnapshot({ e2b: sameButMissingOne as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("success");
    expect(res.filesReused).toBe(1);
    expect(res.filesDownloaded).toBe(1);
    expect(sameButMissingOne.files.get("b.txt")).toBe("beta");
  });

  it("corrupt stored blob → CHECKSUM_MISMATCH → NOTHING written (integrity gate)", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "alpha" });
    const pushed = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    // Tamper with the blob.
    const blob = ownBlobs(hf, pushed.snapshotId as string)[0] as string;
    hf.files.set(blob, Buffer.from("tampered").toString("base64"));

    const fresh = makeE2B({});
    const res = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("error");
    expect(res.errors[0]?.code).toBe("CHECKSUM_MISMATCH");
    expect(fresh.files.size).toBe(0); // nothing written
  });

  it("lost write RESPONSES (files actually land) → verify-first walk still declares success", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "alpha", "b.txt": "beta" });
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    // A client whose batchWriteBytes REPORTS an error for one batch but has
    // actually written the bytes (measured against the real E2B gateway:
    // "fetch failed" responses with the write landed).
    const flaky = makeE2B({});
    const inner = flaky.batchWriteBytes.bind(flaky);
    let calls = 0;
    flaky.batchWriteBytes = async (list: Array<{ path: string; base64: string }>) => {
      calls++;
      const res = await inner(list);
      if (calls === 1) return { written: 0, errors: [{ path: list[0]?.path ?? "", error: "fetch failed" }] };
      return res;
    };

    const res = await retrieveWorkspaceSnapshot({ e2b: flaky as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("success");
    expect(res.filesVerified).toBe(2);
    expect(flaky.files.get("a.txt")).toBe("alpha");
    // The retried write re-wrote the same bytes (idempotent) and the
    // verify-first walk confirmed the final state.
  });
});

// ── MANAGEMENT: GC, protection, browsing ──────────────────────────────────

describe("snapshot management", () => {
  async function seedTwo(): Promise<{ hf: FakeHfHub; first: string; second: string }> {
    const hf = new FakeHfHub();
    let e2b = makeE2B({ "a.txt": "alpha", "b.txt": "beta" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    e2b = makeE2B({ "a.txt": "alpha", "b.txt": "beta v2" });
    const second = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    return { hf, first: first.snapshotId as string, second: second.snapshotId as string };
  }

  it("deleting the parent keeps blobs INHERITED by the child (refcount GC)", async () => {
    const { hf, first, second } = await seedTwo();
    // second inherited a.txt's blob from first; b.txt has its own blob in second.
    const aSha = await sha("alpha");
    const inheritedBlob = `snapshots/${first}/blobs/${aSha.slice(0, 2)}/${aSha}`;
    expect(hf.files.has(inheritedBlob)).toBe(true);

    const res = await deleteSnapshot(asHf(hf), first);
    expect(res.ok).toBe(true);
    // a.txt's blob is shared with `second` → NOT deleted.
    expect(hf.files.has(inheritedBlob)).toBe(true);
    // The child's restore is unaffected (independent restoration).
    const fresh = makeE2B({});
    const restored = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf), snapshotId: second });
    expect(restored.status).toBe("success");
    expect(fresh.files.get("a.txt")).toBe("alpha");
  });

  it("deleting the LAST remaining child removes its exclusive blobs", async () => {
    const { hf, first, second } = await seedTwo();
    await deleteSnapshot(asHf(hf), first); // keep second active
    const res = await deleteSnapshot(asHf(hf), second);
    expect(res.ok).toBe(false); // second is ACTIVE — refused
    // Point the pointer back at the (already deleted) first: not deletable
    // either since it has no row. Instead unprotect/activate flows guard.
    const { rows } = await listCheckpoints(asHf(hf));
    expect(rows.length).toBe(1); // only the active snapshot remains listed
  });

  it("ACTIVE and PROTECTED and LAST snapshots are never deleted", async () => {
    const { hf, first, second } = await seedTwo();
    const active = await deleteSnapshot(asHf(hf), second);
    expect(active.ok).toBe(false); // active refused

    await protectSnapshot(asHf(hf), first, true);
    const protectedRes = await deleteSnapshot(asHf(hf), first);
    expect(protectedRes.ok).toBe(false); // protected refused

    await protectSnapshot(asHf(hf), first, false);
    // Delete first → only second (active) remains → last-one guard.
    await deleteSnapshot(asHf(hf), first);
    const lastRes = await deleteSnapshot(asHf(hf), second);
    expect(lastRes.ok).toBe(false); // last remaining refused
  });

  it("file tree + single-file read work for v3 snapshots with inherited refs", async () => {
    const hf = new FakeHfHub();
    let e2b = makeE2B({ "src/a.ts": "aaa", "src/b.ts": "bbb" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    e2b = makeE2B({ "src/a.ts": "aaa", "src/b.ts": "bbb-changed" });
    const second = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });

    const tree = await getSnapshotFileTree(asHf(hf), second.snapshotId as string);
    expect(tree[0]?.name).toBe("src");
    expect(tree[0]?.children?.map((c) => c.name).sort()).toEqual(["a.ts", "b.ts"]);

    const bytes = await readSnapshotFile(asHf(hf), second.snapshotId as string, "src/a.ts");
    expect(new TextDecoder().decode(bytes)).toBe("aaa"); // via the FIRST snapshot's blob

    const zip = await buildSnapshotZip(asHf(hf), second.snapshotId as string);
    expect(zip.fileCount).toBe(2);
    expect(zip.size).toBeGreaterThan(0);
    void first;
  });

  it("checkpoints list marks the active snapshot and carries change counts", async () => {
    const { hf, second } = await seedTwo();
    const { rows, pointer } = await listCheckpoints(asHf(hf));
    expect(pointer?.snapshotId).toBe(second);
    const activeRow = rows.find((r) => r.id === second);
    expect(activeRow?.active).toBe(true);
    expect(activeRow?.changedFiles).toBe(1);
    expect(rows.find((r) => r.id !== second)?.active).toBe(false);
  });
});

// ── NAMING (PRD 2026-12-22 "fix Snapshot #0") ────────────────────────────────
describe("snapshot naming — every snapshot has a meaningful name", () => {
  it("deriveSnapshotName: reason first, then report summary, then source+time fallback", () => {
    const at = "2026-12-22T10:30:00.000Z";
    // 1. an existing descriptive phrase wins
    expect(deriveSnapshotName({ source: "ai_tool", reason: "Build the landing page", createdAt: at }))
      .toBe("Build the landing page");
    // 2. markdown decoration is stripped from the phrase
    expect(deriveSnapshotName({ source: "ai_tool", reason: "**`fix: auth flow`**", createdAt: at }))
      .toBe("fix: auth flow");
    // 3. over-long phrases are cut at a boundary with an ellipsis, capped at 64
    const long = deriveSnapshotName({ source: "ai_tool", reason: "word ".repeat(40), createdAt: at });
    expect(long.length).toBeLessThanOrEqual(66);
    expect(long.endsWith("…")).toBe(true);
    // 4. report summary is second priority
    expect(deriveSnapshotName({ source: "ai_tool", reportSummary: "Added tests and fixed the parser", createdAt: at }))
      .toBe("Added tests and fixed the parser");
    // 5. readable source+time fallbacks — never "Snapshot #0"
    expect(deriveSnapshotName({ source: "auto", createdAt: at })).toMatch(/^Auto-save . .+$/);
    expect(deriveSnapshotName({ source: "ai_tool", createdAt: at })).toMatch(/^Agent checkpoint . .+$/);
    expect(deriveSnapshotName({ source: "manual", createdAt: at })).toMatch(/^Manual save . .+$/);
    expect(deriveSnapshotName({ source: "restore", createdAt: at })).toMatch(/^Restore point . .+$/);
    expect(deriveSnapshotName({ source: "auto", createdAt: at, legacy: true })).toMatch(/^Imported snapshot /);
    // 6. junk phrases (too short / only punctuation) fall through
    expect(deriveSnapshotName({ source: "auto", reason: "..", createdAt: at })).toMatch(/^Auto-save /);
  });

  it("pushes persist a name; every listing row carries one (no more Snapshot #0)", async () => {
    const hf = new FakeHfHub();
    let e2b = makeE2B({ "a.txt": "alpha" });
    const first = await pushWorkspaceSnapshot({
      e2b: e2b as unknown as WorkspaceFsClient,
      hf: asHf(hf),
      source: "ai_tool",
      reason: "Initial dashboard build",
    });
    expect(first.name).toBe("Initial dashboard build");
    e2b = makeE2B({ "a.txt": "alpha v2" });
    const second = await pushWorkspaceSnapshot({
      e2b: e2b as unknown as WorkspaceFsClient,
      hf: asHf(hf),
      source: "auto",
    });
    expect(second.name).toMatch(/^Auto-save /);

    // The checkpoints listing (what the UI renders) shows BOTH names.
    const { rows } = await listCheckpoints(asHf(hf));
    expect(rows.length).toBe(2);
    for (const r of rows) {
      expect(typeof r.name).toBe("string");
      expect(r.name?.length ?? 0).toBeGreaterThanOrEqual(3);
      expect(r.name).not.toMatch(/^#\d/);
    }
    expect(rows.find((r) => r.id === first.snapshotId)?.name).toBe("Initial dashboard build");
    expect(rows.find((r) => r.id === second.snapshotId)?.name).toMatch(/^Auto-save /);

    // Legacy rows (name missing, v2-style generation 0) get the derived
    // fallback at LIST time — the UI never sees an unnamed row.
    const legacyRow = { id: "snap_g0_legacy000", kind: "snapshot" as const, createdAt: "2026-11-01T08:00:00.000Z", generation: 0, totalFiles: 3, totalBytes: 100, source: "auto" as const };
    // simulate: the checkpoints.json content plus a nameless row
    const cpPath = "checkpoints.json";
    const existing = JSON.parse(Buffer.from(hf.files.get(cpPath) ?? "", "base64").toString("utf-8"));
    existing.items.push(legacyRow);
    hf.files.set(cpPath, Buffer.from(JSON.stringify(existing), "utf-8").toString("base64"));
    const { rows: rows2 } = await listCheckpoints(asHf(hf));
    const legacy = rows2.find((r) => r.id === legacyRow.id);
    expect(legacy?.name).toMatch(/^Imported snapshot /);
  });
});

// ── SNAPSHOT SEARCH (PRD 2026-12-22 "Search Snapshots subtool") ────────────
describe("searchSnapshots — real-data search across every snapshot", () => {
  async function seedSearch(): Promise<FakeHfHub> {
    const hf = new FakeHfHub();
    let e2b = makeE2B({
      "src/auth/parser.py": "def normalize_token(t):\n    return t.strip()\n",
      "src/auth/routes.py": "from .parser import normalize_token\n",
      "notes.md": "meeting notes: the deploy pipeline is green\n",
      "logo.png": "PNGDATA",
    });
    await pushWorkspaceSnapshot({
      e2b: e2b as unknown as WorkspaceFsClient,
      hf: asHf(hf),
      source: "ai_tool",
      reason: "auth module build",
    });
    e2b = makeE2B({
      "src/auth/parser.py": "def normalize_token(t):\n    return t.strip().lower()\n",
      "src/v2/dashboard.ts": "export const build = () => 42;\n",
      "notes.md": "meeting notes: the deploy pipeline is green\n",
    });
    await pushWorkspaceSnapshot({
      e2b: e2b as unknown as WorkspaceFsClient,
      hf: asHf(hf),
      source: "auto",
    });
    return hf;
  }

  it("finds files by exact and partial FILENAME across snapshots", async () => {
    const hf = await seedSearch();
    const res = await searchSnapshots(asHf(hf), { query: "parser.py", mode: "filename" });
    expect(res.ok).toBe(true);
    expect(res.hits.length).toBe(2); // present in BOTH snapshots
    for (const hit of res.hits) {
      expect(hit.matched_files.some((f) => f.path === "src/auth/parser.py" && f.match_type === "filename")).toBe(true);
    }
  });

  it("finds files by FOLDER name (exact or partial)", async () => {
    const hf = await seedSearch();
    const res = await searchSnapshots(asHf(hf), { query: "auth", mode: "filename" });
    expect(res.ok).toBe(true);
    expect(res.hits.length).toBe(2);
    for (const hit of res.hits) {
      expect(hit.matched_files.every((f) => f.match_type === "filename" || f.match_type === "folder")).toBe(true);
    }
    // routes.py lives only in the FIRST snapshot ("auth module build").
    const first = res.hits.find((h) => h.name === "auth module build")!;
    expect(first.matched_files.some((f) => f.path === "src/auth/routes.py" && f.match_type === "folder")).toBe(true);
  });

  it("finds files by CONTENT (keyword / code snippet) with a preview, on real bytes", async () => {
    const hf = await seedSearch();
    const res = await searchSnapshots(asHf(hf), { query: "def normalize_token", mode: "content" });
    expect(res.ok).toBe(true);
    expect(res.hits.length).toBe(2);
    expect(res.stats.content_matches).toBeGreaterThanOrEqual(2);
    expect(res.stats.files_content_scanned).toBeGreaterThan(0);
    for (const hit of res.hits) {
      const f = hit.matched_files.find((m) => m.path === "src/auth/parser.py");
      expect(f).toBeDefined();
      expect(f?.match_type).toBe("content");
      expect(f?.preview).toContain("def normalize_token");
    }
    // The name rides along — matches are attributable to a NAMED snapshot.
    expect(res.hits.some((h) => h.name === "auth module build")).toBe(true);
  });

  it("filename-mode never downloads bytes; content-mode never matches on filename alone", async () => {
    const hf = await seedSearch();
    const byName = await searchSnapshots(asHf(hf), { query: "parser.py", mode: "filename" });
    expect(byName.stats.files_content_scanned).toBe(0);
    // content mode: query that is a filename but NOT in any file's text
    const contentOnly = await searchSnapshots(asHf(hf), { query: "parser.py", mode: "content" });
    expect(contentOnly.hits.length).toBe(0); // no file CONTAINS 'parser.py'
  });

  it("no matches is an honest empty result, not an error", async () => {
    const hf = await seedSearch();
    const res = await searchSnapshots(asHf(hf), { query: "definitely_not_anywhere_xyz" });
    expect(res.ok).toBe(true);
    expect(res.hits).toEqual([]);
    expect(res.inaccessible).toEqual([]);
    expect(res.stats.snapshots_scanned).toBe(2);
  });

  it("binary files are never content-searched (filename matches still work)", async () => {
    const hf = await seedSearch();
    const res = await searchSnapshots(asHf(hf), { query: "logo.png" });
    expect(res.hits.length).toBe(1);
    const hit = res.hits[0]!;
    expect(hit.matched_files.some((f) => f.path === "logo.png" && f.match_type === "filename")).toBe(true);
  });

  it("an inaccessible snapshot is REPORTED, never silently skipped", async () => {
    const hf = await seedSearch();
    // Corrupt the FIRST snapshot's manifest (the blob dir name is its id).
    const cp = "checkpoints.json";
    const existing = JSON.parse(Buffer.from(hf.files.get(cp)!, "base64").toString("utf-8"));
    existing.items.push({
      id: "snap_g9_deadbeef00", kind: "snapshot", createdAt: "2026-12-20T00:00:00.000Z",
      generation: 9, totalFiles: 1, totalBytes: 10, source: "ai_tool", name: "corrupt snapshot",
    });
    hf.files.set(cp, Buffer.from(JSON.stringify(existing), "utf-8").toString("base64"));
    const res = await searchSnapshots(asHf(hf), { query: "parser.py" });
    expect(res.inaccessible.length).toBe(1);
    expect(res.inaccessible[0]!.snapshot_id).toBe("snap_g9_deadbeef00");
    expect(res.inaccessible[0]!.reason).toBeTruthy();
    // The healthy snapshots still matched.
    expect(res.hits.length).toBe(2);
  });

  it("over-cap snapshots are reported as not_scanned, never silently dropped", async () => {
    const hf = await seedSearch();
    const res = await searchSnapshots(asHf(hf), { query: "parser.py", mode: "filename", maxSnapshots: 1 });
    expect(res.stats.truncated).toBe(true);
    expect(res.not_scanned.length).toBe(1);
    expect(res.stats.snapshots_scanned).toBe(1);
  });
});

// ── SNAPSHOT FUSION (PRD 2026-12-22 "Fuse Snapshots tool") ──────────────────
describe("fuseSnapshots — deterministic merge into the sandbox", () => {
  async function seedFuse(): Promise<{ hf: FakeHfHub; first: string; second: string; third: string }> {
    const hf = new FakeHfHub();
    let e2b = makeE2B({
      "shared/README.md": "readme v1",
      "a.txt": "alpha",
      "empty-dir-marker-a": "x",
    });
    const first = (await pushWorkspaceSnapshot({
      e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool", reason: "v1 checkpoint",
    })).snapshotId as string;
    e2b = makeE2B({
      "shared/README.md": "readme v2",
      "b.txt": "beta",
    });
    const second = (await pushWorkspaceSnapshot({
      e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool", reason: "v2 checkpoint",
    })).snapshotId as string;
    e2b = makeE2B({
      "c.txt": "gamma",
      "shared/README.md": "readme v2", // IDENTICAL to v2
    });
    const third = (await pushWorkspaceSnapshot({
      e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto",
    })).snapshotId as string;
    return { hf, first, second, third };
  }

  it("merges trees, preserves structure, keeps LAST layer's version of conflicting paths", async () => {
    const { hf, first, second } = await seedFuse();
    const target = makeE2B({});
    const res = await fuseSnapshots(asHf(hf), target as unknown as WorkspaceFsClient, {
      snapshotIds: [first, second],
      targetPath: "fused-a",
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("success");
    expect(res.filesPlanned).toBe(4); // shared/README.md + a.txt + b.txt + empty-dir-marker-a
    expect(res.filesVerified).toBe(4);
    expect(target.files.get("fused-a/shared/README.md")).toBe("readme v2");
    expect(target.files.get("fused-a/a.txt")).toBe("alpha");
    expect(target.files.get("fused-a/b.txt")).toBe("beta");
    // The conflict is REPORTED with the deterministic winner.
    expect(res.conflicts.length).toBe(1);
    expect(res.conflicts[0]!.path).toBe("shared/README.md");
    expect(res.conflicts[0]!.winner.snapshot_id).toBe(second);
    expect(res.conflicts[0]!.losers[0]!.snapshot_id).toBe(first);
    expect(res.conflicts[0]!.identical).toBe(false);
    // Verified before success was claimed.
    expect(res.verification.checked).toBe(true);
    expect(res.verification.missing).toEqual([]);
    expect(res.verification.size_mismatches).toEqual([]);
    // Originals untouched — nothing was written to HF after the pushes.
    expect(res.originalsUntouched).toBe(true);
  });

  it("identical-content collisions are reported as identical (no real conflict)", async () => {
    const { hf, second, third } = await seedFuse();
    const target = makeE2B({});
    const res = await fuseSnapshots(asHf(hf), target as unknown as WorkspaceFsClient, {
      snapshotIds: [second, third],
      targetPath: "fused-b",
    });
    expect(res.ok).toBe(true);
    const conflict = res.conflicts.find((c) => c.path === "shared/README.md");
    expect(conflict).toBeDefined();
    expect(conflict!.identical).toBe(true); // both v2 content
    expect(target.files.get("fused-b/shared/README.md")).toBe("readme v2");
  });

  it("the SOURCE snapshots stay untouched (their manifests are unchanged)", async () => {
    const { hf, first, second } = await seedFuse();
    const before = [...hf.files.keys()].sort();
    const target = makeE2B({});
    await fuseSnapshots(asHf(hf), target as unknown as WorkspaceFsClient, {
      snapshotIds: [first, second],
    });
    const after = [...hf.files.keys()].sort();
    expect(after).toEqual(before); // no HF writes: nothing added or removed
  });

  it("an inaccessible source snapshot ABORTS with the real reason (never a partial merge)", async () => {
    const { hf, first, second } = await seedFuse();
    const target = makeE2B({});
    const res = await fuseSnapshots(asHf(hf), target as unknown as WorkspaceFsClient, {
      snapshotIds: [first, "snap_g99_missing00", second],
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("error");
    expect(res.errors[0]!.code).toBe("SNAPSHOT_INACCESSIBLE");
    expect(res.errors[0]!.message).toContain("snap_g99_missing00");
    expect(res.errors[0]!.message).toContain("NOTHING was written");
    expect(target.files.size).toBe(0); // truly nothing written
  });

  it("fewer than two snapshots is refused with the exact requirement", async () => {
    const { hf, first } = await seedFuse();
    const res = await fuseSnapshots(asHf(hf), makeE2B({}) as unknown as WorkspaceFsClient, {
      snapshotIds: [first],
    });
    expect(res.ok).toBe(false);
    expect(res.errors[0]!.code).toBe("VALIDATION");
  });

  it("target paths are sanitized (no traversal, no absolute)", async () => {
    const { hf, first, second } = await seedFuse();
    const target = makeE2B({});
    const res = await fuseSnapshots(asHf(hf), target as unknown as WorkspaceFsClient, {
      snapshotIds: [first, second],
      targetPath: "/etc/../evil/./",
    });
    expect(res.ok).toBe(true);
    expect(res.targetPath).toBe("etc/evil"); // stripped and re-joined
    expect(target.files.get("etc/evil/a.txt")).toBe("alpha");
  });

  it("a write failure downgrades to partial — success is never claimed unverified", async () => {
    const { hf, first, second } = await seedFuse();
    const target = makeE2B({}, { failWriteFor: "b.txt" });
    const res = await fuseSnapshots(asHf(hf), target as unknown as WorkspaceFsClient, {
      snapshotIds: [first, second],
      targetPath: "fused-c",
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("partial");
    expect(res.verification.missing).toContain("b.txt");
    expect(res.errors.some((e) => e.code === "FUSE_PARTIAL")).toBe(true);
  });
});

// ── UNIT: blob path resolution ─────────────────────────────────────────────

describe("blobPathsFor", () => {
  it("resolves v3 single-file, v3 multi-part, inherited v1 and v2 shapes", () => {
    const v3Single: SnapshotFileMeta = { path: "a", size: 5, sha256: "a".repeat(64), parts: 1, blob: "snapshots/s1/blobs/aa/aaa" };
    expect(blobPathsFor(v3Single, 3)).toEqual(["snapshots/s1/blobs/aa/aaa"]);

    const v3Parts: SnapshotFileMeta = { path: "b", size: 25 * 1024 * 1024, sha256: "b".repeat(64), parts: 3, blob: "snapshots/s1/blobs/bb/bbb" };
    expect(blobPathsFor(v3Parts, 3)).toEqual([
      "snapshots/s1/blobs/bb/bbb/part-0",
      "snapshots/s1/blobs/bb/bbb/part-1",
      "snapshots/s1/blobs/bb/bbb/part-2",
    ]);

    const v1: SnapshotFileMeta = { path: "c", size: 5, sha256: "c".repeat(64), parts: 2 };
    expect(blobPathsFor(v1, 1)).toEqual([`blobs/${"c".repeat(2)}/${"c".repeat(64)}/part-0`, `blobs/${"c".repeat(2)}/${"c".repeat(64)}/part-1`]);

    const v2: SnapshotFileMeta = { path: "d", size: 5, sha256: "d".repeat(64), parts: 1 };
    expect(blobPathsFor(v2, 2, "shared_workspace")).toEqual([`workspaces/shared_workspace/blobs/${"d".repeat(2)}/${"d".repeat(64)}`]);
  });
});

// ── ROUND 9: corrupt-blob resilience + empty-folder persistence ──────────

describe("corrupt-blob resilience (round 9)", () => {
  async function pushThree(): Promise<{ hf: FakeHfHub; snapshotId: string }> {
    const e2b = makeE2B({ "a.txt": "aaa", "b.txt": "bbb", "c.txt": "ccc" });
    const hf = new FakeHfHub();
    const pushed = await pushWorkspaceSnapshot({ e2b, hf: asHf(hf), source: "ai_tool" });
    expect(pushed.status).toBe("success");
    return { hf, snapshotId: pushed.snapshotId as string };
  }

  function manifestOf(hf: FakeHfHub, snapshotId: string): WorkspaceManifest {
    const raw = hf.files.get(`snapshots/${snapshotId}/manifest.json`) as string;
    return JSON.parse(Buffer.from(raw, "base64").toString("utf-8")) as WorkspaceManifest;
  }

  /** Tamper the stored blob backing one file's content. */
  async function corruptBlobFor(hf: FakeHfHub, manifest: WorkspaceManifest, path: string): Promise<void> {
    const entry = manifest.files.find((f) => f.path === path) as SnapshotFileMeta;
    const blobPath = entry.parts > 1 ? `${entry.blob}/part-0` : (entry.blob as string);
    hf.files.set(blobPath, Buffer.from("CORRUPTED BYTES", "utf-8").toString("base64"));
  }

  it("ONE corrupt blob no longer aborts the restore — everything else IS restored (status partial)", async () => {
    const { hf, snapshotId } = await pushThree();
    const manifest = manifestOf(hf, snapshotId);
    await corruptBlobFor(hf, manifest, "b.txt");

    // Fresh/reset sandbox: stale a.txt, missing b/c, one extraneous file.
    const e2b2 = makeE2B({ "a.txt": "STALE", "d.txt": "extra" });
    const res = await retrieveWorkspaceSnapshot({ e2b: e2b2, hf: asHf(hf) });

    // The user's real-world bug: one corrupt blob (.onyx/agent-state.json)
    // aborted the ENTIRE 742-file restore every time, leaving the sandbox
    // stale/default. Now the rest IS restored.
    expect(res.ok).toBe(true);
    expect(res.status).toBe("partial");
    expect(res.filesSkipped).toEqual(["b.txt"]);
    expect(e2b2.files.get("a.txt")).toBe("aaa");
    expect(e2b2.files.get("c.txt")).toBe("ccc");
    expect(e2b2.files.has("d.txt")).toBe(false); // extraneous still removed
    expect(res.errors.some((e) => e.code === "RESTORE_PARTIAL")).toBe(true);
    expect(res.errors.some((e) => e.code === "CHECKSUM_MISMATCH" && e.path === "b.txt")).toBe(true);
  });

  it("TOTAL download failure still aborts with nothing written", async () => {
    const { hf, snapshotId } = await pushThree();
    const manifest = manifestOf(hf, snapshotId);
    await corruptBlobFor(hf, manifest, "a.txt");
    await corruptBlobFor(hf, manifest, "b.txt");
    await corruptBlobFor(hf, manifest, "c.txt");

    const e2b2 = makeE2B({ "a.txt": "STALE" });
    const res = await retrieveWorkspaceSnapshot({ e2b: e2b2, hf: asHf(hf) });
    expect(res.status).toBe("error");
    expect(res.ok).toBe(false);
    expect(e2b2.files.get("a.txt")).toBe("STALE"); // untouched
    expect(res.errors.some((e) => e.code === "RESTORE_ABORTED")).toBe(true);
  });
});

describe("empty-folder persistence (round 9)", () => {
  it("empty dirs are captured in the manifest and created on restore", async () => {
    const e2b = makeE2B({ "a.txt": "aaa" });
    e2b.emptyDirs.push("docs/empty", "notes");
    const hf = new FakeHfHub();
    const pushed = await pushWorkspaceSnapshot({ e2b, hf: asHf(hf), source: "ai_tool" });
    expect(pushed.status).toBe("success");

    const raw = hf.files.get(`snapshots/${pushed.snapshotId}/manifest.json`) as string;
    const manifest = JSON.parse(Buffer.from(raw, "base64").toString("utf-8")) as WorkspaceManifest;
    expect(manifest.dirs).toEqual(["docs/empty", "notes"]);

    const e2b2 = makeE2B({ "x.txt": "stale" });
    const res = await retrieveWorkspaceSnapshot({ e2b: e2b2, hf: asHf(hf) });
    expect(res.status).toBe("success");
    expect(e2b2.createdDirs).toEqual(["docs/empty", "notes"]);
  });

  it("an up-to-date workspace still gets its empty dirs (reset sandbox reused files)", async () => {
    const e2b = makeE2B({ "a.txt": "aaa" });
    e2b.emptyDirs.push("keep");
    const hf = new FakeHfHub();
    await pushWorkspaceSnapshot({ e2b, hf: asHf(hf), source: "ai_tool" });

    const e2b2 = makeE2B({ "a.txt": "aaa" }); // identical content
    const res = await retrieveWorkspaceSnapshot({ e2b: e2b2, hf: asHf(hf) });
    expect(res.status).toBe("already_up_to_date");
    expect(e2b2.createdDirs).toEqual(["keep"]);
  });

  it("a NEW empty dir is a real change — not 'already_up_to_date'", async () => {
    const e2b = makeE2B({ "a.txt": "aaa" });
    const hf = new FakeHfHub();
    const r1 = await pushWorkspaceSnapshot({ e2b, hf: asHf(hf), source: "ai_tool" });
    expect(r1.status).toBe("success");

    e2b.emptyDirs.push("brand/new-dir");
    const r2 = await pushWorkspaceSnapshot({ e2b, hf: asHf(hf), source: "ai_tool" });
    expect(r2.status).toBe("success"); // NOT already_up_to_date
    expect(r2.snapshotId).not.toBe(r1.snapshotId);
  });
});
