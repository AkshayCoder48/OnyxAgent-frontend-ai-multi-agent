#!/usr/bin/env python3
"""PATCH A2 — backupSandboxWorkspace v2 (no tar, per-file sha256, incremental)
+ restore v2 blob path + wrapper push-lock. Companion to patch-a-workspace-v2.py."""
import sys

P = "src/lib/e2b/workspace-backup.ts"
s = open(P).read()


def sub(old, new, label, count=1):
    global s
    if old not in s:
        print(f"MISS: {label}")
        sys.exit(1)
    s = s.replace(old, new, count)
    print(f"ok  {label}")


# ── 1. EXCLUDE_DIRS extension (conservative additions only) ──────────────
sub(
    """const EXCLUDE_DIRS = [
  "node_modules",
  ".next",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".npm",
  ".pnpm-store",
  ".pytest_cache",
];""",
    """const EXCLUDE_DIRS = [
  "node_modules",
  ".next",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".npm",
  ".pnpm-store",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  ".parcel-cache",
  "coverage",
  ".nyc_output",
  "__pypackages__",
  ".tox",
];""",
    "EXCLUDE_DIRS extended",
)

# ── 2. function split: locked wrapper + inner ────────────────────────────
sub(
    """export async function backupSandboxWorkspace(
  sandbox: Sandbox,
  workspaceKey: string,
  trigger: BackupTrigger,
  adapter: WorkspaceBackupStorageAdapter | null = resolveConfiguredBackupAdapter(),
  opts?: { allowEmpty?: boolean },
): Promise<BackupCommitResult> {""",
    """export async function backupSandboxWorkspace(
  sandbox: Sandbox,
  workspaceKey: string,
  trigger: BackupTrigger,
  adapter: WorkspaceBackupStorageAdapter | null = resolveConfiguredBackupAdapter(),
  opts?: { allowEmpty?: boolean },
): Promise<BackupCommitResult> {
  // PUSH COORDINATION (Workspace Persistence PRD §3.3): exactly one active
  // commit per workspace — manual (push_workspace), periodic and post-job
  // pushes serialize here; the loser's own no-op check then skips its
  // upload when the generation didn't advance. GC + restore share the lock
  // (destructive cleanup never overlaps an upload).
  if (!adapter) {
    return {
      ok: false,
      configured: false,
      backend: "unconfigured",
      snapshotId: null,
      archiveSha256: null,
      byteLength: 0,
      fileCount: 0,
      attempts: 0,
      error: "Workspace backup storage is not configured.",
    };
  }
  return await withWorkspacePushLock(workspaceKey, () =>
    backupSandboxWorkspaceInner(sandbox, workspaceKey, trigger, adapter, opts),
  );
}

async function backupSandboxWorkspaceInner(
  sandbox: Sandbox,
  workspaceKey: string,
  trigger: BackupTrigger,
  adapter: WorkspaceBackupStorageAdapter | null,
  opts?: { allowEmpty?: boolean },
): Promise<BackupCommitResult> {""",
    "backupSandboxWorkspace split (lock wrapper)",
)

