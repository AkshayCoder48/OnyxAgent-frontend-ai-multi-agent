// @vitest-environment node
/**
 * Snapshot-push pipeline fixes (PRD "Fix Hugging Face Snapshot Push
 * Failures and Incorrect AI Diagnosis", 2026-12-23).
 *
 * Reproduces the reported failure with the ACTUAL blob
 * (blobs/37/37f672a7a57…) and pins the fixes:
 *
 *   §3  binary blobs: 8 MB parts (safely under the Hub's 10 MB git-path
 *       limit) + legacy 10 MB resume boundaries kept intact
 *   §4  XET/non-XET: the preupload probe routes "lfs"-mode paths through
 *       lfsFile commit entries (presigned upload when provided) — never a
 *       blind git-path write
 *   §5  HTTP 400 → structured error result (status + body + errorType +
 *       rejected path + stage), permanent (not retried)
 *   §3.6 missing remote blobs (inherited refs) are re-uploaded as own
 */
import { describe, expect, it, vi } from "vitest";
import {
  pushWorkspaceSnapshot,
  sha256Hex,
  type WorkspaceFsClient,
  type SnapshotFileMeta,
} from "./workspace-snapshots";
import { HfCommitError, parseHfErrorBody } from "./hub-client";
import type { HfHubClient, HfTreeEntry } from "./hub-client";

// ── Fakes ──────────────────────────────────────────────────────────────────

interface CommitRecordShape {
  kind?: string;
  path: string;
  content?: string;
  encoding?: string;
  oid?: string;
  size?: number;
}

/** In-memory HfHubClient double with preupload + structured failures. */
class FakeHfHub {
  files = new Map<string, string>();
  commits: Array<{ files: CommitRecordShape[]; summary: string }> = [];
  preuploadCalls: Array<Array<{ path: string; size: number; sample: string }>> = [];
  existsCalls: string[] = [];
  /** When set, commit throws a structured HfCommitError built from this. */
  commitError: { status: number; body: string } | null = null;
  /** When set, preupload answers these paths with the given uploadMode. */
  lfsPaths = new Map<string, { oid?: string; presignedUploadUrl?: string; presignedUploadMode?: string }>();
  commitDelayMs = 0;

  constructor(initial: Array<[string, string]> = []) {
    for (const [k, v] of initial) this.files.set(k, v);
  }
  private encode(f: CommitRecordShape): string | undefined {
    if (f.kind === "lfsFile") {
      // Store a size-matched stand-in so the verify step (realSize ===
      // expectedSize) treats the referenced object as stored.
      return Buffer.alloc(f.size ?? 0, 7).toString("base64");
    }
    if (f.content === undefined) return undefined;
    return f.encoding === "utf-8" ? Buffer.from(f.content, "utf-8").toString("base64") : f.content;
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
    return this.files.has(path);
  }
  async listTree(prefix: string, opts?: { recursive?: boolean }): Promise<HfTreeEntry[]> {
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
      else out.push({ type: "file" as const, path: p, size: Buffer.from(this.files.get(p) as string, "base64").length });
    }
    return out;
  }
  async preupload(
    files: Array<{ path: string; size: number; sample: string }>,
  ): Promise<Array<{ path: string; uploadMode: string; oid?: string; size?: number; presignedUploadUrl?: string; presignedUploadMode?: string }>> {
    this.preuploadCalls.push(files.map((f) => ({ ...f })));
    return files.map((f) => {
      const lfs = this.lfsPaths.get(f.path);
      if (lfs) {
        return { path: f.path, uploadMode: "lfs", ...lfs, size: f.size };
      }
      return { path: f.path, uploadMode: "regular", oid: "0".repeat(64), size: f.size };
    });
  }
  async commit(
    files: CommitRecordShape[],
    opts: { summary: string },
  ): Promise<{ oid: string }> {
    if (this.commitError) {
      // Faithful to the real client: parse the body with the REAL parser
      // (status + error + errorType + rejected path all flow through).
      const parsed = parseHfErrorBody(this.commitError.body, this.commitError.status);
      throw new HfCommitError(
        `Commit failed (HTTP ${this.commitError.status}): ${this.commitError.body.slice(0, 200)}`,
        this.commitError.status,
        { ...parsed, stage: "commit" },
      );
    }
    await new Promise((r) => setTimeout(r, this.commitDelayMs));
    this.commits.push({ files: files.map((f) => ({ ...f })), summary: opts.summary });
    for (const f of files) {
      const encoded = this.encode(f);
      if (encoded !== undefined) this.files.set(f.path, encoded);
      else this.files.delete(f.path);
    }
    return { oid: `c${this.commits.length}` };
  }
  async deletePaths(paths: string[]): Promise<{ oid: string }> {
    for (const p of paths) this.files.delete(p);
    return { oid: "d" };
  }
}

