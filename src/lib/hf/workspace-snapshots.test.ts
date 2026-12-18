// @vitest-environment node
/**
 * Engine tests for the Hugging Face workspace snapshot engine (Workspace
 * Persistence PRD §12): push verification + idempotency, incremental
 * retrieval + integrity gating, snapshot management + GC safety.
 */

import { describe, expect, it } from "vitest";
import {
  pushWorkspaceSnapshot,
  retrieveWorkspaceSnapshot,
  listCheckpoints,
  deleteSnapshot,
  protectSnapshot,
  getSnapshotFileTree,
  readSnapshotFile,
  sha256Hex,
  type WorkspaceFsClient,
  type HfPushResult,
  type SnapshotPointer,
  type WorkspaceManifest,
} from "./workspace-snapshots";
import type { HfHubClient } from "./hub-client";

// ── Fakes ──────────────────────────────────────────────────────────────────

/** In-memory HfHubClient double. Stores everything base64-encoded. */
class FakeHfHub {
  files = new Map<string, string>();
  commits: Array<{ files: Array<{ path: string; content: string; encoding: string }>; summary: string }> = [];
  existsCalls: string[] = [];
  /** Paths that exist() reports as MISSING (verify-failure simulation). */
  failVerifyPaths = new Set<string>();

  constructor(initial: Array<[string, string]> = []) {
    for (const [k, v] of initial) this.files.set(k, v);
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
  async commit(
    files: Array<{ path: string; content: string; encoding: string }>,
    opts: { summary: string },
  ): Promise<{ oid: string }> {
    this.commits.push({ files: files.map((f) => ({ ...f })), summary: opts.summary });
    for (const f of files) {
      this.files.set(f.path, f.encoding === "utf-8" ? Buffer.from(f.content, "utf-8").toString("base64") : f.content);
    }
    return { oid: `c${this.commits.length}` };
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
}

function makeE2B(fs: Record<string, string>): FakeE2B & WorkspaceFsClient {
  const files = new Map(Object.entries(fs));
  const state: FakeE2B = { failRead: new Set(), files };
  return {
    ...state,
    async walkFiles() {
      return [...files.entries()].map(([path, content]) => ({ path, size: Buffer.byteLength(content, "utf-8") }));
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
    async runPython() {
      return { stdout: "", stderr: "", exit_code: 0 };
    },
    async batchWriteBytes(list: Array<{ path: string; base64: string }>) {
      for (const f of list) files.set(f.path, Buffer.from(f.base64, "base64").toString("utf-8"));
      return { written: list.length, errors: [] };
    },
    async deleteFile(path: string) {
      files.delete(path);
    },
  };
}

const blobPath = (sha: string, part: number) => `blobs/${sha.slice(0, 2)}/${sha}/part-${part}`;
const asHf = (fake: FakeHfHub) => fake as unknown as HfHubClient;

async function sha(content: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(content));
}

// ── PUSH ───────────────────────────────────────────────────────────────────

describe("pushWorkspaceSnapshot", () => {
  it("first push: uploads, verifies and ACTIVATES atomically in a single final commit", async () => {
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

    // The FINAL commit carries manifest + pointer + checkpoints together.
    const finalCommit = hf.commits[hf.commits.length - 1] as { files: Array<{ path: string }> };
    const finalPaths = finalCommit.files.map((f) => f.path);
    expect(finalPaths).toContain("pointer.json");
    expect(finalPaths.some((p) => p.startsWith("snapshots/") && p.endsWith("/manifest.json"))).toBe(true);
    expect(finalPaths).toContain("checkpoints.json");

    // Blob parts are content-addressed under blobs/<sha[0:2]>/<sha>/part-N.
    const appSha = await sha("console.log(1);");
    expect(hf.files.get(blobPath(appSha, 0))).toBeDefined();

    // Pointer + manifest read back correctly.
    const ptr = await hf.getJson<SnapshotPointer>("pointer.json");
    expect(ptr?.totalFiles).toBe(2);
    expect(ptr?.manifestSha256).toHaveLength(64);
    const manifest = await hf.getJson<WorkspaceManifest>(`snapshots/${res.snapshotId}/manifest.json`);
    expect(manifest?.files.map((f) => f.path).sort()).toEqual(["docs/readme.md", "src/app.js"]);
  });

  it("unchanged workspace → already_up_to_date with NO new commit (no duplicate snapshots)", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "AAA", "b.txt": "BBB" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(first.status).toBe("success");
    const commitsAfterFirst = hf.commits.length;

    const second = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(second.status).toBe("already_up_to_date");
    expect(second.ok).toBe(true);
    expect(hf.commits.length).toBe(commitsAfterFirst); // nothing new written
    expect(second.snapshotId).toBe(first.snapshotId); // same active snapshot
  });

  it("reuses blobs left over from an interrupted push — a timeout never restarts the upload", async () => {
    // Previous attempt committed file A's snapshot, and uploaded C's blob but
    // crashed before the activation commit.
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "AAA" });
    const first = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(first.status).toBe("success");

    // "New workspace state": A unchanged + C added, and C's blob already
    // exists in the repo (the interrupted attempt uploaded it).
    const cSha = await sha("CCC");
    const e2b2 = makeE2B({ "a.txt": "AAA", "c.txt": "CCC" });
    hf.files.set(blobPath(cSha, 0), Buffer.from("CCC", "utf-8").toString("base64"));

    const res = await pushWorkspaceSnapshot({ e2b: e2b2 as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    expect(res.status).toBe("success");
    expect(res.blobsReused).toBe(1); // C's blob reused
    expect(res.blobsUploaded).toBe(0); // nothing re-uploaded
    expect(res.generation).toBe(2);
  });

  it("verify failure → PARTIAL, pointer NOT activated (manifest is not proof of success)", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "x.txt": "XXX" });
    const xSha = await sha("XXX");
    hf.failVerifyPaths.add(blobPath(xSha, 0)); // exists() will deny it even after upload

    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "manual" });
    expect(res.status).toBe("partial");
    expect(res.ok).toBe(false);
    expect(res.snapshotActivated).toBe(false);
    expect(res.errors.some((e) => e.code === "VERIFY_FAILED")).toBe(true);
    // No pointer was ever written — the cloud has no active snapshot.
    expect(await hf.getJson("pointer.json")).toBeNull();
  });

  it("empty sandbox over a non-empty cloud → EMPTY_PUSH_BLOCKED (wipe guard)", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "AAA" });
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    const empty = makeE2B({});

    const res = await pushWorkspaceSnapshot({ e2b: empty as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(res.status).toBe("empty_blocked");
    expect(res.errors[0]?.code).toBe("EMPTY_PUSH_BLOCKED");
    // force=true is the explicit-confirmation escape hatch.
    const forced = await pushWorkspaceSnapshot({
      e2b: empty as unknown as WorkspaceFsClient,
      hf: asHf(hf),
      source: "auto",
      force: true,
    });
    expect(forced.status).toBe("success");
  });

  it("a previously-synced file that fails to read ABORTS the push (no torn snapshot)", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "AAA", "b.txt": "BBB" });
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    const commitsBefore = hf.commits.length;

    // Same workspace, but b.txt now fails to read (permissions/churn).
    const e2b2 = makeE2B({ "a.txt": "AAA", "b.txt": "BBB" });
    e2b2.failRead.add("b.txt");
    const res = await pushWorkspaceSnapshot({ e2b: e2b2 as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });

    expect(res.status).toBe("partial");
    expect(hf.commits.length).toBe(commitsBefore); // nothing committed
    const ptr = await hf.getJson<SnapshotPointer>("pointer.json");
    expect(ptr?.generation).toBe(1); // previous snapshot still active
  });
});