# ── 3. python script: per-file sha256, no tar ─────────────────────────────
sub(
    """import glob, json, os, tarfile, time
ROOT = "/home/user"
EXCLUDES = set(${JSON.stringify(EXCLUDE_DIRS)})
ARCHIVE_PATH = "/tmp/onyx_workspace_backup.tar.gz"
MAX_BYTES = ${workspaceBackupMaxBytes()}""",
    """import glob, hashlib, json, os, time
ROOT = "/home/user"
EXCLUDES = set(${JSON.stringify(EXCLUDE_DIRS)})
MAX_BYTES = ${workspaceBackupMaxBytes()}""",
    "py script header (hashlib, no tar)",
)
sub(
    """with tarfile.open(ARCHIVE_PATH, "w:gz") as tf:
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in EXCLUDES and not d.startswith(".git")]
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            if os.path.islink(full):
                continue
            try:
                st = os.stat(full)
            except OSError:
                continue
            rel = os.path.relpath(full, ROOT).replace(os.sep, "/")
            if rel.startswith("..") or rel.startswith("/"):
                continue
            # FAIL LOUD, never truncate silently (PRD §12/§14): a file that
            # does not fit the cap is REPORTED, not skipped — an incomplete
            # snapshot must never look successful.
            if total + st.st_size > MAX_BYTES:
                oversized.append({"path": rel, "size": int(st.st_size)})
                continue
            tf.add(full, arcname=rel, recursive=False)
            total += st.st_size
            files.append({"path": rel, "size": int(st.st_size), "mtimeMs": int(st.st_mtime * 1000)})
print(json.dumps({"fileCount": len(files), "files": files, "oversized": oversized,
                  "totalBytes": total, "maxBytes": MAX_BYTES}))""",
    """# INCREMENTAL V2 (Workspace Persistence PRD §3): per-file sha256 instead
# of a monolithic tar.gz — no gzip (the old archive's embedded wall clock
# made byte-identical workspaces hash differently, so the no-op dedup
# could NEVER fire and every push re-uploaded 100% of the bytes), and the
# server diffs this manifest against the previous snapshot and uploads
# only CHANGED files as content-addressed blobs.
for dirpath, dirnames, filenames in os.walk(ROOT):
    dirnames[:] = [d for d in dirnames if d not in EXCLUDES and not d.startswith(".git")]
    for fn in filenames:
        full = os.path.join(dirpath, fn)
        if os.path.islink(full):
            continue
        try:
            st = os.stat(full)
        except OSError:
            continue
        rel = os.path.relpath(full, ROOT).replace(os.sep, "/")
        if rel.startswith("..") or rel.startswith("/"):
            continue
        # FAIL LOUD, never truncate silently (PRD §§12/§14): a file that
        # does not fit the cap is REPORTED, not skipped — an incomplete
        # snapshot must never look successful.
        if total + st.st_size > MAX_BYTES:
            oversized.append({"path": rel, "size": int(st.st_size)})
            continue
        h = hashlib.sha256()
        try:
            with open(full, "rb") as fh:
                for chunk in iter(lambda: fh.read(1 << 20), b""):
                    h.update(chunk)
        except OSError:
            continue
        files.append({"path": rel, "size": int(st.st_size),
                      "mtimeMs": int(st.st_mtime * 1000), "sha256": h.hexdigest()})
        total += st.st_size
print(json.dumps({"fileCount": len(files), "files": files, "oversized": oversized,
                  "totalBytes": total, "maxBytes": MAX_BYTES}))""",
    "py script v2 body (sha256 walk)",
)

# ── 4. script timeout 45s → 90s (hashing large trees; no gzip now) ───────
sub(
    """      `python3 -c "import base64; exec(base64.b64decode('${encodedPy}').decode('utf-8'))"`,
      { timeoutMs: 45_000 },
    );
    if (cmd.exitCode !== 0) {
      return {
        ok: false,
        configured: true,
        backend: adapter.backendName,
        snapshotId: null,
        archiveSha256: null,
        byteLength: 0,
        fileCount: 0,
        attempts: 1,
        error: `Sandbox archive failed: ${(cmd.stderr || cmd.stdout || "").slice(0, 300)}`,
      };
    }""",
    """      `python3 -c "import base64; exec(base64.b64decode('${encodedPy}').decode('utf-8'))"`,
      { timeoutMs: 90_000 },
    );
    if (cmd.exitCode !== 0) {
      return {
        ok: false,
        configured: true,
        backend: adapter.backendName,
        snapshotId: null,
        archiveSha256: null,
        byteLength: 0,
        fileCount: 0,
        attempts: 1,
        error: `Sandbox manifest failed: ${(cmd.stderr || cmd.stdout || "").slice(0, 300)}`,
      };
    }""",
    "script timeout 90s",
)

# ── 5. remove the full-archive websocket read ────────────────────────────
sub(
    """    const rawArchive = await sandbox.files.read("/tmp/onyx_workspace_backup.tar.gz", {
      format: "bytes",
    });
    await sandbox.commands.run("rm -f /tmp/onyx_workspace_backup.tar.gz", { timeoutMs: 5_000 }).catch(() => undefined);

    const bytes = rawArchive instanceof Uint8Array ? rawArchive : new Uint8Array(rawArchive);

    // WIPE GUARD""",
    """    // (v2: no archive read — only CHANGED files' bytes are read from the
    //  sandbox, one by one, inside the incremental commit below.)

    // WIPE GUARD""",
    "full-archive read removed",
)

