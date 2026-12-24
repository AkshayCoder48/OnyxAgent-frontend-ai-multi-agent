import { describe, it, expect } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import {
  LocalDiskBackupAdapter,
  MemoryBackupStorageAdapter,
  computeSha256Hex,
  createVerifiedSnapshot,
  getBackupStatus,
  loadAndVerifySnapshotForRestore,
  validateArchiveMemberPath,
  type WorkspaceBackupStorageAdapter,
} from "./workspace-backup";

describe("Verified Workspace Backup & Restoration Manager (PRD §§8-10)", () => {
  it("validates archive member paths and blocks path traversal attacks", () => {
    expect(validateArchiveMemberPath("src/index.ts")).toEqual({
      valid: true,
      normalized: "src/index.ts",
    });
    expect(validateArchiveMemberPath("./nested/file.json")).toEqual({
      valid: true,
      normalized: "nested/file.json",
    });

    expect(validateArchiveMemberPath("../etc/passwd").valid).toBe(false);
    expect(validateArchiveMemberPath("src/../../secret").valid).toBe(false);
    expect(validateArchiveMemberPath("/etc/shadow").valid).toBe(false);
    expect(validateArchiveMemberPath("C:\\Windows\\System32").valid).toBe(false);
    expect(validateArchiveMemberPath("bad\0file.txt").valid).toBe(false);
  });

  it("commits verified snapshots with SHA-256 checksums and restores cleanly", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const archiveBytes = new TextEncoder().encode("fake-gzip-tar-payload-v1");

    const commit = await createVerifiedSnapshot({
      adapter,
      workspaceKey: "conv_alpha",
      sandboxId: "sbx_101",
      archiveBytes,
      files: [
        { path: "app/page.tsx", size: 120, mtimeMs: 1_700_000_000_000 },
        { path: "README.md", size: 48, mtimeMs: 1_700_000_000_000 },
      ],
      trigger: "pre_pause",
      snapshotId: "snap_v1",
      now: 1_700_000_001_000,
    });

    expect(commit.ok).toBe(true);
    expect(commit.snapshotId).toBe("snap_v1");
    expect(commit.archiveSha256).toBe(computeSha256Hex(archiveBytes));

    const status = await getBackupStatus({ adapter, workspaceKey: "conv_alpha" });
    expect(status.configured).toBe(true);
    expect(status.hasVerifiedBackup).toBe(true);
    expect(status.latestSnapshotId).toBe("snap_v1");
    expect(status.fileCount).toBe(2);

    const restored = await loadAndVerifySnapshotForRestore({
      adapter,
      workspaceKey: "conv_alpha",
    });
    expect(restored.ok).toBe(true);
    expect(restored.verified).toBe(true);
    expect(restored.filesToRestore).toEqual(["app/page.tsx", "README.md"]);
    expect(restored.skippedNewerFiles).toEqual([]);
  });

  it("rejects corrupted or tampered backup archives during restoration", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const archiveBytes = new TextEncoder().encode("valid-archive-bytes-12345");

    await createVerifiedSnapshot({
      adapter,
      workspaceKey: "conv_corrupt",
      sandboxId: "sbx_1",
      archiveBytes,
      files: [{ path: "notes.txt", size: 10, mtimeMs: 1000 }],
      trigger: "checkpoint",
      snapshotId: "snap_c1",
    });

    // Tamper 1 byte in stored archive (same length -> catches SHA-256 mismatch!)
    const archiveKey = "workspaces/conv_corrupt/snapshots/snap_c1/workspace.tar.gz";
    const tampered = new Uint8Array(adapter.objects.get(archiveKey)!);
    tampered[0] = tampered[0] ^ 0xff;
    adapter.objects.set(archiveKey, tampered);

    const restored = await loadAndVerifySnapshotForRestore({
      adapter,
      workspaceKey: "conv_corrupt",
    });
    expect(restored.ok).toBe(false);
    expect(restored.verified).toBe(false);
    expect(restored.error).toContain("SHA-256");
  });

  it("preserves previous valid snapshot pointer if a new upload fails mid-flight", async () => {
    const inner = new MemoryBackupStorageAdapter();
    const v1Bytes = new TextEncoder().encode("archive-version-1");
    await createVerifiedSnapshot({
      adapter: inner,
      workspaceKey: "conv_atomic",
      sandboxId: "sbx_1",
      archiveBytes: v1Bytes,
      files: [{ path: "v1.txt", size: 10, mtimeMs: 1000 }],
      trigger: "checkpoint",
      snapshotId: "snap_good_v1",
    });

    // Failing adapter: rejects writes for snap_bad_v2
    const flakyAdapter: WorkspaceBackupStorageAdapter = {
      backendName: "memory",
      async putObject(key, data, ct) {
        if (key.includes("snap_bad_v2")) {
          throw new Error("Simulated R2 503 outage");
        }
        return inner.putObject(key, data, ct);
      },
      async getObject(key) {
        return inner.getObject(key);
      },
    };

    const failedCommit = await createVerifiedSnapshot({
      adapter: flakyAdapter,
      workspaceKey: "conv_atomic",
      sandboxId: "sbx_1",
      archiveBytes: new TextEncoder().encode("archive-version-2"),
      files: [{ path: "v2.txt", size: 10, mtimeMs: 2000 }],
      trigger: "checkpoint",
      snapshotId: "snap_bad_v2",
      retryDelayMs: 10,
    });
    expect(failedCommit.ok).toBe(false);
    expect(failedCommit.attempts).toBe(3);

    // Latest pointer MUST still point to snap_good_v1!
    const status = await getBackupStatus({ adapter: inner, workspaceKey: "conv_atomic" });
    expect(status.latestSnapshotId).toBe("snap_good_v1");
  });

  it("preserves newer local workspace files on restore unless forceOverwrite is true", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    await createVerifiedSnapshot({
      adapter,
      workspaceKey: "conv_newer",
      sandboxId: "sbx_1",
      archiveBytes: new TextEncoder().encode("archive-payload"),
      files: [
        { path: "old.ts", size: 20, mtimeMs: 1_000 },
        { path: "edited.ts", size: 20, mtimeMs: 1_000 },
      ],
      trigger: "checkpoint",
      snapshotId: "snap_n1",
    });

    const existingLocalFiles = new Map([
      ["edited.ts", { mtimeMs: 5_000 }], // newer local version
    ]);

    const safeRestore = await loadAndVerifySnapshotForRestore({
      adapter,
      workspaceKey: "conv_newer",
      existingLocalFiles,
      forceOverwrite: false,
    });
    expect(safeRestore.ok).toBe(true);
    expect(safeRestore.filesToRestore).toEqual(["old.ts"]);
    expect(safeRestore.skippedNewerFiles).toEqual(["edited.ts"]);

    const forcedRestore = await loadAndVerifySnapshotForRestore({
      adapter,
      workspaceKey: "conv_newer",
      existingLocalFiles,
      forceOverwrite: true,
    });
    expect(forcedRestore.filesToRestore).toEqual(["old.ts", "edited.ts"]);
    expect(forcedRestore.skippedNewerFiles).toEqual([]);
  });

  it("retries transient upload failures with bounded retry and persists cleanly via LocalDiskBackupAdapter", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "onyx-backup-test-"));
    try {
      const disk = new LocalDiskBackupAdapter(tmpDir);
      let failOnce = true;
      const transientAdapter: WorkspaceBackupStorageAdapter = {
        backendName: "local",
        async putObject(key, data, ct) {
          if (failOnce && key.endsWith(".tar.gz")) {
            failOnce = false;
            throw new Error("ECONNRESET");
          }
          return disk.putObject(key, data, ct);
        },
        async getObject(key) {
          return disk.getObject(key);
        },
      };

      const res = await createVerifiedSnapshot({
        adapter: transientAdapter,
        workspaceKey: "conv_disk",
        sandboxId: "sbx_disk",
        archiveBytes: new TextEncoder().encode("disk-archive-bytes"),
        files: [{ path: "hello.txt", size: 5, mtimeMs: 1_000 }],
        trigger: "manual",
        snapshotId: "snap_disk_1",
        retryDelayMs: 10,
      });
      expect(res.ok).toBe(true);
      expect(res.attempts).toBeGreaterThanOrEqual(4); // 2 archive + 1 manifest + 1 pointer

      const verified = await loadAndVerifySnapshotForRestore({
        adapter: disk,
        workspaceKey: "conv_disk",
      });
      expect(verified.ok).toBe(true);
      expect(verified.verified).toBe(true);
      expect(new TextDecoder().decode(verified.archiveBytes!)).toBe("disk-archive-bytes");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("honestly reports unconfigured state when no backup backend is configured", async () => {
    const status = await getBackupStatus({ adapter: null, workspaceKey: "conv_none" });
    expect(status.configured).toBe(false);
    expect(status.hasVerifiedBackup).toBe(false);

    const commit = await createVerifiedSnapshot({
      adapter: null,
      workspaceKey: "conv_none",
      sandboxId: null,
      archiveBytes: new TextEncoder().encode("x"),
      files: [],
      trigger: "manual",
    });
    expect(commit.ok).toBe(false);
    expect(commit.configured).toBe(false);
  });
});
