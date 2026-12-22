"use client";

/**
 * WORKSPACE TIME MACHINE tool (PRD §5) — persistent, verifiable snapshots
 * of the sandbox workspace: create (manual/pre-change/checkpoint kinds),
 * list, get metadata, verify integrity, diff any two snapshots, search
 * across snapshots (filename/folder/extension/exact/content/semantic),
 * fuse multiple snapshots with conflict detection, inspect historical
 * files (list/read/compare — always from SNAPSHOT storage, never the
 * active workspace), and restore (workspace/files/dirs) with an automatic
 * recovery point before any destructive restoration.
 */

import { registerTool } from "./registry";
import { db } from "@/lib/db";
import {
  createSnapshot,
  listSnapshots,
  getSnapshot,
  deleteSnapshot,
  verifySnapshotIntegrity,
  restoreSnapshot,
  type SnapshotBlobReader,
} from "@/lib/workspace-time-machine/service";
import { diffSnapshots } from "@/lib/workspace-time-machine/diff";
import { searchSnapshots, type SnapshotSearchMode } from "@/lib/workspace-time-machine/search";
import { planFusion, type ConflictPolicy, type FusionSource } from "@/lib/workspace-time-machine/fusion";
import {
  listSnapshotFiles,
  snapshotDirectories,
  readHistoricalFile,
  compareHistoricalFile,
  snapshotMetadata,
} from "@/lib/workspace-time-machine/historical";
import {
  snapshotOpfsDir,
  MAX_SNAPSHOT_TOTAL_BYTES,
  MAX_SNAPSHOT_FILES,
  type WorkspaceSnapshotRow,
} from "@/lib/workspace-time-machine/types";

const DESCRIPTION = `Workspace snapshots and recovery ("Time Machine"). Actions: "create" (snapshot the workspace — kinds: manual/pre_change/post_change/checkpoint; file blobs land in persistent local storage with a per-file sha256 manifest), "list", "get" (metadata + manifest), "verify" (re-hash the STORED files against the manifest — a snapshot is only "verified" when every file checked out), "diff" (added/modified/deleted/renamed between any two snapshots, with line-level content diffs), "search" (across snapshots by filename/folder/extension/exact/content/semantic), "fuse" (merge multiple snapshots into a NEW snapshot — identical duplicates auto-merge, conflicting versions are detected and NEVER silently overwritten; resolve them explicitly), "list_files"/"read_file"/"compare_file" (historical inspection from the SNAPSHOT, not the workspace), "restore" (workspace/files/dirs — ALWAYS preceded by an automatic recovery point), "delete". Call "create" with kind "pre_change" before risky edits.`;

interface WtmArgs {
  action:
    | "create" | "list" | "get" | "verify" | "diff" | "search" | "fuse"
    | "list_files" | "read_file" | "compare_file" | "restore" | "delete";
  kind?: "manual" | "auto" | "pre_change" | "post_change" | "checkpoint";
  name?: string;
  description?: string;
  snapshot_id?: string;
  from_id?: string;
  to_id?: string;
  mode?: SnapshotSearchMode;
  query?: string;
  max_results?: number;
  snapshot_ids?: string[];
  policy?: ConflictPolicy;
  resolutions?: Record<string, string>;
  dir?: string;
  path?: string;
  restore_mode?: "workspace" | "files" | "dirs";
  paths?: string[];
}

async function snapshotBlobReader(userId: string): Promise<SnapshotBlobReader> {
  const { readFile } = await import("@/lib/storage/opfs");
  return async (uid, snapshotId, path) => {
    const blob = await readFile(`${snapshotOpfsDir(uid, snapshotId)}/${path}`);
    return new Uint8Array(await blob.arrayBuffer());
  };
}