# ── 6. swap createVerifiedSnapshot → incremental v2 ───────────────────────
sub(
    """    return await createVerifiedSnapshot({
      adapter,
      workspaceKey,
      sandboxId: sandbox.sandboxId,
      archiveBytes: bytes,
      files,
      trigger,
    });""",
    """    return await createIncrementalVerifiedSnapshot({
      adapter,
      workspaceKey,
      sandboxId: sandbox.sandboxId,
      files,
      trigger,
      // ONLY changed files' bytes leave the sandbox (usually a handful —
      // this is what turns a 4-minute full-archive push into seconds).
      readWorkspaceFile: async (rel) => {
        const raw = await sandbox.files.read(`/home/user/${rel}`, { format: "bytes" });
        return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      },
    });""",
    "incremental snapshot call",
)

# ── 7. verification result: restoredFiles field ───────────────────────────
sub(
    """  manifest: WorkspaceBackupManifest | null;
  archiveBytes: Uint8Array | null;
  filesToRestore: string[];
  skippedNewerFiles: string[];
  attempts: number;
  error?: string;
}""",
    """  manifest: WorkspaceBackupManifest | null;
  archiveBytes: Uint8Array | null;
  /** V2 (blobs) restore: the fetched + sha-verified file contents. */
  restoredFiles?: Array<{ path: string; bytes: Uint8Array }>;
  filesToRestore: string[];
  skippedNewerFiles: string[];
  attempts: number;
  error?: string;
}""",
    "verification restoredFiles field",
)

# ── 8. manifest schema check: accept v1 AND v2 ────────────────────────────
sub(
    """    const manifest = JSON.parse(new TextDecoder().decode(manRes.result)) as WorkspaceBackupManifest;
    if (
      !manifest ||
      manifest.version !== 1 ||
      typeof manifest.archiveSha256 !== "string" ||
      !Array.isArray(manifest.files)
    ) {
      throw new Error("Backup manifest schema is invalid or corrupted.");
    }""",
    """    const manifest = JSON.parse(new TextDecoder().decode(manRes.result)) as
      | WorkspaceBackupManifest
      | WorkspaceBackupManifestV2;
    if (
      !manifest ||
      (manifest.version !== 1 && manifest.version !== 2) ||
      !Array.isArray(manifest.files)
    ) {
      throw new Error("Backup manifest schema is invalid or corrupted.");
    }
    if (manifest.version === 1 && typeof manifest.archiveSha256 !== "string") {
      throw new Error("Backup manifest schema is invalid or corrupted.");
    }
    if (manifest.version === 2 && typeof manifest.contentSha256 !== "string") {
      throw new Error("Backup manifest schema is invalid or corrupted.");
    }""",
    "manifest schema v1|v2",
)

# ── 9. v2 blob-fetch branch (after the filesToRestore loop) ──────────────
sub(
    """      const existing = opts.existingLocalFiles?.get(check.normalized);
      if (!opts.forceOverwrite && existing && existing.mtimeMs > file.mtimeMs) {
        skippedNewerFiles.push(check.normalized);
      } else {
        filesToRestore.push(check.normalized);
      }
    }

    const archRes = await withBoundedRetry(() => opts.adapter!.getObject(keys.archiveKey), {""",
    """      const existing = opts.existingLocalFiles?.get(check.normalized);
      if (!opts.forceOverwrite && existing && existing.mtimeMs > file.mtimeMs) {
        skippedNewerFiles.push(check.normalized);
      } else {
        filesToRestore.push(check.normalized);
      }
    }

    // ── V2 RESTORE (content-addressed blobs): fetch each file's blob,
    //    verify its sha256 against the manifest, and hand the caller the
    //    actual bytes (no archive staging). A corrupted or missing blob
    //    FAILS the restore loudly — never a silent wrong file.
    if (manifest.version === 2) {
      const byPath = new Map(manifest.files.map((f) => [f.path, f]));
      const restoredFiles: Array<{ path: string; bytes: Uint8Array }> = [];
      const BLOB_CONCURRENCY = 6;
      for (let i = 0; i < filesToRestore.length; i += BLOB_CONCURRENCY) {
        const slice = filesToRestore.slice(i, i + BLOB_CONCURRENCY);
        const fetched = await Promise.all(
          slice.map(async (p) => {
            const entry = byPath.get(p);
            if (!entry || typeof entry.sha256 !== "string") return null;
            if (entry.size === 0) {
              // Empty files have no blob — the manifest IS the content.
              return { p, entry, got: new Uint8Array(0) as Uint8Array | null };
            }
            const res = await withBoundedRetry(
              () => opts.adapter!.getObject(blobKeyFor(safeWorkspace, entry.sha256 as string)),
              { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
            );
            attempts += res.attempts;
            return { p, entry, got: res.result };
          }),
        );
        for (const f of fetched) {
          if (!f) continue;
          if (!f.got) {
            throw new Error(`Backup blob missing or empty for ${f.p} (snapshot ${targetSnapshotId}).`);
          }
          if (f.entry.size > 0 && computeSha256Hex(f.got) !== f.entry.sha256) {
            throw new Error(`Backup blob integrity mismatch for ${f.p} (snapshot ${targetSnapshotId}).`);
          }
          restoredFiles.push({ path: f.p, bytes: f.got });
        }
      }
      return {
        ok: true,
        verified: true,
        configured: true,
        backend: opts.adapter.backendName,
        snapshotId: targetSnapshotId,
        manifest: manifest as unknown as WorkspaceBackupManifest,
        archiveBytes: null,
        restoredFiles,
        filesToRestore,
        skippedNewerFiles,
        attempts,
      };
    }

    const archRes = await withBoundedRetry(() => opts.adapter!.getObject(keys.archiveKey), {""",
    "v2 blob-fetch restore branch",
)

