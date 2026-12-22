/**
 * SNAPSHOT FUSION (PRD §5.4) — combine multiple snapshots into one NEW
 * snapshot. Unique files merge; duplicate paths are compared by content:
 * identical copies auto-merge, conflicting versions NEVER silently
 * overwrite — they surface as conflicts with explicit resolution
 * (per-path choice of source snapshot). The originals are always
 * preserved; the fused state becomes a new "fusion" snapshot.
 */

import type { SnapshotFileMeta, SnapshotKind } from "./types";

export type ConflictPolicy =
  | "identical" // auto-merge only identical files; conflicts stay unresolved (default)
  | "manual" // resolve via `resolutions` map (path → source snapshot id)
  | "latest" // prefer the newest source snapshot per conflicted path
  | "fail"; // any conflict aborts the fusion

export interface FusionSource {
  snapshotId: string;
  name: string;
  createdAt: number;
  manifest: SnapshotFileMeta[];
}

export interface FusionVersion {
  snapshotId: string;
  snapshotName: string;
  sha256: string;
  size: number;
  createdAt: number;
}

export interface FusionConflict {
  path: string;
  versions: FusionVersion[];
}

export interface FusionCandidate {
  path: string;
  size: number;
  sha256: string;
  binary: boolean;
}

export interface FusionPlan {
  sources: { snapshotId: string; name: string }[];
  mergedFiles: number;
  identicalDuplicates: number;
  conflicts: FusionConflict[];
  unresolved: string[];
  aborted: boolean;
  abortReason?: string;
  /** The final merged file set (paths WITHOUT unresolved conflicts). */
  merged: Map<string, FusionCandidate>;
}

export interface FuseSnapshotsInput {
  sources: FusionSource[];
  policy: ConflictPolicy;
  /** policy "manual": path → snapshotId whose version wins. */
  resolutions?: Record<string, string>;
}

export function planFusion(input: FuseSnapshotsInput): FusionPlan {
  const merged = new Map<string, FusionCandidate>();
  if (input.sources.length === 0) {
    return {
      sources: [],
      mergedFiles: 0,
      identicalDuplicates: 0,
      conflicts: [],
      unresolved: [],
      aborted: true,
      abortReason: "no sources given",
      merged,
    };
  }
  const sources = [...input.sources].sort((a, b) => a.createdAt - b.createdAt);
  const sourceIds = new Set(sources.map((s) => s.snapshotId));

  // Pass 1: collect every version of every path.
  const versionsByPath = new Map<string, { versions: FusionVersion[]; meta: SnapshotFileMeta }>();
  for (const source of sources) {
    for (const meta of source.manifest) {
      const entry = versionsByPath.get(meta.path);
      const version: FusionVersion = {
        snapshotId: source.snapshotId,
        snapshotName: source.name,
        sha256: meta.sha256,
        size: meta.size,
        createdAt: source.createdAt,
      };
      if (!entry) {
        versionsByPath.set(meta.path, { versions: [version], meta });
      } else {
        entry.versions.push(version);
      }
    }
  }

  // Pass 2: merge — identical duplicates auto-merge; distinct contents are
  // conflicts handled by the policy. NOTHING is ever silently overwritten.
  let identicalDuplicates = 0;
  const conflicts: FusionConflict[] = [];
  const unresolved: string[] = [];
  for (const [path, { versions, meta }] of versionsByPath) {
    const distinct = new Map(versions.map((v) => [`${v.sha256}:${v.size}`, v]));
    if (distinct.size === 1) {
      if (versions.length > 1) identicalDuplicates += 1;
      merged.set(path, { path, size: meta.size, sha256: meta.sha256, binary: meta.binary });
      continue;
    }
    conflicts.push({ path, versions });
    if (input.policy === "fail") {
      return {
        sources: sources.map((s) => ({ snapshotId: s.snapshotId, name: s.name })),
        mergedFiles: merged.size,
        identicalDuplicates,
        conflicts,
        unresolved: [path],
        aborted: true,
        abortReason: `conflict on ${path} with policy "fail" — no fused snapshot was created`,
        merged,
      };
    }
    if (input.policy === "manual") {
      const chosen = input.resolutions?.[path];
      if (!chosen || !sourceIds.has(chosen)) {
        unresolved.push(path); // keep the OLDEST version in `merged`; never guess
        const oldest = versions[0]!;
        merged.set(path, { path, size: oldest.size, sha256: oldest.sha256, binary: meta.binary });
        continue;
      }
      const v = versions.find((x) => x.snapshotId === chosen)!;
      merged.set(path, { path, size: v.size, sha256: v.sha256, binary: meta.binary });
      continue;
    }
    if (input.policy === "latest") {
      const newest = [...versions].sort((a, b) => b.createdAt - a.createdAt)[0]!;
      merged.set(path, { path, size: newest.size, sha256: newest.sha256, binary: meta.binary });
      continue;
    }
    // "identical": the conflict stays UNRESOLVED — keep the oldest version,
    // flag the path, and never claim a clean merge.
    unresolved.push(path);
    const oldest = versions[0]!;
    merged.set(path, { path, size: oldest.size, sha256: oldest.sha256, binary: meta.binary });
  }

  return {
    sources: sources.map((s) => ({ snapshotId: s.snapshotId, name: s.name })),
    mergedFiles: merged.size,
    identicalDuplicates,
    conflicts,
    unresolved: [...new Set(unresolved)],
    aborted: false,
    merged,
  };
}

export function fusionKind(): SnapshotKind {
  return "fusion";
}
