#!/usr/bin/env python3
"""
PRD: Workspace Persistence Optimization — PATCH A (workspace-backup.ts).

A. Storage adapters gain deleteObjects (HF uses the verified NDJSON
   `deletedFile` commit record; R2 signed DELETE; local unlink; memory map).
B. withBoundedRetry becomes rate-limit aware (429 + Retry-After honored,
   bounded exponential backoff).
C. SNAPSHOT V2 (content-addressed blobs): deterministic content hash → the
   no-op dedup actually fires; per-file blob uploads → only CHANGED bytes
   leave the sandbox; manifest+pointer atomic commit.
D. Push lock per workspace key (coalesces manual + periodic + post-job).
E. Retention policy + pruneWorkspaceSnapshots GC (keep active + N recent +
   daily keepers; orphan blob GC) + throttled scheduleSnapshotGcIfDue.
F. backupSandboxWorkspace switches to the v2 script (per-file sha256, no
   tar/gzip) — the 4-minute full-archive path is gone.
G. Restore path handles both layouts (v1 tar, v2 blobs with per-blob sha
   verification).
"""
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


# ── A1. adapter interface: deleteObjects ────────────────────────────────
sub(
    """  /** Best-effort key listing for observability (Settings status). Absent
   *  = backend cannot list (callers treat that as "unsupported"). */
  listKeys?(prefix: string, limit?: number): Promise<string[]>;
}""",
    """  /** Best-effort key listing for observability (Settings status). Absent
   *  = backend cannot list (callers treat that as "unsupported"). */
  listKeys?(prefix: string, limit?: number): Promise<string[]>;
  /** Bulk delete (snapshot recycling / GC — Workspace Persistence PRD §4).
   *  Absent = backend cannot delete (GC skips honestly). Implementations
   *  must treat already-missing keys as success. */
  deleteObjects?(keys: string[]): Promise<void>;
}""",
    "adapter interface deleteObjects",
)

# ── A2. memory adapter ────────────────────────────────────────────────────
sub(
    """  async listKeys(prefix: string, limit = 500): Promise<string[]> {
    return Array.from(this.objects.keys())
      .filter((k) => k.startsWith(prefix))
      .slice(0, limit);
  }
}""",
    """  async listKeys(prefix: string, limit = 500): Promise<string[]> {
    return Array.from(this.objects.keys())
      .filter((k) => k.startsWith(prefix))
      .slice(0, limit);
  }

  async deleteObjects(keys: string[]): Promise<void> {
    for (const k of keys) this.objects.delete(k);
  }
}""",
    "memory adapter deleteObjects",
)

# ── A3. local adapter ─────────────────────────────────────────────────────
sub(
    """    await walk("");
    return out;
  }
}""",
    """    await walk("");
    return out;
  }

  async deleteObjects(keys: string[]): Promise<void> {
    for (const key of keys) {
      try {
        await fs.unlink(this.resolveSafe(key));
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        throw err;
      }
    }
  }
}""",
    "local adapter deleteObjects",
)

# ── A4. R2 adapter: DELETE method + deleteObjects ─────────────────────────
sub(
    """  private buildSignedHeaders(method: "PUT" | "GET", objectKey: string, payloadHash: string, contentType?: string) {""",
    """  private buildSignedHeaders(method: "PUT" | "GET" | "DELETE", objectKey: string, payloadHash: string, contentType?: string) {""",
    "r2 signed headers DELETE",
)
sub(
    """  /** S3 ListObjectsV2 (SigV4 with canonical query string). */""",
    """  /** S3 DELETE per key (snapshot GC). Already-missing keys are success.
   *  Per-key DELETEs are throttled by the GC caller, which bounds the batch. */
  async deleteObjects(keys: string[]): Promise<void> {
    const payloadHash = computeSha256Hex("");
    for (const key of keys) {
      const { url, headers } = this.buildSignedHeaders("DELETE", key, payloadHash);
      const resp = await fetch(url, { method: "DELETE", headers });
      // 204 = deleted; 404 = already gone — both fine.
      if (!resp.ok && resp.status !== 404) {
        throw Object.assign(new Error(`R2 DELETE failed (${resp.status}) for ${key}`), {
          status: resp.status,
        });
      }
    }
  }

  /** S3 ListObjectsV2 (SigV4 with canonical query string). */""",
    "r2 adapter deleteObjects",
)