export function registerWorkspaceTimeMachineTool(): void {
  registerTool(
    "workspace_time_machine",
    DESCRIPTION,
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "list", "get", "verify", "diff", "search", "fuse", "list_files", "read_file", "compare_file", "restore", "delete"],
          description: "Time-machine operation.",
        },
        kind: { type: "string", enum: ["manual", "auto", "pre_change", "post_change", "checkpoint"], description: "create: snapshot kind." },
        name: { type: "string", description: "create: snapshot name." },
        description: { type: "string", description: "create: snapshot description." },
        snapshot_id: { type: "string", description: "Target snapshot id." },
        from_id: { type: "string", description: "diff: earlier snapshot id." },
        to_id: { type: "string", description: "diff: later snapshot id." },
        mode: { type: "string", enum: ["filename", "folder", "extension", "exact", "content", "semantic"], description: "search mode." },
        query: { type: "string", description: "search: query text." },
        max_results: { type: "number", description: "search: result cap (default 30)." },
        snapshot_ids: { type: "array", items: { type: "string" }, description: "fuse: snapshot ids to merge." },
        policy: { type: "string", enum: ["identical", "manual", "latest", "fail"], description: "fuse: conflict policy (default identical — conflicts stay unresolved, never overwritten)." },
        resolutions: { type: "object", description: "fuse: path → snapshot id whose version wins (policy manual)." },
        dir: { type: "string", description: "list_files: restrict to a directory." },
        path: { type: "string", description: "read_file/compare_file: file path." },
        restore_mode: { type: "string", enum: ["workspace", "files", "dirs"], description: "restore: scope." },
        paths: { type: "array", items: { type: "string" }, description: "restore: files (restore_mode files) or directory prefixes (dirs)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as unknown as WtmArgs;
      const userId = ctx.userId;
      switch (a.action) {
        case "create": {
          const { row, skipped } = await createSnapshot(
            {
              userId,
              conversationId: ctx.conversationId ?? null,
              name: a.name,
              description: a.description,
              kind: a.kind ?? "manual",
            },
            ctx,
          );
          return {
            success: true,
            output: {
              snapshot: { id: row.id, name: row.name, kind: row.kind, fileCount: row.file_count, totalBytes: row.total_bytes, partial: row.partial, partialReason: row.partial_reason },
              skippedCount: skipped.length,
              note: row.partial
                ? `Snapshot is PARTIAL (${row.partial_reason}) — it does NOT represent the complete workspace state.`
                : `Snapshot captured. Integrity status starts "unverified" — run action "verify" to re-hash the stored files before claiming it is intact.`,
            },
          };
        }
        case "list": {
          const snapshots = await listSnapshots(userId);
          return { success: true, output: { snapshots, total: snapshots.length } };
        }
        case "get": {
          if (!a.snapshot_id) return { error: "get requires `snapshot_id`" };
          const row = await getSnapshot(userId, a.snapshot_id);
          if (!row) return { error: `snapshot not found: ${a.snapshot_id}` };
          return { success: true, output: { metadata: snapshotMetadata(row), manifest: row.manifest.slice(0, 500) } };
        }
        case "verify": {
          if (!a.snapshot_id) return { error: "verify requires `snapshot_id`" };
          const row = await getSnapshot(userId, a.snapshot_id);
          if (!row) return { error: `snapshot not found: ${a.snapshot_id}` };
          const reader = await snapshotBlobReader(userId);
          const integrity = await verifySnapshotIntegrity(row, reader);
          return {
            success: integrity.status === "verified",
            output: {
              integrity,
              note: integrity.status === "verified"
                ? "Every stored file re-hashed to the same sha256 — this snapshot is verified."
                : `Integrity status: ${integrity.status}${integrity.mismatches.length > 0 ? ` — mismatched: ${integrity.mismatches.slice(0, 10).join(", ")}` : ""}.`,
            },
          };
        }
        case "diff": {
          if (!a.from_id || !a.to_id) return { error: "diff requires `from_id` and `to_id`" };
          const from = await getSnapshot(userId, a.from_id);
          const to = await getSnapshot(userId, a.to_id);
          if (!from || !to) return { error: "one of the snapshot ids was not found" };
          const read = (row: WorkspaceSnapshotRow) => async (path: string) => {
            try {
              const blob = await (await import("@/lib/storage/opfs")).readFile(`${snapshotOpfsDir(row.user_id, row.id)}/${path}`);
              return blob.text();
            } catch {
              return "";
            }
          };
          const diff = await diffSnapshots(from.id, from.manifest, to.id, to.manifest, read(from), read(to));
          return { success: true, output: { diff } };
        }
        case "search": {
          const mode = a.mode ?? "filename";
          if (!a.query) return { error: "search requires `query`" };
          const rows = (await db.workspace_snapshots.where("user_id").equals(userId).toArray())
            .sort((x, y) => y.created_at - x.created_at);
          const { readFile } = await import("@/lib/storage/opfs");
          const results = await searchSnapshots(rows, async (snapshotId, path) => {
            const blob = await readFile(`${snapshotOpfsDir(userId, snapshotId)}/${path}`);
            return blob.text();
          }, { mode, query: a.query, maxResults: a.max_results });
          return { success: true, output: { results, mode, snapshotsSearched: rows.length } };
        }
        case "fuse": {
          const ids = a.snapshot_ids ?? [];
          if (ids.length < 2) return { error: "fuse requires at least 2 `snapshot_ids`" };
          const rows: FusionSource[] = [];
          for (const id of ids) {
            const row = await getSnapshot(userId, id);
            if (!row) return { error: `snapshot not found: ${id}` };
            rows.push({ snapshotId: row.id, name: row.name, createdAt: row.created_at, manifest: row.manifest });
          }
          const plan = planFusion({ sources: rows, policy: a.policy ?? "identical", resolutions: a.resolutions });
          if (plan.aborted) {
            return { success: false, error: plan.abortReason, output: { plan: { ...plan, merged: undefined } } };
          }
          if (plan.unresolved.length > 0) {
            return {
              success: false,
              error: `${plan.unresolved.length} conflicting file(s) were NOT merged silently: ${plan.unresolved.slice(0, 5).join(", ")}${plan.unresolved.length > 5 ? "…" : ""}. Re-run fuse with policy "manual" and the "resolutions" map (path → snapshot id) naming whose version should win.`,
              output: { conflicts: plan.conflicts, unresolved: plan.unresolved },
            };
          }
          // Materialize the fused snapshot: copy each merged file's blob
          // from its winning source snapshot into a NEW snapshot dir.
          const { writeFile, readFile, ensurePath } = await import("@/lib/storage/opfs");
          const newId = `wsnap_fuse_${Date.now().toString(36)}`;
          const fusedManifest: WorkspaceSnapshotRow["manifest"] = [];
          let totalBytes = 0;
          const sourceById = new Map(rows.map((r) => [r.snapshotId, r]));
          // which source has the winning version of each path
          const winnerOf = new Map<string, string>();
          for (const [path, cand] of plan.merged) {
            const src = rows.find((r) => r.manifest.some((m) => m.path === path && m.sha256 === cand.sha256));
            if (src) winnerOf.set(path, src.snapshotId);
          }
          for (const [path, cand] of plan.merged) {
            const srcId = winnerOf.get(path);
            const src = sourceById.get(srcId ?? rows[0]!.snapshotId);
            if (!src) continue;
            try {
              const blob = await readFile(`${snapshotOpfsDir(userId, src.snapshotId)}/${path}`);
              const parts = path.split("/");
              const base = parts.pop()!;
              const dir = parts.join("/");
              await ensurePath(userId, `snapshots/${newId}${dir ? "/" + dir : ""}`);
              await writeFile(userId, `snapshots/${newId}${dir ? "/" + dir : ""}`, base, blob);
              fusedManifest.push({ path, size: blob.size, sha256: cand.sha256, binary: cand.binary });
              totalBytes += blob.size;
            } catch {
              // unreadable source file — reported via merge report
            }
          }
          const fusedRow: WorkspaceSnapshotRow = {
            id: newId,
            user_id: userId,
            conversation_id: ctx.conversationId ?? null,
            name: a.name ?? `fusion of ${rows.length} snapshots`,
            description: `Fused from: ${rows.map((r) => r.name).join(", ")}`,
            kind: "fusion",
            created_at: Date.now(),
            file_count: fusedManifest.length,
            total_bytes: totalBytes,
            partial: fusedManifest.length < plan.merged.size,
            partial_reason: fusedManifest.length < plan.merged.size
              ? `${plan.merged.size - fusedManifest.length} merged file(s) could not be copied from source snapshots`
              : undefined,
            manifest: fusedManifest,
            integrity: { status: "unverified", verifiedAt: null, filesChecked: 0, mismatches: [] },
          };
          await db.workspace_snapshots.put(fusedRow);
          return {
            success: true,
            output: {
              fusion: {
                id: newId,
                mergedFiles: fusedManifest.length,
                identicalDuplicates: plan.identicalDuplicates,
                conflicts: plan.conflicts.length,
                unresolved: plan.unresolved,
                sources: plan.sources,
              },
              note: `Fused snapshot created from ${rows.length} snapshots; originals preserved. Run "verify" on it before claiming integrity.`,
            },
          };
        }
        case "list_files": {
          if (!a.snapshot_id) return { error: "list_files requires `snapshot_id`" };
          const row = await getSnapshot(userId, a.snapshot_id);
          if (!row) return { error: `snapshot not found: ${a.snapshot_id}` };
          const files = listSnapshotFiles(row, { dir: a.dir });
          return { success: true, output: { snapshotId: row.id, files, directories: [...snapshotDirectories(row).entries()].map(([d, n]) => ({ dir: d, files: n })).slice(0, 50) } };
        }
        case "read_file": {
          if (!a.snapshot_id || !a.path) return { error: "read_file requires `snapshot_id` and `path`" };
          try {
            const file = await readHistoricalFile(userId, a.snapshot_id, a.path);
            return { success: true, output: { file } };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        }
        case "compare_file": {
          if (!a.snapshot_id || !a.path) return { error: "compare_file requires `snapshot_id` and `path`" };
          const { readFile } = await import("@/lib/storage/opfs");
          let current = "";
          try {
            const blob = await readFile(`users/${userId}/workspace/${a.path}`);
            current = await blob.text();
          } catch {
            current = "";
          }
          const result = await compareHistoricalFile(userId, a.snapshot_id, a.path, current);
          return { success: true, output: { comparison: result } };
        }
        case "restore": {
          if (!a.snapshot_id) return { error: "restore requires `snapshot_id`" };
          const mode = a.restore_mode ?? "workspace";
          if (mode !== "workspace" && (a.paths ?? []).length === 0) {
            return { error: `restore_mode "${mode}" requires \`paths\`` };
          }
          try {
            const result = await restoreSnapshot({ userId, snapshotId: a.snapshot_id, mode, paths: a.paths ?? [] , description: a.description }, ctx);
            return {
              success: result.skipped.length === 0,
              output: {
                ...result,
                note: `Restored ${result.restored.length} file(s); a recovery point (${result.recoveryPointId}) captured the workspace first. Verify the workspace state now — restoration is only "done" when you have confirmed it.`,
              },
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        }
        case "delete": {
          if (!a.snapshot_id) return { error: "delete requires `snapshot_id`" };
          const ok = await deleteSnapshot(userId, a.snapshot_id);
          return ok
            ? { success: true, output: { deleted: a.snapshot_id } }
            : { error: `snapshot not found: ${a.snapshot_id}` };
        }
        default:
          return { error: `unknown action: ${String(a.action)}` };
      }
    },
    false,
    "general",
  );
}

registerWorkspaceTimeMachineTool();
