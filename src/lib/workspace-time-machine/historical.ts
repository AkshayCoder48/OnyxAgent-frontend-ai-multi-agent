/**
 * HISTORICAL FILE INSPECTION (PRD §5.5) — subtools that operate on the
 * SELECTED SNAPSHOT's storage (OPFS under users/<uid>/snapshots/<id>/…),
 * never on the active workspace: list the snapshot's filesystem, inspect
 * directories, read individual historical files, compare two historical
 * files (across snapshots or within one).
 */

import { getSnapshot } from "./service";
import { snapshotOpfsDir, type SnapshotFileMeta } from "./types";
import { diffLines } from "./diff";

export interface SnapshotFileNode {
  path: string;
  size: number;
  binary: boolean;
}

/** The snapshot's filesystem as a flat listing (manifest order, capped). */
export function listSnapshotFiles(row: { manifest: SnapshotFileMeta[] }, opts: { dir?: string; limit?: number } = {}): SnapshotFileNode[] {
  const limit = opts.limit ?? 500;
  const dir = opts.dir?.replace(/\/+$/, "");
  return row.manifest
    .filter((m) => (dir ? m.path === dir || m.path.startsWith(`${dir}/`) : true))
    .slice(0, limit)
    .map((m) => ({ path: m.path, size: m.size, binary: m.binary }));
}

/** Directory summary of a snapshot filesystem. */
export function snapshotDirectories(row: { manifest: SnapshotFileMeta[] }): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of row.manifest) {
    const i = m.path.lastIndexOf("/");
    if (i > 0) {
      const dir = m.path.slice(0, i);
      out.set(dir, (out.get(dir) ?? 0) + 1);
    }
  }
  return out;
}

/** Read one historical file (from the SNAPSHOT, not the workspace). */
export async function readHistoricalFile(
  userId: string,
  snapshotId: string,
  path: string,
  opts: { maxBytes?: number } = {},
): Promise<{ path: string; truncated: boolean; content: string }> {
  const row = await getSnapshot(userId, snapshotId);
  if (!row) throw new Error(`snapshot not found: ${snapshotId}`);
  const meta = row.manifest.find((m) => m.path === path);
  if (!meta) throw new Error(`file not in snapshot ${snapshotId}: ${path}`);
  const { readFile } = await import("@/lib/storage/opfs");
  const blob = await readFile(`${snapshotOpfsDir(userId, snapshotId)}/${path}`);
  const max = opts.maxBytes ?? 128 * 1024;
  const buf = await blob.slice(0, max).arrayBuffer();
  return {
    path,
    truncated: blob.size > max,
    content: new TextDecoder("utf-8", { fatal: false }).decode(buf),
  };
}

/** Compare a historical file against the workspace's CURRENT version. */
export async function compareHistoricalFile(
  userId: string,
  snapshotId: string,
  path: string,
  currentContent: string,
): Promise<{ path: string; presentInSnapshot: boolean; identical: boolean; lines?: ReturnType<typeof diffLines> }> {
  const row = await getSnapshot(userId, snapshotId);
  if (!row) throw new Error(`snapshot not found: ${snapshotId}`);
  const meta = row.manifest.find((m) => m.path === path);
  if (!meta) return { path, presentInSnapshot: false, identical: false };
  const historical = await readHistoricalFile(userId, snapshotId, path);
  if (historical.content === currentContent) {
    return { path, presentInSnapshot: true, identical: true };
  }
  return { path, presentInSnapshot: true, identical: false, lines: diffLines(historical.content, currentContent) };
}

/** Snapshot metadata summary (PRD §5.5 "inspecting snapshot metadata"). */
export function snapshotMetadata(row: {
  id: string; name: string; description: string; kind: string; created_at: number;
  file_count: number; total_bytes: number; partial: boolean; integrity: { status: string; verifiedAt: string | null; filesChecked: number; mismatches: string[] };
}) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    kind: row.kind,
    createdAt: new Date(row.created_at).toISOString(),
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    partial: row.partial,
    integrity: row.integrity,
  };
}