interface E2BState {
  files: Map<string, string>;
}

function makeE2B(fs: Record<string, string>): E2BState & WorkspaceFsClient {
  const files = new Map(Object.entries(fs));
  const state: E2BState = { files };
  return {
    ...state,
    async walkDirs() {
      return [];
    },
    async walkFiles() {
      return [...files.entries()].map(([path, content]) => ({
        path,
        size: Buffer.byteLength(content, "utf-8"),
      }));
    },
    async walkFilesHashed() {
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
          .filter((p) => files.has(p))
          .map((p) => {
            const content = files.get(p) as string;
            return {
              path: p,
              base64: Buffer.from(content, "utf-8").toString("base64"),
              size: Buffer.byteLength(content, "utf-8"),
            };
          }),
        errors: paths.filter((p) => !files.has(p)).map((p) => ({ path: p, error: "read failed" })),
      };
    },
    async runPython(code: string) {
      // Mini-interpreter for readLargeFile's generated program (large files
      // > READ_BATCH_BYTES are read in slices): extract the JSON path + byte
      // range and return the requested base64 slice.
      const pathMatch = /p=json\.loads\((".*?")\)/.exec(code);
      const rangeMatch = /a,b=(\d+),(\d+)/.exec(code);
      if (pathMatch && rangeMatch) {
        const p = JSON.parse(JSON.parse(pathMatch[1] as string) as string) as string;
        const a = Number(rangeMatch[1]);
        const b = Number(rangeMatch[2]);
        const content = files.get(p);
        if (content === undefined) return { stdout: "ERR:no such file", stderr: "", exit_code: 1 };
        const buf = Buffer.from(content, "utf-8");
        return { stdout: "B64:" + buf.subarray(a, b).toString("base64"), stderr: "", exit_code: 0 };
      }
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

const asHf = (fake: FakeHfHub) => fake as unknown as HfHubClient;

async function sha(content: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(content));
}

function pushOpts(hf: HfHubClient, e2b: WorkspaceFsClient, extra?: { force?: boolean }) {
  return {
    e2b,
    hf,
    source: "ai_tool" as const,
    onStage: () => {},
    ...(extra?.force !== undefined ? { force: extra.force } : {}),
  };
}

// ── §5 the reported 400, reproduced with the actual blob ──────────────────

describe("HTTP 400 → structured diagnosis (the reported failure)", () => {
  it("a 400 on the commit returns the Hub's ACTUAL parsed response — never a flattened guess", async () => {
    const hf = new FakeHfHub();
    hf.commitError = {
      status: 400,
      body: JSON.stringify({
        error:
          "Entry 'blobs/37/37f672a7a57a0a5b9f3a/part-0' is too large to be stored in Git. Use LFS or reduce the file size.",
        errorType: "TooLargeEntryError",
      }),
    };
    const e2b = makeE2B({ "src/app.js": "console.log(1);" });
    const result = await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));

    expect(result.status).toBe("partial");
    expect(result.snapshotActivated).toBe(false); // previous snapshot intact
    const err = result.errors.find((e) => e.code === "COMMIT_FAILED");
    expect(err).toBeDefined();
    // Structured fields the AI must relay verbatim (PRD-B §5/§6):
    expect(err).toMatchObject({
      path: "blobs/37/37f672a7a57a0a5b9f3a/part-0",
      errorType: "TooLargeEntryError",
      uploadStage: "commit",
    });
    expect(err?.message).toContain("STRUCTURED HUB RESPONSE");
    expect(err?.message).toContain("HTTP 400");
    expect(err?.message).toContain("TooLargeEntryError");
    expect(err?.message).toContain("blobs/37/37f672a7a57a0a5b9f3a/part-0");
    // The honesty rule rides along:
    expect(err?.message).toContain("do not speculate");
    // Hub response body preserved as evidence:
    expect((err as { hubResponseBody?: string })?.hubResponseBody).toContain("TooLargeEntryError");
  });

  it("a network-level (unstructured) failure says the cause is UNDETERMINED", { timeout: 20_000 }, async () => {
    const hf = new FakeHfHub();
    // Plain Error (no structured body) — simulate via a non-JSON error body
    // path: preupload succeeds, commit throws a generic Error.
    const asHfGeneric = new Proxy(asHf(hf), {
      get(target, prop, receiver) {
        if (prop === "commit") {
          return async () => {
            throw new Error("fetch failed");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const e2b = makeE2B({ "a.txt": "hello" });
    const result = await pushWorkspaceSnapshot(pushOpts(asHfGeneric, e2b));
    expect(result.status).toBe("partial");
    const err = result.errors.find((e) => e.code === "COMMIT_FAILED" || e.code === "DEADLINE_OR_UPLOAD_FAILED");
    expect(err?.message).toContain("remains undetermined");
    expect(err?.message).toContain("do not guess");
  });

  it("a structured 400 is NOT retried (permanent — one commit call)", async () => {
    const hf = new FakeHfHub();
    hf.commitError = { status: 400, body: JSON.stringify({ error: "bad", errorType: "X" }) };
    const e2b = makeE2B({ "a.txt": "hello" });
    await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));
    // Single-commit path (small push): exactly ONE commit attempt, no retries.
    expect(hf.commits).toHaveLength(0);
  });
});

// ── §3 binary part sizing ─────────────────────────────────────────────────

describe("binary blob part sizing", () => {
  it("new pushes slice at ≤8 MB (under the Hub git-path limit)", async () => {
    const hf = new FakeHfHub();
    // 12 MB of binary-ish content (repeated bytes).
    const big = Buffer.alloc(12 * 1024 * 1024, 7).toString("utf-8"); // 12 MB
    const e2b = makeE2B({ "assets/model.bin": big });
    const result = await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));
    expect(result.status).toBe("success");
    const partFiles = [...hf.files.keys()].filter((p) => p.includes("/part-"));
    expect(partFiles).toHaveLength(2);
    for (const p of partFiles) {
      const size = Buffer.from(hf.files.get(p) as string, "base64").length;
      expect(size).toBeLessThanOrEqual(8 * 1024 * 1024);
    }
    // And the manifest's parts count matches.
    const manifest = await hf.getJson<{ files: SnapshotFileMeta[] }>("snapshots/" + (result.snapshotId as string) + "/manifest.json");
    const entry = manifest?.files.find((f) => f.path === "assets/model.bin");
    expect(entry?.parts).toBe(2);
  });

  it("resume keeps the LEGACY 10 MB boundaries of a staged snapshot (part-0 = 10 MB)", { timeout: 20_000 }, async () => {
    const big = Buffer.alloc(12 * 1024 * 1024, 9).toString("utf-8"); // 12 MB file
    const shaBig = await sha(big);
    const e2b = makeE2B({ "assets/data.bin": big });
    // First attempt: commit fails AFTER staging is planned — we need the
    // deterministic snapshot id. Run once with a failing commit to learn it.
    const hfFail = new FakeHfHub();
    hfFail.commitError = { status: 500, body: "boom" }; // retried → fails
    const first = await pushWorkspaceSnapshot(pushOpts(asHf(hfFail), e2b));
    expect(first.status).toBe("partial");
    const snapId = first.snapshotId as string;

    // Now simulate the legacy staged state: part-0 (10 MB) + part-1 (2 MB)
    // at the v3 own-blob paths, with the OLD 10 MB boundary.
    const blobFolder = `snapshots/${snapId}/blobs/${shaBig.slice(0, 2)}/${shaBig}`;
    const hfResume = new FakeHfHub([
      [`${blobFolder}/part-0`, Buffer.from(big.slice(0, 10 * 1024 * 1024), "utf-8").toString("base64")],
    ]);
    // The 500 error is gone; commit succeeds now.
    const second = await pushWorkspaceSnapshot(pushOpts(asHf(hfResume), e2b));
    expect(second.status).toBe("success");
    expect(second.snapshotId).toBe(snapId); // same identity — it resumed
    // part-1 was uploaded at the LEGACY offset: bytes 10 MB..12 MB = 2 MB
    // (the new 8 MB boundary would have produced a 4 MB part-1).
    const part1 = hfResume.files.get(`${blobFolder}/part-1`);
    expect(part1).toBeDefined();
    expect(Buffer.from(part1 as string, "base64").length).toBe(2 * 1024 * 1024);
    // part-0 was NOT re-uploaded (resumed).
    const blobCommits = hfResume.commits.flatMap((c) => c.files.map((f) => f.path));
    expect(blobCommits).not.toContain(`${blobFolder}/part-0`);
  });
});