# ── 10. restoreSandboxWorkspace: v2 write path ────────────────────────────
sub(
    """  if (!verification.ok || !verification.verified || !verification.archiveBytes) {
    return {
      ok: false,
      restored: false,
      verified: verification.verified,
      configured: verification.configured,
      backend: verification.backend,
      snapshotId: verification.snapshotId,
      restoredCount: 0,
      skippedNewerCount: 0,
      error: verification.error ?? "Backup verification failed.",
    };
  }

  try {""",
    """  if (!verification.ok || !verification.verified) {
    return {
      ok: false,
      restored: false,
      verified: verification.verified,
      configured: verification.configured,
      backend: verification.backend,
      snapshotId: verification.snapshotId,
      restoredCount: 0,
      skippedNewerCount: 0,
      error: verification.error ?? "Backup verification failed.",
    };
  }

  // ── V2 WRITE PATH (Workspace Persistence PRD §3): each already-verified
  //    file is written directly (E2B files.write creates parent dirs),
  //    bounded concurrency — no tar staging, no archive round trip.
  if (verification.restoredFiles && verification.restoredFiles.length >= 0) {
    try {
      const WRITE_CONCURRENCY = 6;
      let restoredCount = 0;
      for (let i = 0; i < verification.restoredFiles.length; i += WRITE_CONCURRENCY) {
        const slice = verification.restoredFiles.slice(i, i + WRITE_CONCURRENCY);
        await Promise.all(
          slice.map(async (f) => {
            const buf = f.bytes.buffer.slice(
              f.bytes.byteOffset,
              f.bytes.byteOffset + f.bytes.byteLength,
            ) as ArrayBuffer;
            await sandbox.files.write(`/home/user/${f.path}`, buf);
            restoredCount++;
          }),
        );
      }
      return {
        ok: true,
        restored: true,
        verified: true,
        configured: true,
        backend: verification.backend,
        snapshotId: verification.snapshotId,
        restoredCount,
        skippedNewerCount: verification.skippedNewerFiles.length,
      };
    } catch (err) {
      return {
        ok: false,
        restored: false,
        verified: true,
        configured: true,
        backend: verification.backend,
        snapshotId: verification.snapshotId,
        restoredCount: 0,
        skippedNewerCount: verification.skippedNewerFiles.length,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!verification.archiveBytes) {
    return {
      ok: false,
      restored: false,
      verified: true,
      configured: verification.configured,
      backend: verification.backend,
      snapshotId: verification.snapshotId,
      restoredCount: 0,
      skippedNewerCount: verification.skippedNewerFiles.length,
      error: "Backup verification returned no restorable content.",
    };
  }

  try {""",
    "restore v2 write path",
)

open(P, "w").write(s)
print("PATCH A2 COMPLETE")