# ── A5. HF adapter: rate-limit-aware errors + deleteObjects ──────────────
sub(
    """    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      throw new Error(
        `HuggingFace commit failed (${resp.status}): ${detail.slice(0, 200)}`,
      );
    }
  }""",
    """    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      throw Object.assign(
        new Error(`HuggingFace commit failed (${resp.status}): ${detail.slice(0, 200)}`),
        {
          status: resp.status,
          retryAfterMs: parseRetryAfterMs(resp.headers.get("retry-after")),
        },
      );
    }
  }

  /** SNAPSHOT RECYCLING (Workspace Persistence PRD §4): delete objects via
   *  the same atomic commit endpoint, using the `deletedFile` record format
   *  verified against huggingface.js (packages/hub/src/lib/commit.ts —
   *  `{"key":"deletedFile","value":{"path":…}}`). */
  async deleteObjects(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const ndjson = [
      JSON.stringify({
        key: "header",
        value: { summary: `onyx workspace gc: delete ${keys.length} object(s)` },
      }),
      ...keys.map((k) => JSON.stringify({ key: "deletedFile", value: { path: k } })),
    ].join("\\n");
    const resp = await fetch(`${this.apiBase}/api/datasets/${this.repo}/commit/main`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/x-ndjson",
      },
      body: ndjson,
    });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      throw Object.assign(
        new Error(`HuggingFace delete commit failed (${resp.status}): ${detail.slice(0, 200)}`),
        {
          status: resp.status,
          retryAfterMs: parseRetryAfterMs(resp.headers.get("retry-after")),
        },
      );
    }
  }""",
    "hf adapter deleteObjects + rate-limit errors",
)

# ── B. withBoundedRetry: rate-limit aware ────────────────────────────────
sub(
    """async function withBoundedRetry<T>(
  fn: () => Promise<T>,
  opts?: { maxAttempts?: number; baseDelayMs?: number },
): Promise<{ result: T; attempts: number }> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 3);
  const baseDelayMs = Math.max(10, opts?.baseDelayMs ?? 150);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await fn();
      return { result, attempts: attempt };
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        const delay = Math.min(4_000, baseDelayMs * Math.pow(2, attempt - 1));
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw Object.assign(
    lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "storage operation failed")),
    { attempts: maxAttempts },
  );
}""",
    """/** Parse a Retry-After header (seconds or HTTP date) → ms, or null. */
function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) return Math.max(0, asDate - Date.now());
  return null;
}

/** RATE-LIMIT-AWARE BOUNDED RETRY (Workspace Persistence PRD §4.5):
 *  - 429 / 5xx honor the server's Retry-After when present;
 *  - exponential backoff is CAPPED (no aggressive retry loops against a
 *    rate-limited backend — a 429 must never trigger unlimited uploads);
 *  - attempts are bounded per call, never global. */
async function withBoundedRetry<T>(
  fn: () => Promise<T>,
  opts?: { maxAttempts?: number; baseDelayMs?: number },
): Promise<{ result: T; attempts: number }> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 3);
  const baseDelayMs = Math.max(10, opts?.baseDelayMs ?? 150);
  const MAX_BACKOFF_MS = 30_000;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await fn();
      return { result, attempts: attempt };
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        const status = (err as { status?: number })?.status;
        const retryAfter = (err as { retryAfterMs?: number | null })?.retryAfterMs ?? null;
        const exp = baseDelayMs * Math.pow(2, attempt - 1);
        // Rate-limited: respect Retry-After (capped), else a longer
        // exponential ladder than transient errors.
        const delay =
          status === 429
            ? Math.min(MAX_BACKOFF_MS, retryAfter ?? exp * 4)
            : Math.min(MAX_BACKOFF_MS, exp);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw Object.assign(
    lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "storage operation failed")),
    { attempts: maxAttempts },
  );
}""",
    "withBoundedRetry rate-limit aware",
)