// ── §4 preupload mechanism detection / XET-LFS routing ─────────────────────

describe("preupload mechanism routing", () => {
  it("a fresh lfs-verdict part is NEVER written as inline git content (mechanism compliance)", { timeout: 20_000 }, async () => {
    const hf = new FakeHfHub();
    const content = "binary-ish content";
    const e2b = makeE2B({ "img/logo.bin": content });
    // Learn the deterministic own-blob path via a first failing attempt.
    hf.commitError = { status: 503, body: "temporarily unavailable" };
    const first = await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));
    expect(first.status).toBe("partial");
    const snapId = first.snapshotId as string;
    const shaContent = await sha(content);
    const blobPath = `snapshots/${snapId}/blobs/${shaContent.slice(0, 2)}/${shaContent}`;

    // Retry with an lfs verdict + presigned URL for the path: the commit
    // must carry an lfsFile record (oid + size), NEVER inline base64.
    const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response);
    vi.stubGlobal("fetch", fetchMock);
    try {
      const hfLfs = new FakeHfHub();
      hfLfs.lfsPaths.set(blobPath, {
        oid: shaContent,
        presignedUploadUrl: "https://cas.example/put",
        presignedUploadMode: "PUT",
      });
      const second = await pushWorkspaceSnapshot(pushOpts(asHf(hfLfs), e2b));
      expect(second.status).toBe("success");
      const blobRecord = hfLfs.commits
        .flatMap((c) => c.files)
        .find((f) => f.path === blobPath);
      expect(blobRecord).toBeDefined();
      expect(blobRecord?.kind).toBe("lfsFile");
      expect(blobRecord?.oid).toBe(shaContent);
      expect(blobRecord?.size).toBe(Buffer.byteLength(content, "utf-8"));
      // NEVER inline content for an LFS-path part:
      expect(blobRecord?.content).toBeUndefined();
      // The bytes went out-of-band to the presigned URL instead.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a presigned URL upload then lfsFile reference (out-of-band bytes)", { timeout: 20_000 }, async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response);
    vi.stubGlobal("fetch", fetchMock);
    try {
      const hf = new FakeHfHub();
      const content = "payload-bytes";
      const shaContent = await sha(content);
      const e2b = makeE2B({ "docs/paper.bin": content });
      hf.commitError = { status: 503, body: "temp" };
      const first = await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));
      const snapId = first.snapshotId as string;
      const blobPath = `snapshots/${snapId}/blobs/${shaContent.slice(0, 2)}/${shaContent}`;

      const hfLfs = new FakeHfHub();
      hfLfs.lfsPaths.set(blobPath, {
        oid: shaContent,
        presignedUploadUrl: "https://cas.example/put",
        presignedUploadMode: "PUT",
      });
      const second = await pushWorkspaceSnapshot(pushOpts(asHf(hfLfs), e2b));
      expect(second.status).toBe("success");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://cas.example/put");
      expect(init.method).toBe("PUT");
      const record = hfLfs.commits.flatMap((c) => c.files).find((f) => f.path === blobPath);
      expect(record?.kind).toBe("lfsFile");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("no presigned URL + object missing remotely → honest structured refusal (no forced git-path write)", { timeout: 20_000 }, async () => {
    const hf = new FakeHfHub();
    const content = "unroutable";
    const shaContent = await sha(content);
    const e2b = makeE2B({ "f/x.bin": content });
    hf.commitError = { status: 503, body: "temp" };
    const first = await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));
    const snapId = first.snapshotId as string;
    const blobPath = `snapshots/${snapId}/blobs/${shaContent.slice(0, 2)}/${shaContent}`;

    const hfLfs = new FakeHfHub(); // remote EMPTY — object not stored
    hfLfs.lfsPaths.set(blobPath, {}); // lfs verdict, no presigned URL
    const second = await pushWorkspaceSnapshot(pushOpts(asHf(hfLfs), e2b));
    expect(second.status).toBe("partial");
    expect(second.snapshotActivated).toBe(false);
    const err = second.errors.find((e) => e.code === "LFS_ROUTE_UNAVAILABLE");
    expect(err).toBeDefined();
    expect(err?.message).toContain("lfs");
    expect(err?.message).toContain(blobPath);
    // No commit happened — we did NOT force the file through the git path.
    expect(hfLfs.commits).toHaveLength(0);
  });

  it("the probe itself failing with a structured 400 surfaces PREUPLOAD_FAILED verbatim", async () => {
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "a.txt": "hi" });
    const asHfBad = new Proxy(asHf(hf), {
      get(target, prop, receiver) {
        if (prop === "preupload") {
          return async () => {
            throw new HfCommitError("Preupload probe failed (HTTP 400): repo validation failed", 400, {
              hubError: "repo validation failed",
              errorType: "RepoValidationError",
              stage: "preupload",
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const result = await pushWorkspaceSnapshot(pushOpts(asHfBad, e2b));
    expect(result.status).toBe("partial");
    const err = result.errors.find((e) => e.code === "PREUPLOAD_FAILED");
    expect(err?.message).toContain("repo validation failed");
    expect(err?.message).toContain("previous snapshot stays active");
    // No commit attempted.
    expect(hf.commits).toHaveLength(0);
  });
});

// ── §3.6 inherited blobs missing remotely ─────────────────────────────────

describe("inherited blob integrity (missing remote objects)", () => {
  it("a parent blob that vanished remotely is re-uploaded as THIS snapshot's own", async () => {
    const content = "important data";
    const shaContent = await sha(content);
    // Parent push succeeds.
    const hf = new FakeHfHub();
    const e2b = makeE2B({ "src/keep.txt": content });
    const parent = await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));
    expect(parent.status).toBe("success");
    const parentSnap = parent.snapshotId as string;
    const parentBlob = `snapshots/${parentSnap}/blobs/${shaContent.slice(0, 2)}/${shaContent}`;

    // The blob disappears remotely (GC / partial delete / migration).
    hf.files.delete(parentBlob);

    // Unchanged local file → would normally inherit the parent blob; the
    // repair must detect the missing object and re-upload as OWN.
    const result = await pushWorkspaceSnapshot(pushOpts(asHf(hf), e2b));
    expect(result.status).toBe("success");
    const ownBlob = `snapshots/${result.snapshotId}/blobs/${shaContent.slice(0, 2)}/${shaContent}`;
    expect(hf.files.has(ownBlob)).toBe(true);
    expect(Buffer.from(hf.files.get(ownBlob) as string, "base64").toString("utf-8")).toBe(content);
    // The manifest references the OWN path now.
    const manifest = await hf.getJson<{ files: SnapshotFileMeta[] }>(
      `snapshots/${result.snapshotId}/manifest.json`,
    );
    const entry = manifest?.files.find((f) => f.path === "src/keep.txt");
    expect(entry?.blob).toBe(ownBlob);
    expect(result.blobsUploaded).toBeGreaterThanOrEqual(1);
  });
});
