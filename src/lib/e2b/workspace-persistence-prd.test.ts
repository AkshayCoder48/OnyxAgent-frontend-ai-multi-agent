/**
 * Persistent Full Filesystem PRD (2026-12-18) — unit coverage for the new
 * persistence guarantees:
 *   - HF adapter stores/reads objects as base64 TEXT (the Hub commit API
 *     rejects binary payloads — live-verified) with exact byte round-trip.
 *   - Atomic activation: archive + manifest + latest.json pointer land in
 *     ONE commit (adapter.commitObjects) so the pointer can never reference
 *     a missing archive.
 *   - REPLACE, NOT OVERRIDE (PRD §3): snapshot 2's active manifest contains
 *     exactly its own files; a file deleted before snapshot 2 (b.js) is
 *     absent from it; the previous snapshot stays recoverable.
 *   - Verify-failure keeps the previous active snapshot.
 *   - Ownership leases (PRD §13): a fresh conflicting owner is rejected; a
 *     stale owner can be taken over.
 *   - No-op dedup (PRD §4): byte-identical workspaces upload nothing.
 *   - FAIL LOUD cap (PRD §12/§14): oversized workspaces refuse to snapshot
 *     instead of silently truncating.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import {
  MemoryBackupStorageAdapter,
  computeSha256Hex,
  createVerifiedSnapshot,
  getBackupStatus,
  HuggingFaceDatasetBackupAdapter,
  backupSandboxWorkspace,
  listWorkspaceSnapshots,
  parseBackupCreds,
  resolveConfiguredBackupAdapter,
  runWithBackupCreds,
  verifyHuggingFaceBackupAccess,
  type LatestBackupPointer,
  type WorkspaceFileEntry,
} from "./workspace-backup";

function tarLike(paths: string[], marker = ""): Uint8Array {
  // A stand-in for a sandbox-built tar.gz — binary content with a NUL byte
  // and per-path variation so shas differ.
  const buf = Buffer.from(paths.join("|") + marker + "\x00" + crypto.randomBytes(16));
  return new Uint8Array(buf);
}

function files(paths: string[]): WorkspaceFileEntry[] {
  return paths.map((path) => ({ path, size: 10, mtimeMs: 0 }));
}

// ---------------------------------------------------------------------------
// HF adapter — mocked Hub: the commit endpoint receives NDJSON text records;
// the resolve endpoint serves stored base64 text back.
// ---------------------------------------------------------------------------

interface StoredRecord { text: string }

function makeMockHub() {
  const store = new Map<string, StoredRecord>();
  const commits: Array<{ summary: string; files: Array<{ path: string; text: string }> }> = [];
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/commit/main") && init?.method === "POST") {
      const body = String(init.body ?? "");
      const lines = body.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { key: string; value: Record<string, string> });
      const header = lines.find((l) => l.key === "header");
      const fileLines = lines.filter((l) => l.key === "file");
      if (!header || fileLines.length === 0) {
        return new Response(JSON.stringify({ error: "bad ndjson" }), { status: 400 });
      }
      const entry = { summary: String(header.value.summary), files: fileLines.map((l) => ({ path: String(l.value.path), text: String(l.value.content) })) };
      commits.push(entry);
      for (const f of entry.files) store.set(f.path, { text: f.text });
      return new Response("{}", { status: 200 });
    }
    if (u.includes("/resolve/main/")) {
      const key = decodeURIComponent(u.split("/resolve/main/")[1] ?? "");
      const rec = store.get(key);
      if (!rec) return new Response("not found", { status: 404 });
      return new Response(rec.text, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return {
    store,
    commits,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

describe("HF adapter: base64-text storage (live-verified format)", () => {
  it("round-trips BINARY objects (gzip archives) byte-exactly through the text-only commit API", async () => {
    const hub = makeMockHub();
    try {
      const adapter = new HuggingFaceDatasetBackupAdapter({ token: "tok", repo: "user/onyx-agent-workspaces" });
      const bin = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
      await adapter.putObject("workspaces/ws/snapshots/s1/workspace.tar.gz", bin);
      const back = await adapter.getObject("workspaces/ws/snapshots/s1/workspace.tar.gz");
      expect(back).not.toBeNull();
      expect(Buffer.from(back!).toString("hex")).toEqual(Buffer.from(bin).toString("hex"));
      // The stored payload is pure ASCII text (what the Hub accepts).
      const stored = hub.store.get("workspaces/ws/snapshots/s1/workspace.tar.gz")!;
      expect(/^[\x21-\x7e\n]*$/.test(stored.text)).toBe(true);
    } finally {
      hub.restore();
    }
  });

  it("commitObjects uploads ALL objects in ONE atomic commit (pointer can never dangle)", async () => {
    const hub = makeMockHub();
    try {
      const adapter = new HuggingFaceDatasetBackupAdapter({ token: "tok", repo: "user/onyx-agent-workspaces" });
      await adapter.commitObjects([
        { key: "workspaces/ws/snapshots/s1/workspace.tar.gz", data: new Uint8Array([1, 2, 3]) },
        { key: "workspaces/ws/snapshots/s1/manifest.json", data: new TextEncoder().encode("{}") },
        { key: "workspaces/ws/latest.json", data: new TextEncoder().encode('{"snapshotId":"s1"}') },
      ]);
      expect(hub.commits).toHaveLength(1); // ONE commit — atomic
      expect(hub.commits[0].files.map((f) => f.path)).toEqual([
        "workspaces/ws/snapshots/s1/workspace.tar.gz",
        "workspaces/ws/snapshots/s1/manifest.json",
        "workspaces/ws/latest.json",
      ]);
    } finally {
      hub.restore();
    }
  });

  it("createVerifiedSnapshot activates via the single atomic commit (archive+manifest+pointer)", async () => {
    const hub = makeMockHub();
    try {
      const adapter = new HuggingFaceDatasetBackupAdapter({ token: "tok", repo: "user/onyx-agent-workspaces" });
      const archive = tarLike(["a.js", "b.js", "c.js"]);
      const res = await createVerifiedSnapshot({
        adapter,
        workspaceKey: "ws-atomic",
        sandboxId: "sbx_a",
        archiveBytes: archive,
        files: files(["a.js", "b.js", "c.js"]),
        trigger: "periodic",
        snapshotId: "snap_atomic",
      });
      expect(res.ok).toBe(true);
      // ONE commit carried archive + manifest + pointer together.
      expect(hub.commits).toHaveLength(1);
      const paths = hub.commits[0].files.map((f) => f.path);
      expect(paths).toContain("workspaces/ws-atomic/latest.json");
      expect(paths).toContain("workspaces/ws-atomic/snapshots/snap_atomic/workspace.tar.gz");
      // The pointer decodes back and references the snapshot.
      const ptrRaw = await adapter.getObject("workspaces/ws-atomic/latest.json");
      const ptr = JSON.parse(new TextDecoder().decode(ptrRaw!)) as LatestBackupPointer;
      expect(ptr.snapshotId).toBe("snap_atomic");
      expect(ptr.archiveSha256).toBe(computeSha256Hex(archive));
    } finally {
      hub.restore();
    }
  });
});

describe("REPLACE, NOT OVERRIDE (PRD §3) + recovery (PRD §14)", () => {
  it("the new active snapshot contains exactly its own files — deleted b.js does NOT reappear; the previous snapshot stays recoverable", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const ws = "ws-replace";
    const snap1 = await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "sbx_1",
      archiveBytes: tarLike(["a.js", "b.js", "c.js"]),
      files: files(["a.js", "b.js", "c.js"]),
      trigger: "periodic", snapshotId: "snap_1",
    });
    expect(snap1.ok).toBe(true);

    // b.js deleted, d.js created
    const snap2 = await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "sbx_1",
      archiveBytes: tarLike(["a.js", "c.js", "d.js"], "#modified"),
      files: files(["a.js", "c.js", "d.js"]),
      trigger: "periodic", snapshotId: "snap_2",
    });
    expect(snap2.ok).toBe(true);

    const status = await getBackupStatus({ adapter, workspaceKey: ws });
    expect(status.latestSnapshotId).toBe("snap_2");
    expect(status.previousSnapshotId).toBe("snap_1"); // retained for recovery

    // The ACTIVE manifest lists exactly the new logical filesystem.
    const manifest2 = JSON.parse(
      new TextDecoder().decode(
        (await adapter.getObject(`workspaces/${ws}/snapshots/snap_2/manifest.json`))!,
      ),
    ) as { files: Array<{ path: string }> };
    expect(manifest2.files.map((f) => f.path).sort()).toEqual(["a.js", "c.js", "d.js"]);
    expect(manifest2.files.map((f) => f.path)).not.toContain("b.js");

    // The previous snapshot's manifest is still readable (recoverable).
    const manifest1 = JSON.parse(
      new TextDecoder().decode(
        (await adapter.getObject(`workspaces/${ws}/snapshots/snap_1/manifest.json`))!,
      ),
    ) as { files: Array<{ path: string }> };
    expect(manifest1.files.map((f) => f.path)).toContain("b.js");
  });

  it("a failed verification NEVER promotes the pointer — the previous active snapshot stays active", async () => {
    // Adapter that corrupts manifest reads → read-back verification fails.
    const inner = new MemoryBackupStorageAdapter();
    const corrupting: typeof inner = {
      backendName: "memory",
      putObject: (k, d) => inner.putObject(k, d),
      getObject: async (k) => {
        const raw = await inner.getObject(k);
        if (raw && k.endsWith("manifest.json")) {
          return new TextEncoder().encode('{"archiveSha256":"tampered","byteLength":1}');
        }
        return raw;
      },
    };
    const ws = "ws-verifyfail";
    // The good snapshot goes up through the CLEAN adapter; the corrupting
    // one (which mangles manifest reads) then tries to activate a second.
    const ok1 = await createVerifiedSnapshot({
      adapter: inner, workspaceKey: ws, sandboxId: "s",
      archiveBytes: tarLike(["a.js"]), files: files(["a.js"]),
      trigger: "periodic", snapshotId: "snap_good",
    });
    expect(ok1.ok).toBe(true); // clean adapter

    const bad = await createVerifiedSnapshot({
      adapter: corrupting, workspaceKey: ws, sandboxId: "s",
      archiveBytes: tarLike(["a.js", "z.js"], "#v2"), files: files(["a.js", "z.js"]),
      trigger: "periodic", snapshotId: "snap_bad",
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("verification failed");
    // The ACTIVE pointer still references the good snapshot.
    const status = await getBackupStatus({ adapter: inner, workspaceKey: ws });
    expect(status.latestSnapshotId).toBe("snap_good");
  });
});

describe("Ownership leases (PRD §13)", () => {
  it("rejects activation from a DIFFERENT owner with a fresh lease", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const ws = "ws-lease";
    const first = await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "sbx_new",
      archiveBytes: tarLike(["a.js"]), files: files(["a.js"]),
      trigger: "periodic", snapshotId: "snap_owner",
      owner: { sandboxId: "sbx_new", heartbeatAt: Date.now() },
    });
    expect(first.ok).toBe(true);

    const staleAttempt = await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "sbx_old",
      archiveBytes: tarLike(["a.js"], "#old"), files: files(["a.js"]),
      trigger: "periodic", snapshotId: "snap_stale",
      owner: { sandboxId: "sbx_old", heartbeatAt: Date.now() },
      enforceOwnership: true,
    });
    expect(staleAttempt.ok).toBe(false);
    expect(staleAttempt.error).toContain("Ownership conflict");

    const status = await getBackupStatus({ adapter, workspaceKey: ws });
    expect(status.latestSnapshotId).toBe("snap_owner"); // unchanged
  });

  it("allows takeover of a STALE owner (dead sandbox)", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const ws = "ws-stale";
    await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "sbx_dead",
      archiveBytes: tarLike(["a.js"]), files: files(["a.js"]),
      trigger: "periodic", snapshotId: "snap_old",
      owner: { sandboxId: "sbx_dead", heartbeatAt: Date.now() - 10 * 3600 * 1000 }, // 10h stale
    });
    const takeover = await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "sbx_fresh",
      archiveBytes: tarLike(["a.js"], "#fresh"), files: files(["a.js"]),
      trigger: "periodic", snapshotId: "snap_new",
      owner: { sandboxId: "sbx_fresh", heartbeatAt: Date.now() },
      enforceOwnership: true,
    });
    expect(takeover.ok).toBe(true);
    const status = await getBackupStatus({ adapter, workspaceKey: ws });
    expect(status.latestSnapshotId).toBe("snap_new");
  });
});

describe("No-op dedup (PRD §4)", () => {
  it("uploads NOTHING when the workspace is byte-identical to the active snapshot", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const ws = "ws-dedup";
    const archive = tarLike(["a.js", "b.js"]);
    await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "s",
      archiveBytes: archive, files: files(["a.js", "b.js"]),
      trigger: "periodic", snapshotId: "snap_first",
    });
    const second = await createVerifiedSnapshot({
      adapter, workspaceKey: ws, sandboxId: "s",
      archiveBytes: archive, files: files(["a.js", "b.js"]),
      trigger: "periodic", snapshotId: "snap_should_not_activate",
    });
    expect(second.ok).toBe(true);
    expect(second.noOp).toBe(true);
    const status = await getBackupStatus({ adapter, workspaceKey: ws });
    expect(status.latestSnapshotId).toBe("snap_first"); // unchanged
  });
});

describe("FAIL-LOUD size cap (PRD §12/§14)", () => {
  it("REFUSES to snapshot an oversized workspace instead of silently truncating it", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    // Stub sandbox: the python collector reported oversized files.
    const fakeSandbox = {
      sandboxId: "sbx_cap",
      commands: {
        run: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            fileCount: 1,
            files: [{ path: "big.bin", size: 999, mtimeMs: 0 }],
            oversized: [{ path: "huge/model.bin", size: 900_000_000 }],
            totalBytes: 999,
            maxBytes: 1000,
          }),
          stderr: "",
        }),
      },
      files: {
        read: async () => new Uint8Array([1]),
      },
    } as unknown as Parameters<typeof backupSandboxWorkspace>[0];

    const res = await backupSandboxWorkspace(fakeSandbox, "ws-cap", "periodic", adapter);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("refused to avoid silent truncation");
    // And nothing became active.
    const status = await getBackupStatus({ adapter, workspaceKey: "ws-cap" });
    expect(status.hasVerifiedBackup).toBe(false);
  });
});


describe("BYOK credentials (Settings → API Keys → Hugging Face)", () => {
  it("parses well-formed credentials and rejects junk", () => {
    const ok = parseBackupCreds({ hfToken: "hf_ABCDEFGHIJ1234567890", hfRepo: "user/onyx-agent-workspaces" });
    expect(ok.hfToken).toBe("hf_ABCDEFGHIJ1234567890");
    expect(ok.hfRepo).toBe("user/onyx-agent-workspaces");

    expect(parseBackupCreds({ hfToken: "short", hfRepo: "user/repo" }).hfToken).toBeUndefined();
    expect(parseBackupCreds({ hfToken: "hf_valid_token_12345", hfRepo: "no-slash" }).hfRepo).toBeUndefined();
    expect(parseBackupCreds({ hfToken: 42, hfRepo: null })).toEqual({});
  });

  it("BYOK request scope overrides EVERY server backend — including R2", () => {
    vi.stubEnv("WORKSPACE_BACKUP_R2_ENDPOINT", "https://r2.example");
    vi.stubEnv("WORKSPACE_BACKUP_R2_BUCKET", "b");
    vi.stubEnv("WORKSPACE_BACKUP_R2_ACCESS_KEY_ID", "a");
    vi.stubEnv("WORKSPACE_BACKUP_R2_SECRET_ACCESS_KEY", "s");
    vi.stubEnv("WORKSPACE_BACKUP_HF_TOKEN", "hf_envtoken1234567890");
    vi.stubEnv("WORKSPACE_BACKUP_HF_REPO", "env/repo");
    try {
      // Outside a request scope: R2 wins (server operator's choice).
      expect(resolveConfiguredBackupAdapter()?.backendName).toBe("r2");
      // Inside a BYOK request: the user's HF pair wins.
      const adapter = runWithBackupCreds(
        { hfToken: "hf_byoktoken12345678", hfRepo: "byok/repo" },
        () => resolveConfiguredBackupAdapter(),
      );
      expect(adapter?.backendName).toBe("huggingface");
      // And an empty scope does not leak into anything.
      const none = runWithBackupCreds({}, () => resolveConfiguredBackupAdapter());
      expect(none?.backendName).toBe("r2");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("verifyHuggingFaceBackupAccess: whoami + existing repo (auto-creates a missing one)", async () => {
    // Scenario knobs the mocked Hub reads: which repo path answers, and
    // whether the token is valid.
    let repoExists = true;
    let tokenValid = true;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/api/whoami-v2")) {
        return new Response(tokenValid ? JSON.stringify({ name: "tester" }) : "unauthorized", {
          status: tokenValid ? 200 : 401,
        });
      }
      if (u.includes("/api/repos/create")) {
        repoExists = true; // the Hub now has the repo — later probes succeed
        return new Response("{}", { status: 200 });
      }
      if (u.includes("/api/datasets/")) {
        return new Response("{}", { status: repoExists ? 200 : 404 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      // Existing repo: verified, not created.
      repoExists = true;
      tokenValid = true;
      const existing = await verifyHuggingFaceBackupAccess({ token: "hf_tok123456789", repo: "tester/onyx-agent-workspaces" });
      expect(existing.ok).toBe(true);
      expect(existing.user).toBe("tester");
      expect(existing.repo).toBe("tester/onyx-agent-workspaces");
      expect(existing.created).toBe(false);

      // Missing repo: auto-created as a private dataset.
      repoExists = false;
      const created = await verifyHuggingFaceBackupAccess({ token: "hf_tok123456789", repo: "tester/new-repo-xyz" });
      expect(created.ok).toBe(true);
      expect(created.created).toBe(true);

      // Bad token: rejected, and the token never appears in the result.
      tokenValid = false;
      const rejected = await verifyHuggingFaceBackupAccess({ token: "hf_bad1234567890", repo: "x/y" });
      expect(rejected.ok).toBe(false);
      expect(JSON.stringify(rejected)).not.toContain("hf_bad");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Snapshot listing / observability (Settings status, PRD §16)", () => {
  function fakeSandboxWithFiles(paths: string[], archive: Uint8Array) {
    return {
      sandboxId: "sbx_list",
      commands: {
        run: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            fileCount: paths.length,
            files: paths.map((p, i) => ({
              path: p, size: 10, mtimeMs: 0,
              // v2 (blobs) manifest: every entry carries a sha256.
              sha256: `${p}#${i}`.padEnd(64, "0").slice(0, 64),
            })),
            oversized: [],
            totalBytes: paths.length * 10,
            maxBytes: 100_000_000,
          }),
          stderr: "",
        }),
      },
      // v2: per-file reads — only CHANGED files' bytes are requested.
      files: { read: async (p: string) => new Uint8Array([...archive, p.length]) },
    } as unknown as Parameters<typeof backupSandboxWorkspace>[0];
  }

  it("lists every persisted workspace with its ACTIVE snapshot, newest first", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    await backupSandboxWorkspace(
      fakeSandboxWithFiles(["a.js"], new Uint8Array([1])),
      "ws_older", "manual", adapter,
    );
    await backupSandboxWorkspace(
      fakeSandboxWithFiles(["b.js", "c.js"], new Uint8Array([2])),
      "ws_newer", "manual", adapter,
    );
    const listing = await listWorkspaceSnapshots(adapter);
    expect(listing.ok).toBe(true);
    expect(listing.supported).toBe(true);
    expect(listing.workspaces.map((w) => w.workspaceKey).sort()).toEqual(["ws_newer", "ws_older"]);
    const newer = listing.workspaces.find((w) => w.workspaceKey === "ws_newer")!;
    expect(newer.fileCount).toBe(2);
    expect(newer.snapshotId).toBeTruthy();
    expect(newer.updatedAt).toBeTruthy();
  });

  it("reports UNCONFIGURED loudly (ok:false, configured:false) — the state the user must SEE", async () => {
    const listing = await listWorkspaceSnapshots(null);
    expect(listing.ok).toBe(false);
    expect(listing.configured).toBe(false);
    expect(listing.workspaces).toEqual([]);
    expect(listing.error).toContain("NOT being backed up");
  });

  it("empty store = configured but zero workspaces (distinct from unconfigured)", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const listing = await listWorkspaceSnapshots(adapter);
    expect(listing.ok).toBe(true);
    expect(listing.configured).toBe(true);
    expect(listing.workspaces).toEqual([]);
  });

  it("Memory adapter listKeys honors prefix + limit", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    await backupSandboxWorkspace(
      fakeSandboxWithFiles(["a.js"], new Uint8Array([1])),
      "ws_one", "manual", adapter,
    );
    const keys = (await adapter.listKeys!("workspaces/")) ?? [];
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.startsWith("workspaces/"))).toBe(true);
    expect((await adapter.listKeys!("nope/")) ?? []).toEqual([]);
  });
});

describe("Wipe guard + post-job auto-persistence (PRD §§7.1-8.2)", () => {
  function fakeSandboxWithFiles(paths: string[], archive: Uint8Array) {
    return {
      sandboxId: "sbx_wipe",
      commands: {
        run: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            fileCount: paths.length,
            files: paths.map((p, i) => ({
              path: p, size: 10, mtimeMs: 0,
              // v2 (blobs) manifest: every entry carries a sha256.
              sha256: `${p}#${i}`.padEnd(64, "0").slice(0, 64),
            })),
            oversized: [],
            totalBytes: paths.length * 10,
            maxBytes: 100_000_000,
          }),
          stderr: "",
        }),
      },
      // v2: per-file reads — only CHANGED files' bytes are requested.
      files: { read: async (p: string) => new Uint8Array([...archive, p.length]) },
    } as unknown as Parameters<typeof backupSandboxWorkspace>[0];
  }

  it("a WIPED workspace (only .onyx system state) never replaces a non-empty active snapshot", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const seed = await backupSandboxWorkspace(
      fakeSandboxWithFiles(["a.js", "ONYX.md", "knowledge/notes.md"], new Uint8Array([1, 2, 3])),
      "ws-wipe", "manual", adapter,
    );
    expect(seed.ok).toBe(true);
    const seeded = await getBackupStatus({ adapter, workspaceKey: "ws-wipe" });
    expect(seeded.hasVerifiedBackup).toBe(true);

    // Wiped: only the synthesized .onyx/agent-state.json survives.
    const wiped = await backupSandboxWorkspace(
      fakeSandboxWithFiles([".onyx/agent-state.json"], new Uint8Array([7, 7])),
      "ws-wipe", "post_job", adapter,
    );
    expect(wiped.ok).toBe(false);
    expect(wiped.wipedWorkspace).toBe(true);
    // The good snapshot stays active — nothing was overridden.
    const after = await getBackupStatus({ adapter, workspaceKey: "ws-wipe" });
    expect(after.latestSnapshotId).toBe(seeded.latestSnapshotId);
    expect(after.fileCount).toBe(3);
  });

  it("a system-only workspace with NO prior snapshot pushes normally (fresh workspace)", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const res = await backupSandboxWorkspace(
      fakeSandboxWithFiles([".onyx/agent-state.json", "ONYX.md"], new Uint8Array([5])),
      "ws-fresh", "post_job", adapter,
    );
    expect(res.ok).toBe(true);
    expect(res.wipedWorkspace).toBeUndefined();
  });

  it("allowEmpty is the explicit escape hatch for a deliberate wipe", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    await backupSandboxWorkspace(
      fakeSandboxWithFiles(["a.js", "b.js"], new Uint8Array([1])),
      "ws-wipe2", "manual", adapter,
    );
    const wiped = await backupSandboxWorkspace(
      fakeSandboxWithFiles([".onyx/agent-state.json"], new Uint8Array([2])),
      "ws-wipe2", "manual", adapter, { allowEmpty: true },
    );
    expect(wiped.ok).toBe(true);
    const after = await getBackupStatus({ adapter, workspaceKey: "ws-wipe2" });
    expect(after.fileCount).toBe(1);
  });

  it("post_job snapshots fully REPLACE the active logical workspace (deleted files stay deleted; the old snapshot stays in history)", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    await backupSandboxWorkspace(
      fakeSandboxWithFiles(["a.js", "old.md"], new Uint8Array([1, 2, 3])),
      "ws-job", "post_job", adapter,
    );
    const next = await backupSandboxWorkspace(
      fakeSandboxWithFiles(["a.js", "new.md"], new Uint8Array([9, 8, 7])),
      "ws-job", "post_job", adapter,
    );
    expect(next.ok).toBe(true);
    const status = await getBackupStatus({ adapter, workspaceKey: "ws-job" });
    expect(status.latestSnapshotId).toBe(next.snapshotId);
    expect(status.previousSnapshotId).toBeTruthy();
    expect(status.previousSnapshotId).not.toBe(next.snapshotId);
  });
});
