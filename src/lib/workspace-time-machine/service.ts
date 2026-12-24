/**
 * TIME MACHINE SERVICE (PRD §5.1, §5.6, §5.7) — create/list/get/delete
 * snapshots, verify integrity, restore (with an automatic recovery point
 * before any destructive restoration).
 *
 * Snapshot creation pulls the workspace through the sandbox `backup_files`
 * API (base64, binary-safe), stores the blobs under OPFS
 * `users/<uid>/snapshots/<id>/…`, and records a per-file sha256 manifest.
 * Caps (file count / total bytes) make the snapshot PARTIAL — flagged, never
 * hidden. Integrity is RE-VERIFIED by re-hashing stored files against the
 * manifest: a snapshot is only "verified" when every file checked out.
 */

import { db, type WorkspaceSnapshotRow } from "@/lib/db";
import { writeFile, removeDir } from "@/lib/storage/opfs";
import { chatSandboxForCtx } from "@/lib/workspace/sandbox-rotation";
import {
  MAX_SNAPSHOT_FILES,
  MAX_SNAPSHOT_TOTAL_BYTES,
  b64ToBytes,
  sha256Bytes,
  snapshotOpfsDir,
  type SnapshotFileMeta,
  type SnapshotIntegrity,
  type SnapshotKind,
  type SnapshotListEntry,
} from "./types";

export interface CreateSnapshotInput {
  userId: string;
  conversationId?: string | null;
  name?: string;
  description?: string;
  kind: SnapshotKind;
}

export interface CreateSnapshotResult {
  row: WorkspaceSnapshotRow;
  skipped: string[];
}