// ── RETRIEVE ────────────────────────────────────────────────────────────────

describe("retrieveWorkspaceSnapshot", () => {
  async function seeded(): Promise<{ hf: FakeHfHub; files: Record<string, string> }> {
    const hf = new FakeHfHub();
    const files = { "src/app.js": "console.log(1);", "docs/readme.md": "# hello", "bin/run.sh": "echo hi" };
    const e2b = makeE2B(files);
    const res = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    expect(res.status).toBe("success");
    return { hf, files };
  }

  it("full restore into an EMPTY sandbox: downloads, verifies, writes, post-verifies", async () => {
    const { hf, files } = await seeded();
    const fresh = makeE2B({});
    const res = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });

    expect(res.status).toBe("success");
    expect(res.filesTotal).toBe(3);
    expect(res.filesDownloaded).toBe(3);
    expect(res.filesReused).toBe(0);
    expect(res.filesVerified).toBe(3);
    expect(res.metrics.downloadMs).toBeGreaterThanOrEqual(0);
    for (const [path, content] of Object.entries(files)) {
      expect(fresh.files.get(path)).toBe(content);
    }
  });

  it("already-current workspace → already_up_to_date (no downloads)", async () => {
    const { hf } = await seeded();
    const local = makeE2B({ "src/app.js": "console.log(1);", "docs/readme.md": "# hello", "bin/run.sh": "echo hi" });
    const res = await retrieveWorkspaceSnapshot({ e2b: local as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("already_up_to_date");
    expect(res.filesDownloaded).toBe(0);
  });

  it("incremental: only the CHANGED file is downloaded, the rest reused", async () => {
    const { hf } = await seeded();
    const local = makeE2B({
      "src/app.js": "console.log(1);",
      "docs/readme.md": "# STALE CONTENT",
      "bin/run.sh": "echo hi",
    });
    const res = await retrieveWorkspaceSnapshot({ e2b: local as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("success");
    expect(res.filesDownloaded).toBe(1); // only the mismatched file
    expect(res.filesReused).toBe(2);
    expect(local.files.get("docs/readme.md")).toBe("# hello"); // repaired
  });

  it("extraneous local files are REMOVED (replace, not merge)", async () => {
    const { hf } = await seeded();
    const local = makeE2B({ "src/app.js": "console.log(1);", "docs/readme.md": "# hello", "bin/run.sh": "echo hi", "extra/junk-notes.txt": "junk" });
    const res = await retrieveWorkspaceSnapshot({ e2b: local as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("success");
    expect(res.filesDeleted).toBe(1);
    expect(local.files.has("extra/junk-notes.txt")).toBe(false);
  });

  it("corrupted blob → CHECKSUM_MISMATCH and NOTHING is written (integrity gate)", async () => {
    const { hf } = await seeded();
    // Corrupt one blob in storage.
    const readmeSha = await sha("# hello");
    hf.files.set(blobPath(readmeSha, 0), Buffer.from("CORRUPTED BYTES", "utf-8").toString("base64"));

    const fresh = makeE2B({});
    const res = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("error");
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === "CHECKSUM_MISMATCH" || e.code === "RESTORE_ABORTED")).toBe(true);
    expect(fresh.files.size).toBe(0); // staging gate: nothing written
  });
});

// ── SNAPSHOT MANAGEMENT ─────────────────────────────────────────────────────

describe("snapshot management", () => {
  async function threeSnapshots(): Promise<{ hf: FakeHfHub; ids: string[] }> {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "A" });
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "auto" });
    e2b.files.set("a.txt", "A2");
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "ai_tool" });
    e2b.files.set("a.txt", "A3");
    await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "manual" });
    const ptr = await hf.getJson<SnapshotPointer>("pointer.json");
    const { rows } = await listCheckpoints(asHf(hf));
    return { hf, ids: rows.filter((r) => r.kind === "snapshot").map((r) => r.id) };
  }

  it("lists snapshots newest-first with the ACTIVE flag on the pointer's snapshot", async () => {
    const { hf } = await threeSnapshots();
    const { rows, pointer } = await listCheckpoints(asHf(hf));
    const snaps = rows.filter((r) => r.kind === "snapshot");
    expect(snaps).toHaveLength(3);
    expect(snaps.filter((r) => r.active)).toHaveLength(1);
    expect(snaps[0]?.id).toBe(pointer?.snapshotId);
    expect(snaps[0]?.generation).toBe(3);
  });

  it("protects / unprotects a snapshot", async () => {
    const { hf, ids } = await threeSnapshots();
    const middle = ids[2] as string; // oldest of three
    await protectSnapshot(asHf(hf), middle, true);
    let { rows } = await listCheckpoints(asHf(hf));
    expect(rows.find((r) => r.id === middle)?.protected).toBe(true);
    await protectSnapshot(asHf(hf), middle, false);
    ({ rows } = await listCheckpoints(asHf(hf)));
    expect(rows.find((r) => r.id === middle)?.protected).toBe(false);
  });

  it("refuses to delete the ACTIVE, the PROTECTED, and the LAST snapshot", async () => {
    const { hf, ids } = await threeSnapshots();
    const [activeId, , oldest] = [ids[0], ids[1], ids[2]] as string[];

    const activeRes = await deleteSnapshot(asHf(hf), activeId);
    expect(activeRes.ok).toBe(false);

    await protectSnapshot(asHf(hf), oldest, true);
    const protectedRes = await deleteSnapshot(asHf(hf), oldest);
    expect(protectedRes.ok).toBe(false);

    // Reduce to a single snapshot: delete the middle (unprotected) one
    // first, then the old one after unprotecting — the last one stays.
    await protectSnapshot(asHf(hf), oldest, false);
    const middleId = ids[1] as string;
    const midRes = await deleteSnapshot(asHf(hf), middleId);
    expect(midRes.ok).toBe(true);
    // Deleting the other non-active snapshot is legal — the ACTIVE one
    // remains the last valid recovery copy.
    const lastRes = await deleteSnapshot(asHf(hf), oldest);
    expect(lastRes.ok).toBe(true);
    const { rows } = await listCheckpoints(asHf(hf));
    expect(rows.filter((r) => r.kind === "snapshot")).toHaveLength(1);
    // And the sole survivor (the active snapshot) can never be deleted.
    const sole = rows.find((r) => r.kind === "snapshot");
    expect(sole?.active).toBe(true);
    const soleRes = await deleteSnapshot(asHf(hf), sole?.id ?? "");
    expect(soleRes.ok).toBe(false);
  });

  it("deleting a snapshot GCs ONLY blobs no remaining snapshot references", async () => {
    const { hf } = await threeSnapshots();
    // a.txt content differs per snapshot → three distinct blobs; the ACTIVE
    // (A3) snapshot's blob must survive any deletion.
    const a3 = await sha("A3");
    const a1 = await sha("A");
    const activeBlob = blobPath(a3, 0);

    // Delete the two older snapshots (gen 1, gen 2).
    const { rows } = await listCheckpoints(asHf(hf));
    const old = rows.filter((r) => r.kind === "snapshot" && !r.active);
    expect(old.length).toBe(2);
    for (const r of old) {
      const res = await deleteSnapshot(asHf(hf), r.id);
      expect(res.ok).toBe(true);
    }

    // Active blob still present; the gen-1-only blob was GC'd.
    expect(hf.files.has(activeBlob)).toBe(true);
    expect(hf.files.has(blobPath(a1, 0))).toBe(false);
    // The restore still works from the active snapshot.
    const fresh = makeE2B({});
    const res = await retrieveWorkspaceSnapshot({ e2b: fresh as unknown as WorkspaceFsClient, hf: asHf(hf) });
    expect(res.status).toBe("success");
    expect(fresh.files.get("a.txt")).toBe("A3");
  });

  it("builds a browsable file tree and reads + verifies individual snapshot files", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "src/app.js": "1", "src/lib/u.ts": "2", "docs/readme.md": "3" });
    const push = await pushWorkspaceSnapshot({ e2b: e2b as unknown as WorkspaceFsClient, hf: asHf(hf), source: "manual" });
    const id = push.snapshotId as string;

    const tree = await getSnapshotFileTree(asHf(hf), id);
    const src = tree.find((n) => n.name === "src");
    expect(src?.type).toBe("dir");
    expect(src?.children?.map((c) => c.name).sort()).toEqual(["app.js", "lib"]);
    const lib = src?.children?.find((c) => c.name === "lib");
    expect(lib?.children?.map((c) => c.name)).toEqual(["u.ts"]);
    expect(tree.find((n) => n.name === "docs")?.type).toBe("dir");

    const bytes = await readSnapshotFile(asHf(hf), id, "src/lib/u.ts");
    expect(Buffer.from(bytes).toString("utf-8")).toBe("2");
    await expect(readSnapshotFile(asHf(hf), id, "nope.txt")).rejects.toThrow();
  });
});