# ── C+D+E. v2 snapshot section (inserted before the live-ops section) ────
V2_SECTION = '''// ---------------------------------------------------------------------------
// SNAPSHOT V2 — Content-Addressed Blobs + Incremental Upload + Recycling
// (Workspace Persistence PRD §§3-4)
// ---------------------------------------------------------------------------

/** Blob key for a file's content hash — dedup across snapshots is free:
 *  identical content (even in different workspaces' snapshots of the same
 *  key) stores exactly one blob. */
export function blobKeyFor(workspaceKey: string, sha256: string): string {
  return `workspaces/${sanitizeWorkspaceKey(workspaceKey)}/blobs/${sha256.slice(0, 2)}/${sha256}`;
}

/** DETERMINISTIC CONTENT HASH of a workspace: sorted (path, sha256) pairs —
 *  mtimes are deliberately EXCLUDED (touching a file must not mint a new
 *  snapshot; only content changes do). This is what makes the no-op dedup
 *  actually fire — the v1 archive hash could never match because gzip
 *  embeds the current time in its header. */
export function computeWorkspaceContentSha(files: Array<{ path: string; sha256?: string }>): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const canon = sorted.map((f) => `${f.path}\\u0000${f.sha256 ?? ""}`).join("\\n");
  return computeSha256Hex(canon);
}

/** Per-workspace push lock: exactly ONE active snapshot commit per
 *  workspace at a time. Manual (push_workspace), periodic and post-job
 *  pushes all funnel through here; a queued second push runs after the
 *  first and its own no-op check (content hash unchanged → zero uploads).
 *  GC and restore share the same lock — destructive cleanup never runs
 *  concurrently with an upload or restoration (PRD §4.3). */
const pushLocks = new Map<string, Promise<unknown>>();

export async function withWorkspacePushLock<T>(workspaceKey: string, fn: () => Promise<T>): Promise<T> {
  const key = sanitizeWorkspaceKey(workspaceKey);
  const prev = pushLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  pushLocks.set(
    key,
    run.catch(() => undefined),
  );
  try {
    return await run;
  } finally {
    // Only clear when we are the tail (a newer waiter may have chained).
    void run.finally(() => {
      if (pushLocks.get(key) === run || pushLocks.get(key) === undefined) {
        pushLocks.delete(key);
      }
    });
  }
}

/** V2 manifest — the complete logical snapshot is the manifest's file list;
 *  file CONTENT lives in content-addressed blobs, so unchanged files are
 *  referenced, never re-uploaded. */
export interface WorkspaceBackupManifestV2 {
  version: 2;
  layout: "blobs-v2";
  snapshotId: string;
  workspaceKey: string;
  sandboxId: string | null;
  createdAt: number;
  contentSha256: string;
  fileCount: number;
  totalBytes: number;
  trigger: BackupTrigger;
  files: WorkspaceFileEntry[];
}

export interface LatestBackupPointerV2 extends LatestBackupPointer {
  version: 2;
  layout: "blobs-v2";
  contentSha256: string;
}

/**
 * INCREMENTAL VERIFIED SNAPSHOT (v2 — the path `backupSandboxWorkspace`
 * uses). Sequence:
 *   1. read latest pointer (+ ownership-lease guard, same as v1);
 *   2. NO-OP: pointer.contentSha256 === new content hash → return
 *      immediately, ZERO uploads (an unchanged workspace never mints a
 *      new snapshot — the old dedup could never fire because gzip
 *      embedded the wall clock);
 *   3. diff against the previous manifest → changed/new files only;
 *   4. upload only those blobs, in bounded batches (48 objects / 18MB raw
 *      per commit) — content-addressed, so re-push after a failed commit
 *      is idempotent;
 *   5. ONE final commit: manifest + latest.json pointer (atomic
 *      activation — the pointer can never reference a missing blob);
 *   6. read back + verify the stored manifest.
 */
export async function createIncrementalVerifiedSnapshot(opts: {
  adapter: WorkspaceBackupStorageAdapter;
  workspaceKey: string;
  sandboxId: string | null;
  /** Every file, each with a sha256 (required for v2). */
  files: WorkspaceFileEntry[];
  /** Reads one workspace file's bytes (used ONLY for changed files). */
  readWorkspaceFile: (relPath: string) => Promise<Uint8Array>;
  trigger: BackupTrigger;
  snapshotId?: string;
  now?: number;
  retryDelayMs?: number;
  owner?: { sandboxId: string; heartbeatAt: number };
  enforceOwnership?: boolean;
}): Promise<BackupCommitResult> {
  const fail = (error: string, attempts = 0): BackupCommitResult => ({
    ok: false,
    configured: true,
    backend: opts.adapter.backendName,
    snapshotId: null,
    archiveSha256: null,
    byteLength: 0,
    fileCount: 0,
    attempts,
    error,
  });

  const sanitized: WorkspaceFileEntry[] = [];
  for (const f of opts.files) {
    const check = validateArchiveMemberPath(f.path);
    if (!check.valid) return fail(`Unsafe workspace file path rejected (${f.path}): ${check.reason}`);
    if (typeof f.sha256 !== "string" || f.sha256.length !== 64) {
      return fail(`Incremental snapshot requires a sha256 for every file (missing: ${f.path}).`);
    }
    sanitized.push({ ...f, path: check.normalized });
  }

  const now = opts.now ?? Date.now();
  const safeWorkspace = sanitizeWorkspaceKey(opts.workspaceKey);
  const contentSha256 = computeWorkspaceContentSha(sanitized);
  const snapshotId = opts.snapshotId ?? `snap_${now}_${contentSha256.slice(0, 8)}`;
  const latestKey = `workspaces/${safeWorkspace}/latest.json`;
  const manifestKey = `workspaces/${safeWorkspace}/snapshots/${snapshotId}/manifest.json`;
  let totalAttempts = 0;

  try {
    // 1. previous pointer
    let previousSnapshotId: string | null = null;
    let previousContentSha: string | null = null;
    try {
      const ptrRes = await withBoundedRetry(() => opts.adapter.getObject(latestKey), {
        maxAttempts: 3,
        baseDelayMs: opts.retryDelayMs ?? 150,
      });
      totalAttempts += ptrRes.attempts;
      if (ptrRes.result) {
        const prevPtr = JSON.parse(new TextDecoder().decode(ptrRes.result)) as Partial<
          LatestBackupPointer & LatestBackupPointerV2
        >;
        if (typeof prevPtr.snapshotId === "string" && prevPtr.snapshotId !== snapshotId) {
          previousSnapshotId = prevPtr.snapshotId;
        }
        previousContentSha =
          (prevPtr as Partial<LatestBackupPointerV2>).contentSha256 ??
          (typeof prevPtr.archiveSha256 === "string" ? prevPtr.archiveSha256 : null);
        // Ownership lease (same contract as v1).
        if (opts.owner && opts.enforceOwnership && prevPtr.ownerSandboxId
            && prevPtr.ownerSandboxId !== opts.owner.sandboxId
            && typeof prevPtr.ownerHeartbeatAt === "number") {
          if (now - prevPtr.ownerHeartbeatAt < workspaceLeaseMs()) {
            return fail(
              `Ownership conflict: workspace is owned by sandbox ${prevPtr.ownerSandboxId} (fresh lease); refusing to activate an outdated snapshot.`,
            );
          }
        }
      }
    } catch {
      // No valid prior pointer → first snapshot (full blob upload below).
    }

    // 2. NO-OP: content identical to the active snapshot → nothing uploads,
    //    no new snapshot directory, the pointer stays exactly as it is.
    if (previousSnapshotId && previousContentSha === contentSha256) {
      return {
        ok: true,
        configured: true,
        backend: opts.adapter.backendName,
        snapshotId: previousSnapshotId,
        archiveSha256: contentSha256,
        byteLength: sanitized.reduce((n, f) => n + f.size, 0),
        fileCount: sanitized.length,
        attempts: totalAttempts,
        noOp: true,
      };
    }

    // 3. diff against the previous manifest (missing/unreadable previous
    //    manifest — e.g. a v1 pointer — degrades to uploading everything).
    const prevByPath = new Map<string, string>();
    if (previousSnapshotId) {
      try {
        const prevManRes = await withBoundedRetry(
          () =>
            opts.adapter.getObject(
              `workspaces/${safeWorkspace}/snapshots/${previousSnapshotId}/manifest.json`,
            ),
          { maxAttempts: 2, baseDelayMs: opts.retryDelayMs ?? 150 },
        );
        totalAttempts += prevManRes.attempts;
        if (prevManRes.result) {
          const prevMan = JSON.parse(new TextDecoder().decode(prevManRes.result)) as Partial<
            WorkspaceBackupManifest & WorkspaceBackupManifestV2
          >;
          if (Array.isArray(prevMan.files)) {
            for (const f of prevMan.files) {
              if (typeof f?.path === "string" && typeof f?.sha256 === "string") {
                prevByPath.set(f.path, f.sha256);
              }
            }
          }
        }
      } catch {
        // fall through — upload everything
      }
    }
    const changed = sanitized.filter((f) => prevByPath.get(f.path) !== f.sha256);
    const totalBytes = sanitized.reduce((n, f) => n + f.size, 0);

    // 4. upload ONLY changed blobs, in bounded batches.
    const batch = (
      opts.adapter as {
        commitObjects?: (files: Array<{ key: string; data: Uint8Array }>) => Promise<void>;
      }
    ).commitObjects;
    let uploadedBytes = 0;
    let pending: Array<{ key: string; data: Uint8Array }> = [];
    const flush = async () => {
      if (pending.length === 0) return;
      const chunk = pending;
      pending = [];
      const up = await withBoundedRetry(
        () => (batch ? batch.call(opts.adapter, chunk) : Promise.all(chunk.map((c) => opts.adapter.putObject(c.key, c.data, "application/octet-stream"))).then(() => undefined)),
        { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
      );
      totalAttempts += up.attempts;
    };
    for (const f of changed) {
      if (f.size === 0) continue; // empty files live only in the manifest
      const bytes = await opts.readWorkspaceFile(f.path);
      uploadedBytes += bytes.byteLength;
      pending.push({ key: blobKeyFor(safeWorkspace, f.sha256!), data: bytes });
      if (pending.length >= 48 || uploadedBytes >= 18 * 1024 * 1024) {
        await flush();
        uploadedBytes = 0;
      }
    }
    await flush();

    // 5. final commit: manifest + pointer (atomic activation).
    const manifest: WorkspaceBackupManifestV2 = {
      version: 2,
      layout: "blobs-v2",
      snapshotId,
      workspaceKey: safeWorkspace,
      sandboxId: opts.sandboxId,
      createdAt: now,
      contentSha256,
      fileCount: sanitized.length,
      totalBytes,
      trigger: opts.trigger,
      files: sanitized,
    };
    const pointer: LatestBackupPointerV2 = {
      version: 2,
      layout: "blobs-v2",
      contentSha256,
      workspaceKey: safeWorkspace,
      snapshotId,
      // archiveSha256 mirrors the content hash so v1 status readers work.
      archiveSha256: contentSha256,
      byteLength: totalBytes,
      fileCount: sanitized.length,
      updatedAt: now,
      previousSnapshotId,
      ...(opts.owner
        ? { ownerSandboxId: opts.owner.sandboxId, ownerHeartbeatAt: opts.owner.heartbeatAt }
        : {}),
    };
    const finalFiles: Array<{ key: string; data: Uint8Array }> = [
      { key: manifestKey, data: new TextEncoder().encode(JSON.stringify(manifest)) },
      { key: latestKey, data: new TextEncoder().encode(JSON.stringify(pointer)) },
    ];
    const ptrUp = await withBoundedRetry(
      () =>
        batch
          ? batch.call(opts.adapter, finalFiles)
          : Promise.all(finalFiles.map((c) => opts.adapter.putObject(c.key, c.data, "application/json"))).then(() => undefined),
      { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
    );
    totalAttempts += ptrUp.attempts;

    // 6. verify the stored manifest.
    const readBack = await opts.adapter.getObject(manifestKey);
    if (!readBack) throw new Error("Backup verification failed: manifest not readable after upload.");
    const parsedMan = JSON.parse(new TextDecoder().decode(readBack)) as Partial<WorkspaceBackupManifestV2>;
    if (parsedMan.contentSha256 !== contentSha256 || parsedMan.fileCount !== sanitized.length) {
      throw new Error("Backup verification failed: uploaded manifest integrity mismatch.");
    }

    return {
      ok: true,
      configured: true,
      backend: opts.adapter.backendName,
      snapshotId,
      archiveSha256: contentSha256,
      byteLength: totalBytes,
      fileCount: sanitized.length,
      attempts: totalAttempts,
      ...(changed.length === 0 && previousSnapshotId ? {} : {}),
    };
  } catch (err) {
    const errAttempts =
      typeof (err as { attempts?: number })?.attempts === "number"
        ? (err as { attempts: number }).attempts
        : 1;
    return fail(err instanceof Error ? err.message : String(err), totalAttempts + errAttempts);
  }
}

// ---------------------------------------------------------------------------
// Snapshot Retention + Garbage Collection (Workspace Persistence PRD §4)
// ---------------------------------------------------------------------------

export interface SnapshotRetentionPolicy {
  /** Always-retain: active snapshot + the N most recent (default 10). */
  keepRecent: number;
  /** Keep the newest snapshot of each of the last N days (recovery). */
  keepDailyDays: number;
  /** Max manifests scanned per GC pass (bounded work per tick). */
  maxManifests: number;
  /** Max blob keys scanned per GC pass. */
  maxBlobScan: number;
}

export function snapshotRetentionPolicy(): SnapshotRetentionPolicy {
  return {
    keepRecent: positiveEnvInt("ONYX_SNAPSHOT_KEEP_RECENT", 10),
    keepDailyDays: positiveEnvInt("ONYX_SNAPSHOT_KEEP_DAILY_DAYS", 7),
    maxManifests: positiveEnvInt("ONYX_SNAPSHOT_GC_MAX_MANIFESTS", 40),
    maxBlobScan: positiveEnvInt("ONYX_SNAPSHOT_GC_MAX_BLOBS", 1000),
  };
}

function positiveEnvInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export interface SnapshotGcResult {
  ok: boolean;
  supported: boolean;
  deletedSnapshots: string[];
  deletedBlobs: number;
  retained: string[];
  error?: string;
}

/**
 * Reference-aware snapshot recycling (PRD §4.2): NEVER deletes the active
 * snapshot, a snapshot still being uploaded (its pointer isn't promoted
 * yet, so it simply isn't in the listing), or content shared via blob
 * dedup with a retained snapshot (blob GC unions the hashes of every
 * RETAINED manifest first). Runs under the workspace push lock — never
 * concurrent with an upload or restoration.
 */
export async function pruneWorkspaceSnapshots(
  adapter: WorkspaceBackupStorageAdapter | null,
  workspaceKey: string,
  opts?: { policy?: SnapshotRetentionPolicy; now?: number },
): Promise<SnapshotGcResult> {
  if (!adapter) return { ok: false, supported: false, deletedSnapshots: [], deletedBlobs: 0, retained: [], error: "not configured" };
  if (!adapter.listKeys || !adapter.deleteObjects) {
    return { ok: false, supported: false, deletedSnapshots: [], deletedBlobs: 0, retained: [], error: "backend cannot list or delete" };
  }
  const policy = opts?.policy ?? snapshotRetentionPolicy();
  const now = opts?.now ?? Date.now();
  const safeWorkspace = sanitizeWorkspaceKey(workspaceKey);
  return await withWorkspacePushLock(workspaceKey, async () => {
    try {
      // Active pointer = always retained.
      const latestKey = `workspaces/${safeWorkspace}/latest.json`;
      const activeRaw = await adapter.getObject!(latestKey).catch(() => null);
      let activeId: string | null = null;
      if (activeRaw) {
        try {
          const ptr = JSON.parse(new TextDecoder().decode(activeRaw)) as Partial<LatestBackupPointer>;
          if (typeof ptr.snapshotId === "string") activeId = ptr.snapshotId;
        } catch {
          return { ok: false, supported: true, deletedSnapshots: [], deletedBlobs: 0, retained: [], error: "active pointer unreadable — GC aborted (fail-safe)" };
        }
      }

      // Enumerate snapshot manifests (bounded).
      const snapPrefix = `workspaces/${safeWorkspace}/snapshots/`;
      const keys = (await adapter.listKeys!(snapPrefix, policy.maxManifests * 2)) ?? [];
      const bySnap = new Map<string, { manifestKey: string; archiveKey?: string }>();
      for (const k of keys) {
        const rest = k.slice(snapPrefix.length);
        const snapId = rest.split("/")[0];
        if (!snapId) continue;
        const entry = bySnap.get(snapId) ?? { manifestKey: `${snapPrefix}${snapId}/manifest.json` };
        if (k.endsWith("/workspace.tar.gz")) entry.archiveKey = k;
        bySnap.set(snapId, entry);
      }
      if (bySnap.size <= policy.keepRecent) {
        return { ok: true, supported: true, deletedSnapshots: [], deletedBlobs: 0, retained: [...bySnap.keys()] };
      }

      // Read every manifest (fail-safe: an UNREADABLE manifest aborts the
      // pass — never delete snapshots we could not inspect).
      interface SnapInfo { id: string; createdAt: number; shas: Set<string>; keys: string[] }
      const infos: SnapInfo[] = [];
      for (const [id, entry] of [...bySnap.entries()].slice(0, policy.maxManifests)) {
        const raw = await adapter.getObject!(entry.manifestKey).catch(() => null);
        if (!raw) {
          return { ok: false, supported: true, deletedSnapshots: [], deletedBlobs: 0, retained: [], error: `manifest unreadable for ${id} — GC aborted (fail-safe)` };
        }
        try {
          const man = JSON.parse(new TextDecoder().decode(raw)) as Partial<
            WorkspaceBackupManifest & WorkspaceBackupManifestV2
          >;
          const shas = new Set<string>();
          if (Array.isArray(man.files)) {
            for (const f of man.files) if (typeof f?.sha256 === "string") shas.add(f.sha256);
          }
          const delKeys = [entry.manifestKey];
          if (entry.archiveKey) delKeys.push(entry.archiveKey);
          infos.push({
            id,
            createdAt: typeof man.createdAt === "number" ? man.createdAt : 0,
            shas,
            keys: delKeys,
          });
        } catch {
          return { ok: false, supported: true, deletedSnapshots: [], deletedBlobs: 0, retained: [], error: `manifest corrupt for ${id} — GC aborted (fail-safe)` };
        }
      }

      // Retention: active + N most recent + newest-per-day for the last
      // keepDailyDays days (UTC).
      infos.sort((a, b) => b.createdAt - a.createdAt);
      const retained = new Set<string>(activeId ? [activeId] : []);
      for (const info of infos) {
        if (retained.size >= policy.keepRecent + (activeId ? 1 : 0)) break;
        retained.add(info.id);
      }
      const seenDay = new Set<string>();
      for (const info of infos) {
        const day = new Date(info.createdAt).toISOString().slice(0, 10);
        const ageDays = (now - info.createdAt) / 86_400_000;
        if (ageDays <= policy.keepDailyDays && !seenDay.has(day)) {
          seenDay.add(day);
          retained.add(info.id);
        }
      }

      // Delete non-retained snapshots.
      const doomed = infos.filter((i) => !retained.has(i.id));
      for (const d of doomed) await adapter.deleteObjects!(d.keys);

      // Blob GC: union of hashes referenced by RETAINED manifests, then
      // delete unreferenced blobs (bounded scan).
      let deletedBlobs = 0;
      const blobPrefix = `workspaces/${safeWorkspace}/blobs/`;
      const blobKeys = (await adapter.listKeys!(blobPrefix, policy.maxBlobScan)) ?? [];
      if (blobKeys.length > 0) {
        const referenced = new Set<string>();
        for (const info of infos) {
          if (!retained.has(info.id)) continue;
          for (const sha of info.shas) referenced.add(blobKeyFor(safeWorkspace, sha));
        }
        const orphaned = blobKeys.filter((k) => !referenced.has(k));
        if (orphaned.length > 0) {
          await adapter.deleteObjects!(orphaned);
          deletedBlobs = orphaned.length;
        }
      }
      return { ok: true, supported: true, deletedSnapshots: doomed.map((d) => d.id), deletedBlobs, retained: [...retained] };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        deletedSnapshots: [],
        deletedBlobs: 0,
        retained: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

/** Throttled GC trigger (in-memory per workspace key; default 1h). Fire
 *  from the periodic checkpoint loop and after successful manual pushes —
 *  it no-ops when not due, so the push path stays fast. */
const lastGcAt = new Map<string, number>();

export function scheduleSnapshotGcIfDue(
  adapter: WorkspaceBackupStorageAdapter | null,
  workspaceKey: string,
): void {
  if (!adapter || !adapter.listKeys || !adapter.deleteObjects) return;
  const key = sanitizeWorkspaceKey(workspaceKey);
  const interval = Math.max(60_000, positiveEnvInt("ONYX_SNAPSHOT_GC_INTERVAL_MS", 3_600_000));
  const now = Date.now();
  const last = lastGcAt.get(key) ?? 0;
  if (now - last < interval) return;
  lastGcAt.set(key, now);
  void pruneWorkspaceSnapshots(adapter, key)
    .then((r) => {
      if (r.ok && (r.deletedSnapshots.length > 0 || r.deletedBlobs > 0)) {
        console.log(
          `[workspace-gc] pruned ${r.deletedSnapshots.length} snapshot(s), ${r.deletedBlobs} blob(s) for ${key}`,
        );
      }
    })
    .catch(() => undefined);
}

'''
sub(
    """// ---------------------------------------------------------------------------
// Live E2B Sandbox Backup & Restoration Operations
// ---------------------------------------------------------------------------""",
    V2_SECTION + """// ---------------------------------------------------------------------------
// Live E2B Sandbox Backup & Restoration Operations
// ---------------------------------------------------------------------------""",
    "v2 snapshot + GC section inserted",
)

open(P, "w").write(s)
print("PATCH A PART 1 COMPLETE")
