/**
 * INCREMENTAL-PUSH + NETWORK/PERF REGRESSION SUITE (the 5 MB/s + UI-lag
 * investigation, 2026-12-09).
 *
 * THE INCIDENT: after ~3 hours in one chat, ~5 MB/s of unexplained traffic
 * and every animation/modal/button turned to molasses. Root causes:
 *
 *   · push_workspace re-read EVERY file's bytes through the browser (batched
 *     base64 JSON) just to SHA-256 them and discover nothing changed — and
 *     the tool description told the model to push after every file-modifying
 *     task. Workspace grows over the session → each push pumps tens of MB
 *     through the main thread (base64ToBytes per file).
 *   · Folder downloads walked the sandbox PER FILE (one HTTP call each,
 *     errors swallowed into a bogus "Folder is empty"), then zipped
 *     SYNCHRONOUSLY on the main thread (zipSync — a multi-second freeze).
 *
 * The tests below lock the fixes:
 *   1. A push with unchanged files fetches ZERO file bytes (no
 *      readFilesBatch) — the hash comparison happens sandbox-side.
 *   2. Only genuinely changed files transit the browser.
 *   3. The fallback path (hashed walk unavailable) still works.
 *   4. Folder download goes through the ONE streamed binary request
 *      (server-side zip) — no zipSync, no per-file waterfall.
 *   5. The net-log diagnostics ring aggregates without growing.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  netLogStats,
  noteNet,
  type NetLogEntry,
} from "@/lib/e2b/net-log";
import { pushWorkspace } from "@/lib/onyxbase/workspace-sync";
import type { OnyxBaseKV } from "@/lib/onyxbase/kv-client";
import type { E2BClient } from "@/lib/e2b/client";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

// ── Unit: the incremental push (the 5 MB/s killer) ───────────────────────────

/** Map-backed KV — pushWorkspace only needs get/set/listKeys/
 *  effectiveRatePerMin (GC skipped via skipGc). */
function makeKV(): OnyxBaseKV {
  const store = new Map<string, string>();
  return {
    async get(k: string) {
      return store.get(k) ?? null;
    },
    async set(k: string, v: string) {
      store.set(k, v);
    },
    async listKeys(prefix: string) {
      return [...store.keys()].filter((k) => k.startsWith(prefix));
    },
    effectiveRatePerMin: () => 600,
  } as unknown as OnyxBaseKV;
}

interface FakeFile {
  path: string;
  sha256: string;
  content: string;
}

/** Stub E2B client: a hashed walk + a COUNTING batch read. */
function makeE2B(files: FakeFile[]) {
  const calls = { readFilesBatchPaths: [] as string[][], walks: 0 };
  const size = (p: string) => Buffer.byteLength(files.find((f) => f.path === p)?.content ?? "");
  const e2b = {
    async walkFilesHashed() {
      calls.walks++;
      return files.map((f) => ({ path: f.path, size: size(f.path), sha256: f.sha256 }));
    },
    async walkFiles() {
      return files.map((f) => ({ path: f.path, size: size(f.path) }));
    },
    async readFilesBatch(paths: string[]) {
      calls.readFilesBatchPaths.push(paths);
      return {
        files: paths.map((p) => ({
          path: p,
          base64: Buffer.from(files.find((f) => f.path === p)?.content ?? "").toString("base64"),
          size: size(p),
        })),
        errors: [],
      };
    },
  } as unknown as E2BClient;
  return { e2b, calls };
}

const runPush = async (e2b: E2BClient, kv: OnyxBaseKV) =>
  pushWorkspace({ e2b, kv, skipGc: true } as Parameters<typeof pushWorkspace>[0]);