function newSnapshotId(): string {
  return `wsnap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Split a workspace path into (dirname, basename) for the OPFS write. */
function splitRelPath(absPath: string): { dir: string; base: string } | null {
  let rel = absPath.replace(/^\/home\/user\/?/, "");
  if (!rel || rel.startsWith("..")) return null;
  const i = rel.lastIndexOf("/");
  if (i < 0) return { dir: "", base: rel };
  return { dir: rel.slice(0, i), base: rel.slice(i + 1) };
}

export async function createSnapshot(
  input: CreateSnapshotInput,
  ctx?: Parameters<typeof chatSandboxForCtx>[0],
): Promise<CreateSnapshotResult> {
  const sbx = ctx ? await chatSandboxForCtx(ctx) : null;
  if (!sbx) throw new Error("sandbox not available — a sandbox API key is required to snapshot the workspace");
  const backup = await sbx.client.backupFiles();
  const files = (backup.files ?? []).slice(0, MAX_SNAPSHOT_FILES);
  const skipped = (backup.files ?? []).slice(MAX_SNAPSHOT_FILES).map((f) => f.path);

  const id = newSnapshotId();
  const root = snapshotOpfsDir(input.userId, id);
  const manifest: SnapshotFileMeta[] = [];
  let total = 0;
  let partial = false;
  let partialReason: string | undefined;
  for (const f of files) {
    const split = splitRelPath(f.path);
    if (!split) continue;
    const bytes = b64ToBytes(f.content);
    if (total + bytes.length > MAX_SNAPSHOT_TOTAL_BYTES) {
      partial = true;
      partialReason = `total size cap (${MAX_SNAPSHOT_TOTAL_BYTES / 1024 / 1024}MB) reached`;
      skipped.push(f.path);
      continue;
    }
    const sha = await sha256Bytes(bytes);
    // OPFS write: dirname under the snapshot root, basename as filename.
    await writeFile(input.userId, `snapshots/${id}${split.dir ? "/" + split.dir : ""}`, split.base, new Blob([bytes.buffer as ArrayBuffer]));
    total += bytes.length;
    manifest.push({
      path: split.dir ? `${split.dir}/${split.base}` : split.base,
      size: bytes.length,
      sha256: sha,
      binary: looksBinary(split.base, bytes),
    });
  }
  if (files.length >= MAX_SNAPSHOT_FILES) {
    partial = true;
    partialReason = partialReason ?? `file count cap (${MAX_SNAPSHOT_FILES}) reached`;
  }
  const now = Date.now();
  const row: WorkspaceSnapshotRow = {
    id,
    user_id: input.userId,
    conversation_id: input.conversationId ?? null,
    name: input.name?.trim() || `${input.kind} ${new Date(now).toISOString().slice(0, 19).replace("T", " ")}`,
    description: input.description ?? "",
    kind: input.kind,
    created_at: now,
    file_count: manifest.length,
    total_bytes: total,
    partial,
    partial_reason: partialReason,
    manifest,
    integrity: { status: "unverified", verifiedAt: null, filesChecked: 0, mismatches: [] },
  };
  await db.workspace_snapshots.put(row);
  return { row, skipped };
}

function looksBinary(name: string, bytes: Uint8Array): boolean {
  if (/\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf|zip|gz|tar|wasm|db|sqlite)$/i.test(name)) return true;
  const probe = bytes.slice(0, 1024);
  let zeros = 0;
  for (const b of probe) if (b === 0) zeros += 1;
  return probe.length > 0 && zeros / probe.length > 0.05;
}

export async function listSnapshots(userId: string): Promise<SnapshotListEntry[]> {
  const rows = await db.workspace_snapshots.where("user_id").equals(userId).toArray();
  return rows
    .sort((a, b) => b.created_at - a.created_at)
    .map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      created_at: r.created_at,
      file_count: r.file_count,
      total_bytes: r.total_bytes,
      partial: r.partial,
      integrity: r.integrity,
      conversation_id: r.conversation_id,
      description: r.description,
    }));
}

export async function getSnapshot(userId: string, id: string): Promise<WorkspaceSnapshotRow | undefined> {
  const row = await db.workspace_snapshots.get(id);
  if (!row || row.user_id !== userId) return undefined;
  return row;
}

export async function deleteSnapshot(userId: string, id: string): Promise<boolean> {
  const row = await getSnapshot(userId, id);
  if (!row) return false;
  try {
    await removeDir(userId, `snapshots/${id}`);
  } catch {
    // OPFS dir may already be gone — the Dexie row is the source of truth.
  }
  await db.workspace_snapshots.delete(id);
  return true;
}

// ---------------------------------------------------------------------------
// Integrity (PRD §5.7) — re-hash the STORED files against the manifest.
// ---------------------------------------------------------------------------

/** Read a stored snapshot file as bytes. Injected for tests. */
export type SnapshotBlobReader = (userId: string, snapshotId: string, path: string) => Promise<Uint8Array>;

export async function verifySnapshotIntegrity(
  row: WorkspaceSnapshotRow,
  readBlob: SnapshotBlobReader,
): Promise<SnapshotIntegrity> {
  const mismatches: string[] = [];
  let checked = 0;
  for (const meta of row.manifest) {
    try {
      const bytes = await readBlob(row.user_id, row.id, meta.path);
      const sha = await sha256Bytes(bytes);
      if (sha !== meta.sha256 || bytes.length !== meta.size) {
        mismatches.push(`${meta.path} (hash/size mismatch)`);
      }
      checked += 1;
    } catch {
      mismatches.push(`${meta.path} (unreadable)`);
    }
  }
  const status: SnapshotIntegrity["status"] =
    mismatches.length === 0 && checked === row.manifest.length && row.manifest.length > 0 && !row.partial
      ? "verified"
      : checked === 0 && row.manifest.length === 0
        ? "partial"
        : mismatches.length > 0
          ? "mismatch"
          : row.partial || checked < row.manifest.length
            ? "partial"
            : "verified";
  const integrity: SnapshotIntegrity = {
    status,
    verifiedAt: new Date().toISOString(),
    filesChecked: checked,
    mismatches,
  };
  await db.workspace_snapshots.update(row.id, { integrity });
  return integrity;
}

// ---------------------------------------------------------------------------
// Restore (PRD §5.6) — recovery point FIRST, then restore files back.
// ---------------------------------------------------------------------------

export interface RestoreInput {
  userId: string;
  snapshotId: string;
  mode: "workspace" | "files" | "dirs";
  /** files mode: exact paths. dirs mode: directory prefixes. */
  paths: string[];
  description?: string;
}

export interface RestoreResult {
  recoveryPointId: string | null;
  restored: string[];
  skipped: string[];
  integrityBeforeRestore: SnapshotIntegrity;
}

export async function restoreSnapshot(
  input: RestoreInput,
  ctx?: Parameters<typeof chatSandboxForCtx>[0],
): Promise<RestoreResult> {
  const row = await getSnapshot(input.userId, input.snapshotId);
  if (!row) throw new Error(`snapshot not found: ${input.snapshotId}`);
  // Verify BEFORE restoring — never restore blind (PRD §5.7).
  const { readFile: readOpfs } = await import("@/lib/storage/opfs");
  const readBlob: SnapshotBlobReader = async (uid, sid, path) => {
    const blob = await readOpfs(`${snapshotOpfsDir(uid, sid)}/${path}`);
    return new Uint8Array(await blob.arrayBuffer());
  };
  const integrity = await verifySnapshotIntegrity(row, readBlob);
  if (integrity.status === "mismatch") {
    throw new Error(
      `snapshot integrity check FAILED (${integrity.mismatches.length} mismatched file(s)) — refusing to restore from a corrupted snapshot`,
    );
  }

  // Recovery point for the CURRENT workspace before any destructive write.
  let recoveryPointId: string | null = null;
  const sbx = ctx ? await chatSandboxForCtx(ctx) : null;
  if (!sbx) throw new Error("sandbox not available");
  const recovery = await createSnapshot(
    {
      userId: input.userId,
      conversationId: row.conversation_id,
      name: `recovery point before restoring "${row.name}"`,
      description: `Automatic recovery point (PRD §5.6) — taken before restoring ${row.id}`,
      kind: "failure_recovery",
    },
    ctx,
  );
  recoveryPointId = recovery.row.id;

  const targets = row.manifest.filter((m) => {
    if (input.mode === "workspace") return true;
    if (input.mode === "files") return input.paths.includes(m.path);
    return input.paths.some((d) => m.path === d || m.path.startsWith(`${d}/`));
  });

  const restored: string[] = [];
  const skipped: string[] = [];
  // batchWriteBytes in chunks (≤ ~2MB base64 per round trip).
  const CHUNK = 24;
  for (let i = 0; i < targets.length; i += CHUNK) {
    const batch: Array<{ path: string; base64: string }> = [];
    for (const meta of targets.slice(i, i + CHUNK)) {
      try {
        const blob = await readOpfs(`${snapshotOpfsDir(input.userId, row.id)}/${meta.path}`);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let bin = "";
        for (let j = 0; j < bytes.length; j++) bin += String.fromCharCode(bytes[j] ?? 0);
        batch.push({ path: `home/user/${meta.path}`, base64: btoa(bin) });
        restored.push(meta.path);
      } catch {
        skipped.push(`${meta.path} (unreadable in snapshot storage)`);
      }
    }
    if (batch.length > 0) {
      const res = await sbx.client.batchWriteBytes(batch);
      for (const err of res.errors) skipped.push(`${err.path} (write failed: ${err.error})`);
    }
  }
  return {
    recoveryPointId,
    restored,
    skipped,
    integrityBeforeRestore: integrity,
  };
}

/** Recover a single deleted/overwritten file from a snapshot (§5.6). */
export async function restoreSingleFile(
  userId: string,
  snapshotId: string,
  path: string,
  ctx?: Parameters<typeof chatSandboxForCtx>[0],
): Promise<{ restored: boolean; error?: string }> {
  const result = await restoreSnapshot({ userId, snapshotId, mode: "files", paths: [path] }, ctx);
  return { restored: result.restored.includes(path), error: result.restored.includes(path) ? undefined : "file not in snapshot" };
}

// ---------------------------------------------------------------------------
// Settings-page surface (Snapshots & Blobs tab, 2026-12-23): fusion at the
// service level + orphan-blob GC + blob stats. Mirrors the agent tool's
// materialization path exactly (same manifest shape, same OPFS layout).
// ---------------------------------------------------------------------------

import { planFusion, type ConflictPolicy, type FusionPlan } from "./fusion";
import { readFile, ensurePath, listDir } from "@/lib/storage/opfs";

export interface FuseServiceResult {
  ok: boolean;
  error?: string;
  conflicts?: FusionPlan["conflicts"];
  unresolved?: string[];
  row?: WorkspaceSnapshotRow;
  mergedFiles?: number;
  identicalDuplicates?: number;
}

/** Fuse 2+ snapshots into a NEW "fusion" snapshot (PRD §5.4). Originals are
 *  always preserved; conflicting paths NEVER silently overwrite — they are
 *  returned for explicit resolution (policy "identical") or resolved by the
 *  chosen policy ("latest" / "manual" via resolutions). */
export async function fuseSnapshots(
  input: {
    userId: string;
    snapshotIds: string[];
    policy?: ConflictPolicy;
    resolutions?: Record<string, string>;
    name?: string;
    conversationId?: string | null;
  },
): Promise<FuseServiceResult> {
  const ids = [...new Set(input.snapshotIds)];
  if (ids.length < 2) return { ok: false, error: "Select at least 2 snapshots to fuse." };
  const sources: Array<{
    snapshotId: string;
    name: string;
    createdAt: number;
    manifest: WorkspaceSnapshotRow["manifest"];
  }> = [];
  for (const id of ids) {
    const row = await getSnapshot(input.userId, id);
    if (!row) return { ok: false, error: `snapshot not found: ${id}` };
    sources.push({
      snapshotId: row.id,
      name: row.name,
      createdAt: row.created_at,
      manifest: row.manifest,
    });
  }
  const plan = planFusion({
    sources,
    policy: input.policy ?? "identical",
    resolutions: input.resolutions,
  });
  if (plan.aborted) return { ok: false, error: plan.abortReason ?? "fusion aborted" };
  if (plan.unresolved.length > 0) {
    return {
      ok: false,
      error: `${plan.unresolved.length} conflicting file(s) were NOT merged silently. Re-run with policy "latest" (newest source wins) or resolve per path.`,
      conflicts: plan.conflicts,
      unresolved: plan.unresolved,
    };
  }
  // Materialize: copy each merged file's blob from its winning source.
  const newId = `wsnap_fuse_${Date.now().toString(36)}`;
  const fusedManifest: WorkspaceSnapshotRow["manifest"] = [];
  let totalBytes = 0;
  const sourceById = new Map(sources.map((s) => [s.snapshotId, s]));
  const winnerOf = new Map<string, string>();
  for (const [path, cand] of plan.merged) {
    const src = sources.find((s) => s.manifest.some((m) => m.path === path && m.sha256 === cand.sha256));
    if (src) winnerOf.set(path, src.snapshotId);
  }
  for (const [path, cand] of plan.merged) {
    const src = sourceById.get(winnerOf.get(path) ?? sources[0]!.snapshotId);
    if (!src) continue;
    try {
      const blob = await readFile(`${snapshotOpfsDir(input.userId, src.snapshotId)}/${path}`);
      const parts = path.split("/");
      const base = parts.pop()!;
      const dir = parts.join("/");
      await ensurePath(input.userId, `snapshots/${newId}${dir ? "/" + dir : ""}`);
      await writeFile(input.userId, `snapshots/${newId}${dir ? "/" + dir : ""}`, base, blob);
      fusedManifest.push({ path, size: blob.size, sha256: cand.sha256, binary: cand.binary });
      totalBytes += blob.size;
    } catch {
      // unreadable source blob — reported via partial flag below
    }
  }
  const fusedRow: WorkspaceSnapshotRow = {
    id: newId,
    user_id: input.userId,
    conversation_id: input.conversationId ?? null,
    name: input.name?.trim() || `fusion of ${sources.length} snapshots`,
    description: `Fused from: ${sources.map((s) => s.name).join(", ")}`,
    kind: "fusion",
    created_at: Date.now(),
    file_count: fusedManifest.length,
    total_bytes: totalBytes,
    partial: fusedManifest.length < plan.merged.size,
    partial_reason:
      fusedManifest.length < plan.merged.size
        ? `${plan.merged.size - fusedManifest.length} merged file(s) could not be copied from source snapshots`
        : undefined,
    manifest: fusedManifest,
    integrity: { status: "unverified", verifiedAt: null, filesChecked: 0, mismatches: [] },
  };
  await db.workspace_snapshots.put(fusedRow);
  return {
    ok: true,
    row: fusedRow,
    mergedFiles: fusedManifest.length,
    identicalDuplicates: plan.identicalDuplicates,
  };
}

/** Blob storage stats for the settings tab — snapshot count, total files,
 *  total bytes, and how many OPFS snapshot dirs exist (the raw blob
 *  footprint, including not-yet-GC'd orphans). */
export async function snapshotBlobStats(userId: string): Promise<{
  snapshots: number;
  files: number;
  bytes: number;
  blobDirs: number;
}> {
  const rows = await listSnapshots(userId);
  let dirs: string[] = [];
  try {
    dirs = (await listDir(userId, "snapshots"))
      .filter((e) => e.kind === "directory")
      .map((e) => e.name);
  } catch {
    dirs = [];
  }
  return {
    snapshots: rows.length,
    files: rows.reduce((n, r) => n + r.file_count, 0),
    bytes: rows.reduce((n, r) => n + r.total_bytes, 0),
    blobDirs: dirs.length,
  };
}

/** Delete snapshot dirs in OPFS that have no database row (left behind by
 *  interrupted creates / failed pushes). Returns the removed dir names. */
export async function cleanOrphanBlobs(userId: string): Promise<string[]> {
  const rows = await listSnapshots(userId);
  const live = new Set(rows.map((r) => r.id));
  let dirs: string[] = [];
  try {
    dirs = (await listDir(userId, "snapshots"))
      .filter((e) => e.kind === "directory")
      .map((e) => e.name);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const d of dirs) {
    if (live.has(d)) continue;
    try {
      await removeDir(userId, `snapshots/${d}`);
      removed.push(d);
    } catch {
      /* best-effort per dir */
    }
  }
  return removed;
}
