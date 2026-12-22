/**
 * SNAPSHOT DIFF (PRD §5.2) — changes between any two snapshots: added,
 * modified, deleted, renamed files; size deltas; directory changes; text
 * content differences (LCS line diff); binary change detection. Pure
 * functions over manifests + an injected content reader so the diff engine
 * is fully unit-testable and ALWAYS operates on snapshot data (never the
 * active workspace).
 */

import type { SnapshotFileMeta } from "./types";

export interface FileDiff {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "unchanged";
  sizeBefore: number;
  sizeAfter: number;
  renamedFrom?: string;
  binary: boolean;
  /** Present for modified text files (capped window). */
  lines?: LineDiff;
}

export interface LineDiff {
  added: number;
  removed: number;
  hunks: Array<{ a: number; b: number; lines: Array<{ op: " " | "+" | "-"; text: string }> }>;
}

export interface SnapshotDiff {
  from: string;
  to: string;
  added: FileDiff[];
  modified: FileDiff[];
  deleted: FileDiff[];
  renamed: FileDiff[];
  unchanged: number;
  directories: { added: string[]; removed: string[] };
  totalSizeDelta: number;
}

const MAX_DIFF_LINES = 400;

/** Classic LCS line diff (DP over a capped line window). */
export function diffLines(aText: string, bText: string): LineDiff {
  const a = aText.split("\n");
  const b = bText.split("\n");
  if (a.length > MAX_DIFF_LINES && b.length > MAX_DIFF_LINES) {
    return { added: -1, removed: -1, hunks: [] }; // oversized — caller reports honestly
  }
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const ops: Array<{ op: " " | "+" | "-"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ op: " ", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ op: "-", text: a[i]! });
      i++;
    } else {
      ops.push({ op: "+", text: b[j]! });
      j++;
    }
  }
  while (i < n) ops.push({ op: "-", text: a[i++]! });
  while (j < m) ops.push({ op: "+", text: b[j++]! });

  // Group into hunks: contiguous non-context runs, ≤2 context lines each
  // side, hunk capped at 60 lines.
  const hunks: LineDiff["hunks"] = [];
  let lineA = 1;
  let lineB = 1;
  let current: LineDiff["hunks"][number] | null = null;
  let nonContext = 0;
  const flush = () => {
    if (current && nonContext > 0) hunks.push(current);
    current = null;
    nonContext = 0;
  };
  for (const op of ops) {
    const isChange = op.op !== " ";
    if (isChange) {
      if (!current) current = { a: Math.max(1, lineA - 2), b: Math.max(1, lineB - 2), lines: [] };
      if (current.lines.length < 60) current.lines.push({ op: op.op, text: op.text.slice(0, 200) });
      nonContext++;
    } else if (current && nonContext > 0 && current.lines.length < 60) {
      current.lines.push({ op: " ", text: op.text.slice(0, 200) });
    }
    if (op.op !== "+") lineA++;
    if (op.op !== "-") lineB++;
  }
  flush();
  return {
    added: ops.filter((o) => o.op === "+").length,
    removed: ops.filter((o) => o.op === "-").length,
    hunks,
  };
}

function dirsOf(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    const i = p.lastIndexOf("/");
    if (i > 0) out.add(p.slice(0, i));
  }
  return out;
}

export type SnapshotContentReader = (path: string) => Promise<string>;

/**
 * Rename heuristic (documented method): a deleted + added file with
 * IDENTICAL sha256 → renamed (content moved verbatim). Anything looser is
 * NOT reported as a rename — proposed-vs-certain is never conflated.
 */
export async function diffSnapshots(
  fromId: string,
  fromManifest: SnapshotFileMeta[],
  toId: string,
  toManifest: SnapshotFileMeta[],
  readFrom?: SnapshotContentReader,
  readTo?: SnapshotContentReader,
): Promise<SnapshotDiff> {
  const byPathFrom = new Map(fromManifest.map((m) => [m.path, m]));
  const byPathTo = new Map(toManifest.map((m) => [m.path, m]));
  const added: FileDiff[] = [];
  const modified: FileDiff[] = [];
  const renamed: FileDiff[] = [];

  // Exact renames first: same content hash, different path.
  const deletedByHash = new Map<string, SnapshotFileMeta>();
  for (const m of fromManifest) {
    if (!byPathTo.has(m.path)) deletedByHash.set(m.sha256, m);
  }
  const consumed = new Set<string>();

  for (const m of toManifest) {
    const prev = byPathFrom.get(m.path);
    if (!prev) {
      const moved = deletedByHash.get(m.sha256);
      if (moved && !consumed.has(moved.path)) {
        consumed.add(moved.path);
        renamed.push({
          path: m.path,
          status: "renamed",
          renamedFrom: moved.path,
          sizeBefore: moved.size,
          sizeAfter: m.size,
          binary: m.binary,
        });
        continue;
      }
      added.push({ path: m.path, status: "added", sizeBefore: 0, sizeAfter: m.size, binary: m.binary });
      continue;
    }
    if (prev.sha256 !== m.sha256) {
      const fd: FileDiff = {
        path: m.path,
        status: "modified",
        sizeBefore: prev.size,
        sizeAfter: m.size,
        binary: m.binary || prev.binary,
      };
      if (!fd.binary && readFrom && readTo && m.size < 512 * 1024 && prev.size < 512 * 1024) {
        const [aText, bText] = await Promise.all([readFrom(m.path), readTo(m.path)]);
        fd.lines = diffLines(aText ?? "", bText ?? "");
      }
      modified.push(fd);
    }
  }
  const deleted: FileDiff[] = [];
  for (const m of fromManifest) {
    if (!byPathTo.has(m.path) && !consumed.has(m.path)) {
      deleted.push({ path: m.path, status: "deleted", sizeBefore: m.size, sizeAfter: 0, binary: m.binary });
    }
  }
  const unchanged =
    toManifest.length - added.length - renamed.length - modified.length;
  const totalSizeDelta =
    toManifest.reduce((s, m) => s + m.size, 0) - fromManifest.reduce((s, m) => s + m.size, 0);
  const fromDirs = dirsOf(fromManifest.map((m) => m.path));
  const toDirs = dirsOf(toManifest.map((m) => m.path));
  return {
    from: fromId,
    to: toId,
    added,
    modified,
    deleted,
    renamed,
    unchanged: Math.max(0, unchanged),
    directories: {
      added: [...toDirs].filter((d) => !fromDirs.has(d)),
      removed: [...fromDirs].filter((d) => !toDirs.has(d)),
    },
    totalSizeDelta,
  };
}