describe("pushWorkspace — sandbox-side hashing (the 5 MB/s regression)", () => {
  // The "sandbox-side" hashes must be the REAL sha256 of the content — the
  // manifest stores the in-browser digest of the bytes, and the incremental
  // compare must see them as equal.
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const A1 = hash("alpha");
  const B1 = hash("beta");
  const B2 = hash("beta v2");

  it("an unchanged workspace re-pushes ZERO file bytes — readFilesBatch is never called", async () => {
    const kv = makeKV();
    const first = makeE2B([
      { path: "src/a.txt", sha256: A1, content: "alpha" },
      { path: "src/b.txt", sha256: B1, content: "beta" },
    ]);
    const r1 = await runPush(first.e2b, kv);
    expect(r1.ok).toBe(true);
    expect(r1.updatedFiles).toBe(2);
    expect(first.calls.readFilesBatchPaths).toHaveLength(1); // the initial push fetches
    const fetchedOnFirst = first.calls.readFilesBatchPaths.flat();

    // THE REGRESSION: a re-push with identical sandbox hashes must NOT read
    // any file bytes — the old implementation re-downloaded the whole
    // workspace every time (multi-MB base64 batches per push).
    const second = makeE2B([
      { path: "src/a.txt", sha256: A1, content: "alpha" },
      { path: "src/b.txt", sha256: B1, content: "beta" },
    ]);
    const r2 = await runPush(second.e2b, kv);
    expect(r2.ok).toBe(true);
    expect(r2.unchangedFiles).toBe(2);
    expect(r2.uploadedBytes).toBe(0);
    expect(second.calls.readFilesBatchPaths).toHaveLength(0);
    expect(fetchedOnFirst.length).toBeGreaterThan(0); // sanity: push 1 did fetch
  });

  it("only the CHANGED file crosses the wire", async () => {
    const kv = makeKV();
    await runPush(
      makeE2B([
        { path: "src/a.txt", sha256: A1, content: "alpha" },
        { path: "src/b.txt", sha256: B1, content: "beta" },
      ]).e2b,
      kv,
    );
    const third = makeE2B([
      { path: "src/a.txt", sha256: A1, content: "alpha" },
      { path: "src/b.txt", sha256: B2, content: "beta v2" },
    ]);
    const r3 = await runPush(third.e2b, kv);
    expect(r3.ok).toBe(true);
    expect(r3.unchangedFiles).toBe(1);
    expect(r3.updatedFiles).toBe(1);
    expect(third.calls.readFilesBatchPaths.flat()).toEqual(["src/b.txt"]);
  });

  it("the hashed walk is preferred; the unhashed walk is the fallback", async () => {
    const ROUTE = read("src/app/api/e2b/sandbox/route.ts");
    expect(ROUTE).toContain('case "walk_files_hashed"');
    expect(ROUTE).toContain("sha256sum");
    const SYNC = read("src/lib/onyxbase/workspace-sync.ts");
    expect(SYNC).toMatch(/try \{\s*\n\s*listing = await e2b\.walkFilesHashed\(\);\s*\n\s*\} catch \{\s*\n\s*listing = await e2b\.walkFiles\(\);/);
  });
});

// ── Unit: the net-log diagnostics ring ───────────────────────────────────────

describe("net-log — bounded, aggregating, zero-dependency", () => {
  it("aggregates per endpoint with 1-minute windows", () => {
    // The module is imported once per process — the window already holds
    // entries from other tests (or none). Record deterministic markers.
    const marker = `probe_${Math.random().toString(36).slice(2)}`;
    noteNet(marker, 100, 200, 1500);
    noteNet(marker, 300, 500, 0);
    const stats = netLogStats() as ReturnType<typeof netLogStats> & { endpoints: Array<{ kind: string; count: number; bytes: number; errors: number; last1min: number }> };
    const mine = stats.endpoints.find((e) => e.kind === marker);
    expect(mine).toBeDefined();
    expect(mine!.count).toBe(2);
    expect(mine!.bytes).toBe(1500);
    expect(mine!.errors).toBe(1);
    expect(mine!.last1min).toBe(2);
    expect(stats.requestsLast1min).toBeGreaterThanOrEqual(2);
  });

  it("the ring is bounded — it never grows with session length", async () => {
    const burst = `burst_${Math.random().toString(36).slice(2)}`;
    for (let i = 0; i < 450; i++) noteNet(burst, 1, 200, 1);
    const stats = netLogStats() as { recent: NetLogEntry[] };
    expect(stats.recent.length).toBeLessThanOrEqual(40);
    // 450 > RING_MAX (400): the ring kept only the newest.
    const mine = (netLogStats() as { endpoints: Array<{ kind: string; count: number }> })
      .endpoints.find((e) => e.kind === burst);
    expect(mine!.count).toBe(400);
  });
});

// ── Wiring: the streamed download + de-escalated push cadence ────────────────

describe("wiring — downloads + tool cadence", () => {
  it("the route serves ONE streamed binary download (zip, tar.gz fallback) with safe paths", () => {
    const ROUTE = read("src/app/api/e2b/sandbox/route.ts");
    expect(ROUTE).toContain(`url.searchParams.get("download") === "1"`);
    expect(ROUTE).toContain("zip -r -q /tmp/onyx_dl.zip .");
    expect(ROUTE).toContain("tar -czf /tmp/onyx_dl.tar.gz");
    // Hardened 2026-12-13 ("exit status 2" report): unreadable members are
    // SKIPPED, not fatal — tar gets --ignore-failed-read and exit ≤ 1 is
    // tolerated (GNU tar exits 1 for "file changed as we read it").
    expect(ROUTE).toContain("--ignore-failed-read");
    expect(ROUTE).toMatch(/\[ "\$rc" -le 1 \]/);
    // A vanished folder must NOT fall through into archiving the cwd —
    // `cd … || exit 42` guards it and the route maps 42 to a clean 404.
    expect(ROUTE).toContain("|| exit 42;");
    expect(ROUTE).toMatch(/exitCode === 42/);
    // The marker is the LAST non-empty stdout line (zip prints "Nothing to
    // do!"-style noise on stdout for empty folders before the tar fallback).
    expect(ROUTE).toMatch(/split\("\\n"\)[\s\S]{0,80}filter\(Boolean\)[\s\S]{0,40}pop\(\)/);
    // Path traversal is neutralized before the sandbox join.
    expect(ROUTE).toContain('dlPathRaw.replace(/\\.\\./g, "")');
    expect(ROUTE).toContain("Content-Disposition");
    // The size ceiling exists (413).
    expect(ROUTE).toMatch(/DOWNLOAD_MAX_BYTES[\s\S]{0,120}250 \* 1024 \* 1024/);
  });

  it("the file sidebar downloads via the ONE binary request — no main-thread zip, no per-file waterfall", () => {
    const SIDEBAR = read("src/components/chat/file-sidebar.tsx");
    expect(SIDEBAR).toContain("await client.downloadBlob(fullPath, true)");
    expect(SIDEBAR).toContain("await client.downloadBlob(fullPath, false)");
    // Scope to the download handlers' region: preview / rename / move
    // legitimately read single files, but the DOWNLOADS must not run a
    // main-thread zip or a per-file read waterfall.
    const folderStart = SIDEBAR.indexOf("const handleDownloadFolder");
    const folderEnd = SIDEBAR.indexOf("── PREVIEW", folderStart);
    const folderHandler = SIDEBAR.slice(folderStart, folderEnd);
    expect(folderStart).toBeGreaterThan(-1);
    expect(folderEnd).toBeGreaterThan(folderStart);
    expect(folderHandler).not.toContain("zipSync");
    expect(folderHandler).not.toContain("readFileBytes");
    expect(folderHandler).not.toContain("await client.listFiles");
    // The bogus empty-folder toast (every read error was swallowed into
    // it) is gone — the server's real error message reaches the user now.
    expect(folderHandler).not.toContain('description: "Folder is empty"');
  });

  it("the client exposes the hashed walk + the streamed download", () => {
    const CLIENT = read("src/lib/e2b/client.ts");
    expect(CLIENT).toContain('async walkFilesHashed()');
    expect(CLIENT).toContain('download: "1"');
    expect(CLIENT).toContain('"x-e2b-key"'); // key stays out of URLs/logs
  });

  it("push_workspace guidance: MANDATORY end-of-file-work checkpoint (2026-12-22 fix), never 'after every task'", () => {
    const TOOL = read("src/lib/tools/workspace_sync.ts");
    expect(TOOL).not.toContain("Call this after every meaningful task");
    // Policy flipped 2026-12-22 ("AI not pushing workspace" fix): the
    // tool is now MANDATORY at the end of ANY file-producing turn — the
    // old "OPTIONAL / MAJOR milestone only" guidance left files unsaved
    // whenever the auto-save safety net was silently off.
    expect(TOOL).toContain("MANDATORY AT THE END OF FILE WORK");
    expect(TOOL).not.toContain("OPTIONAL TOOL");
    expect(TOOL).toContain("a single file or a hundred");
    // The never-wipe guard + shared-engine wiring live in the HF snapshot
    // engine (the v2 KV lane was replaced by the HF-only backend).
    const ENGINE = read("src/lib/hf/workspace-snapshots.ts");
    expect(ENGINE).toContain("EMPTY_PUSH_BLOCKED");
    expect(TOOL).toContain('from "@/lib/hf/workspace-snapshots"');
    // Reason + session are forwarded to the engine (checkpoint metadata).
    expect(TOOL).toContain("?.trim().slice(0, 200)");
  });

  it("SSE opens are visible in the net log (reconnect storms are diagnosable)", () => {
    const DETACHED = read("src/lib/agent/detached-run.ts");
    expect(DETACHED).toContain('noteNet("sse_open", 0, 0, 0)');
    const CLIENT = read("src/lib/e2b/client.ts");
    expect(CLIENT).toContain("noteNet(action, Date.now() - netT0, res.status");
  });
});
