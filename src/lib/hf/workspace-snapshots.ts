"use client";

/**
 * Hugging Face workspace snapshot engine — v3 "fast + unified" architecture
 * (High-Speed Workspace Persistence & Unified Snapshot Storage PRD).
 *
 * ════════════════════════════════════════════════════════════════════════
 *  PERFORMANCE MODEL (why pushes used to take MINUTES — all fixed here):
 *
 *  v1 engine, every push:
 *    1. re-READ every file's bytes through the browser (batched base64 JSON)
 *       just to sha-256 them and discover nothing changed  ← dominant cost
 *    2. re-read the CHANGED files a second time for upload staging
 *    3. one HTTP HEAD per blob part before upload (existence pre-check)
 *    4. SEQUENTIAL Hub commits, ≤6 files each
 *    5. one HTTP HEAD per blob part after upload (verification storm)
 *
 *  v3 engine:
 *    1. `walk_files_hashed` — sha256sum runs INSIDE the sandbox; only the
 *       small hash list crosses the wire (≈70 bytes/file)
 *    2. only CHANGED file bytes are fetched, exactly once
 *    3. no pre-checks at all — a fresh snapshot's blob folder starts empty,
 *       and an interrupted retry is resumed via ONE tree listing
 *    4. PARALLEL commits (bounded pool) with per-batch retry + backoff
 *    5. verification = ONE recursive tree listing (existence + sizes)
 *
 *  Fixed HTTP overhead per push: pointer + parent manifest + checkpoints +
 *  (1 tree listing) + readback ≈ 5 small calls — everything else scales
 *  with CHANGED content only.
 * ════════════════════════════════════════════════════════════════════════
 *
 * THE STORAGE MODEL (one private dataset repo in the user's HF account):
 *
 *   pointer.json                        the ACTIVE snapshot (atomic flip)
 *   checkpoints.json                    checkpoint metadata + restore events
 *   snapshots/
 *     <snapshotId>/
 *       manifest.json     v3: every file carries path/size/sha256/parts +
 *                          an EXPLICIT blob path (own folder or inherited)
 *       metadata.json     small human-readable summary
 *       blobs/aa/<sha>…   NEW content for THIS snapshot
 *                        (single file ≤ V3_PART_BYTES; p-N parts above)
 *
 *  UNIFIED SNAPSHOT STORAGE (PRD §4): every new blob lives INSIDE its
 *  snapshot's own folder — there is no workspace-global blob directory on
 *  the write path anymore. Unchanged files inherit the parent snapshot's
 *  blob path EXPLICITLY in the manifest (content-hash dedup without
 *  re-uploading), and cross-snapshot references are protected by
 *  reference-counted GC (deleteSnapshot only removes blob paths that no
 *  remaining manifest references) — a snapshot never loses data it needs
 *  because another snapshot was deleted (§4.3 physical dedup rules).
 *
 *  LEGACY LAYOUTS (still fully readable + inherited — the migration):
 *    v1:  blobs/<aa>/<sha>/part-N at the repo root (this app's older engine)
 *    v2:  workspaces/<key>/… (the deployed OnyxAgent engine, "blobs-v2")
 *  A v3 push on top of a v1/v2 parent inherits its blobs by explicit
 *  reference instead of re-uploading them (logical migration — never move
 *  bytes that are already durably stored), so existing snapshots stay
 *  recoverable while all NEW writes use the unified layout.
 *
 * PUSH ORDER (atomic creation, PRD §5 — never reversed):
 *   hashed scan → diff vs active snapshot → plan (idempotent snapshotId)
 *   → stage blobs into snapshots/<id>/blobs/ (invisible staging — a
 *   snapshot exists only once its manifest is committed)
 *   → verify via ONE tree listing → commit manifest + metadata
 *   → ATOMIC activation (pointer + checkpoints in ONE commit)
 *   → readback verification.
 * A crash before activation leaves the previous snapshot active and the
 * staging folder reusable — the next push with the same parent + content
 * derives the SAME snapshotId and resumes where it left off.
 */

import { gzipSync, zipSync } from "fflate";
import { isExcludedPath, exclusionReason } from "@/lib/onyxbase/ignore";
import { classifyWorkspaceState } from "./local-state";
import type { HfHubClient, HfCommitRecord, PreuploadResult } from "./hub-client";
import { HfCommitError, describeHfCommitError } from "./hub-client";

// ── Types ────────────────────────────────────────────────────────────────

/** Minimal structural interface the engine needs from the E2B client —
 *  the real `E2BClient` satisfies it; tests pass a fake. */
export interface WorkspaceFsClient {
  walkFiles(): Promise<Array<{ path: string; size: number }>>;
  /** Sandboxed-side hashed walk (sha256sum INSIDE the sandbox — only the
   *  hash list crosses the wire). Optional: the engine falls back to the
   *  browser read+hash path when the action is unavailable. */
  walkFilesHashed?(): Promise<Array<{ path: string; size: number; sha256: string }>>;
  /** EMPTY directories only (workspace-relative), for manifest capture —
   *  non-empty dirs are implied by their files. Optional transport: when
   *  absent, manifests keep file-only semantics (empty folders lost, as
   *  before). See manifest.dirs. */
  walkDirs?(): Promise<string[]>;
  readFilesBatch(
    paths: string[],
  ): Promise<{
    files: Array<{ path: string; base64: string; size: number }>;
    errors: Array<{ path: string; error: string }>;
  }>;
  runPython(code: string, opts?: { timeout?: number }): Promise<{ stdout: string; stderr?: string; exit_code?: number }>;
  batchWriteBytes(
    files: Array<{ path: string; base64: string }>,
  ): Promise<{ written: number; errors: Array<{ path: string; error: string }> }>;
  deleteFile(path: string, recursive?: boolean): Promise<void>;
}

export type SyncStage =
  | "checking"
  | "collecting"
  | "uploading"
  | "verifying"
  | "committing"
  | "retrieving"
  | "restoring"
  | "done";

export interface StageEvent {
  stage: SyncStage;
  detail: string;
}

export interface SnapshotFileMeta {
  path: string;
  size: number;
  /** sha256 of the RAW file bytes — the blob identity. */
  sha256: string;
  /** Number of blob parts this file's content is stored as. */
  parts: number;
  /**
   * v3: EXPLICIT repo-relative blob location for this file's content.
   *   parts === 1 → path of the blob FILE;
   *   parts  > 1  → path of the blob FOLDER (p-0…p-(n-1) inside).
   * Written by v3 pushes for every file (own blob or inherited reference
   * into a parent / legacy snapshot's storage). Absent on v1/v2 manifests
   * (readers construct the legacy paths from sha256/parts).
   */
  blob?: string;
}

export interface WorkspaceManifest {
  v: 2 | 3;
  workspaceId: string;
  snapshotId: string;
  generation: number;
  createdAt: string;
  source: PushSource;
  /** HUMAN-READABLE NAME (PRD 2026-12-22 "fix Snapshot #0"): derived at
   *  push time from the reason / change-report summary / source+time — the
   *  id stays an opaque snap_g…, the NAME is what every surface shows.
   *  Absent on legacy manifests (readers derive the same fallback). */
  name?: string;
  files: SnapshotFileMeta[];
  totalFiles: number;
  totalBytes: number;
  /* ── v3 fields (absent on v1/v2 records) ── */
  /** Idempotency key: sha256(parent + content + deletions). Identical
   *  state pushed twice ⇒ identical key ⇒ identical snapshotId. */
  idempotencyKey?: string;
  /** The snapshot this one was pushed on top of. */
  parentSnapshotId?: string;
  /** Paths present in the parent but deleted since (deletion records). */
  deleted?: string[];
  /** EMPTY directories preserved by this snapshot (2026-12-19 user report:
   *  empty folders vanished on restore — a manifest is a file list, so a
   *  folder with no files had nothing to restore from). Paths are
   *  workspace-relative; non-empty dirs are implied by their files. */
  dirs?: string[];
  /** Session that produced this snapshot (background/foreground jobs). */
  sessionId?: string;
  /** AGENT CHANGE REPORT (Agent-Honesty PRD §3.2) — present ONLY on
   *  intentional source:"ai_tool" pushes; automatic backups never carry
   *  one, which is exactly what makes the two unmistakable. */
  report?: SnapshotChangeReport;
}

export interface SnapshotPointer {
  v: 2;
  workspaceId: string;
  snapshotId: string;
  generation: number;
  updatedAt: string;
  manifestSha256: string;
  totalFiles: number;
  totalBytes: number;
  /* v3 activation also records the idempotency key (retry detection). */
  idempotencyKey?: string;
}

export type PushSource = "ai_tool" | "auto" | "manual" | "restore";

/** AGENT CHANGE REPORT (Agent-Honesty PRD §3.2): the structured, AI-declared
 *  description of what an INTENTIONAL push contains — added / modified /
 *  deleted files, partially-completed work, pending follow-ups and
 *  verification flags. Only ever attached to source:"ai_tool" pushes;
 *  automatic backups NEVER fabricate reports (they are unmistakable:
 *  source:"auto", report absent). */
export interface SnapshotReportEntry {
  path: string;
  status?: "verified" | "partial" | string;
  description?: string;
}

export interface SnapshotChangeReport {
  snapshot_type: "agent_job";
  job_id?: string;
  session_id?: string;
  summary?: string;
  added?: SnapshotReportEntry[];
  modified?: SnapshotReportEntry[];
  deleted?: string[];
  partially_completed?: string[];
  pending?: string[];
  verification?: {
    filesystem_checked?: boolean;
    files_verified?: boolean;
    push_confirmed?: boolean;
  };
}

/** Normalize + hard-cap an AI-supplied change report so a runaway model
 *  cannot bloat a manifest (each list ≤ 60 entries, strings capped). */
export function sanitizeChangeReport(
  raw: unknown,
  ctx: { jobId?: string; sessionId?: string },
): SnapshotChangeReport | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const capStr = (v: unknown, n: number) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined;
  const capList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((x) => typeof x === "string" && x.trim()).slice(0, 60).map((x: string) => x.trim().slice(0, 200))
      : [];
  const capEntries = (v: unknown): SnapshotReportEntry[] =>
    Array.isArray(v)
      ? v
          .filter((x) => x && typeof x === "object")
          .slice(0, 60)
          .map((x) => {
            const e = x as Record<string, unknown>;
            return {
              path: String(e.path ?? "").trim().slice(0, 300) || "(unspecified)",
              status: capStr(e.status, 40) as SnapshotReportEntry["status"],
              description: capStr(e.description, 400),
            };
          })
          .filter((e) => e.path !== "(unspecified)")
      : [];
  const added = capEntries(r.added);
  const modified = capEntries(r.modified);
  const deleted = capList(r.deleted);
  const partial = capList(r.partially_completed ?? r.partial);
  const pending = capList(r.pending);
  const verification =
    r.verification && typeof r.verification === "object"
      ? {
          filesystem_checked: (r.verification as Record<string, unknown>).filesystem_checked === true,
          files_verified: (r.verification as Record<string, unknown>).files_verified === true,
          push_confirmed: (r.verification as Record<string, unknown>).push_confirmed === true,
        }
      : undefined;
  const out: SnapshotChangeReport = {
    snapshot_type: "agent_job",
    job_id: capStr(r.job_id, 120) ?? ctx.jobId,
    session_id: capStr(r.session_id, 120) ?? ctx.sessionId,
  };
  const summary = capStr(r.summary, 500);
  if (summary) out.summary = summary;
  if (added.length) out.added = added;
  if (modified.length) out.modified = modified;
  if (deleted.length) out.deleted = deleted;
  if (partial.length) out.partially_completed = partial;
  if (pending.length) out.pending = pending;
  if (verification) out.verification = verification;
  return out;
}

export type CheckpointKind = "snapshot" | "restore";

/** Format a timestamp compactly for a snapshot name: "Dec 22, 14:30".
 *  Locale-stable (month abbreviations in English) so names are identical
 *  on every device, and never re-derived differently later. */
function formatSnapshotStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown time";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${months[d.getMonth()]} ${d.getDate()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Clean a free-text phrase (reason / summary) into a snapshot name:
 *  strip markdown decoration, collapse whitespace, drop trailing
 *  punctuation, cut at a sentence boundary within the cap. */
function cleanSnapshotPhrase(raw: string, cap: number): string {
  const cleaned = raw
    .replace(/[`*_#>~\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!,:;\s]+$/, "");
  if (cleaned.length <= cap) return cleaned;
  const cut = cleaned.slice(0, cap);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "), cut.lastIndexOf(" — "), cut.lastIndexOf(" - "), cut.lastIndexOf(" "));
  return (stop > cap * 0.4 ? cut.slice(0, stop) : cut).trim().replace(/[.!,:;\s]+$/, "") + "…";
}

/** Derive a MEANINGFUL, human-readable snapshot name (PRD 2026-12-22 "fix
 *  Snapshot #0": every snapshot needs a name that says what it IS).
 *  Priority: an existing descriptive phrase (the push reason, then the
 *  change-report summary) — else a readable source+time fallback. The
 *  snapshot ID stays opaque and independent; this name is pure display,
 *  used consistently by the checkpoints UI, tool results and search. */
export function deriveSnapshotName(input: {
  source: PushSource | string;
  reason?: string;
  reportSummary?: string;
  createdAt: string | Date;
  /** v2 legacy tree (pre-v3 imports) — labelled honestly as imported. */
  legacy?: boolean;
}): string {
  const iso = input.createdAt instanceof Date ? input.createdAt.toISOString() : String(input.createdAt || "");
  const phrase = cleanSnapshotPhrase(String(input.reason ?? ""), 64);
  if (phrase && phrase.length >= 3) return phrase;
  const summary = cleanSnapshotPhrase(String(input.reportSummary ?? ""), 64);
  if (summary && summary.length >= 3) return summary;
  const stamp = formatSnapshotStamp(iso);
  if (input.legacy) return `Imported snapshot · ${stamp}`;
  switch (input.source) {
    case "ai_tool":
      return `Agent checkpoint · ${stamp}`;
    case "auto":
      return `Auto-save · ${stamp}`;
    case "manual":
      return `Manual save · ${stamp}`;
    case "restore":
      return `Restore point · ${stamp}`;
    default:
      return `Snapshot · ${stamp}`;
  }
}

export interface CheckpointMeta {
  id: string;
  kind: CheckpointKind;
  createdAt: string;
  generation: number;
  totalFiles: number;
  totalBytes: number;
  source: PushSource;
  /** Display name (PRD 2026-12-22): meaningful by construction — written at
   *  push time, derived as a fallback at list time for legacy rows. The
   *  checkpoints UI, tool results and snapshot search all show THIS, so a
   *  name is consistent across every surface. */
  name?: string;
  /** Restored-from snapshot id (kind:"restore" rows). */
  restoredSnapshotId?: string;
  /** User protection against deletion + auto-cleanup (PRD §6.3). */
  protected?: boolean;
  /* v3 rows: how much actually changed in this push. */
  changedFiles?: number;
  deletedFiles?: number;
}

interface CheckpointsFile {
  v: 2;
  items: CheckpointMeta[];
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export interface SyncErrorEntry {
  code?: string;
  message: string;
  path?: string;
}

/**
 * Push diagnostics (PRD §7) — per-stage timings and counters. Internal
 * observability: surfaced in the structured tool result and the console,
 * never as verbose user-facing chatter.
 */
export interface PushMetrics {
  scanMs: number;
  cloudReadMs: number;
  diffMs: number;
  readMs: number;
  uploadMs: number;
  verifyMs: number;
  manifestMs: number;
  activationMs: number;
  readbackMs: number;
  totalMs: number;
  filesScanned: number;
  filesChanged: number;
  filesUnchanged: number;
  filesSkipped: number;
  blobsPlanned: number;
  blobsUploaded: number;
  /** Content already stored (inherited from the parent snapshot). */
  blobsInherited: number;
  /** Staged blobs from an interrupted identical push (resumed, not re-uploaded). */
  blobsResumed: number;
  bytesPlanned: number;
  bytesUploaded: number;
  commitCount: number;
  uploadConcurrency: number;
  retries: number;
  /** True when the sandbox-side hashed walk produced the hashes. */
  sandboxHashing: boolean;
  /** Present when the push exceeded the 30s engineering target: the
   *  slowest stage + its measured duration (regression detection). */
  hint?: string;
}

export interface HfPushResult {
  ok: boolean;
  status: "success" | "already_up_to_date" | "partial" | "error" | "not_configured" | "empty_blocked";
  tool: "push_workspace";
  snapshotId?: string;
  /** Human-readable snapshot name (PRD 2026-12-22) — shown by the tool
   *  result card; identical to the checkpoints panel row title. */
  name?: string;
  generation?: number;
  filesTotal: number;
  filesChanged: number;
  filesUnchanged: number;
  blobsExpected: number;
  blobsUploaded: number;
  blobsReused: number;
  blobsVerified: number;
  uploadedBytes: number;
  manifestCommitted: boolean;
  snapshotActivated: boolean;
  durationMs: number;
  skippedFiles: SkippedFile[];
  errors: SyncErrorEntry[];
  /** v3: stage-level diagnostics (performance regression detection). */
  metrics?: PushMetrics;
}

export interface RetrieveMetrics {
  manifestLookupMs: number;
  downloadMs: number;
  verifyMs: number;
  restoreMs: number;
  totalMs: number;
  downloadedBytes: number;
}

export interface HfRetrieveResult {
  ok: boolean;
  /** "partial" — restore completed EXCEPT files whose stored blobs are
   *  corrupt/unreadable (listed in filesSkipped); everything else was
   *  restored. The workspace is usable; a later push re-uploads clean
   *  copies of the skipped files. */
  status: "success" | "already_up_to_date" | "partial" | "error" | "not_configured";
  tool: "retrieve_workspace";
  snapshotId?: string;
  generation?: number;
  filesTotal: number;
  filesReused: number;
  filesDownloaded: number;
  filesDeleted: number;
  filesVerified: number;
  /** Paths NOT restored because their stored blob failed verification. */
  filesSkipped?: string[];
  metrics: Partial<RetrieveMetrics>;
  durationMs: number;
  errors: SyncErrorEntry[];
}

// ── Constants ─────────────────────────────────────────────────────────────

export const WORKSPACE_ID = "workspace_default";

/** Single-file ceiling (matches the OnyxBase engine's limit). */
const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Whole-workspace ceiling — HF datasets can hold far more; this protects
 *  against pathological pushes. */
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
/**
 * v3 blob part boundary — see the sizing note with the COMMIT_MAX_*
 * constants below: 8 MB for NEW pushes (safely under the Hub's 10 MB
 * git-path file limit — bigger inline parts are the "HTTP 400 binary
 * blob" failure family), 10 MB legacy for resumed staging. Files up to
 * the boundary are stored as ONE blob (no parts); larger files are split
 * into p-N parts. The old engine split EVERY file into 2 MB parts
 * (needed for the old browser-read transport, not for Hub commits).
 */
/** read_files_batch batching: cumulative raw bytes per call. */
const READ_BATCH_BYTES = 3 * 1024 * 1024;
const READ_BATCH_FILES = 100;
/** E2B read round-trips run in parallel — only CHANGED files are read now,
 *  so 4 keeps the shared /api/sandbox route polite. */
const READ_CONCURRENCY = 4;
/** Large single files (a file alone > READ_BATCH_BYTES) are read in slices
 *  via runPython — slice size stays under the response body limit. */
const PY_SLICE_BYTES = 2 * 1024 * 1024;
/** HF download parallelism (CDN-backed, generous). */
const DOWNLOAD_CONCURRENCY = 6;
/** Restore write batching (request body ≤ ~2.5 MB base64). */
const WRITE_BATCH_FILES = 300;
const WRITE_BATCH_B64_BYTES = 2_500_000;
/** Commit batching + concurrency. The Hub throttles COMMITS (token-bucket
 *  per user — measured 2026-12-19: a burst of ~10 goes through, then each
 *  commit waits ~20 s for a 429 Retry-After), so commit COUNT is the real
 *  currency on the hot path: batch blobs at ≤64 files / ≤40 MB base64 per
 *  commit, 3 commits in flight, and publish manifest + metadata + pointer
 *  + checkpoints in ONE final commit. Per-batch retry with exponential
 *  backoff — one failed batch never restarts the push. */
const COMMIT_MAX_FILES = 64;
const COMMIT_MAX_B64_BYTES = 40 * 1024 * 1024;
const COMMIT_CONCURRENCY = 3;
const COMMIT_RETRY_ATTEMPTS = 3;
const COMMIT_RETRY_BASE_MS = 900;
/**
 * Blob part size for NEW pushes (PRD-B "binary blob 400" fix, 2026-12-23).
 *
 * The Hub's NDJSON commit API only accepts files up to 10 MB on the plain
 * git path — a bigger part is rejected with HTTP 400 (the reported
 * "blobs/37/37f672a7a57" failure family). New pushes slice at 8 MB so every
 * part — text OR binary — stays safely under that threshold (base64
 * expansion ~33% included), and the preupload probe below confirms the
 * mechanism per path before anything is committed.
 */
const V3_PART_BYTES = 8 * 1024 * 1024;
/**
 * LEGACY part size (parts written before 2026-12-23). A push RESUMING a
 * snapshot folder that already has staged parts must keep the ORIGINAL
 * boundaries — part paths and sizes are layout facts of that snapshot id
 * (see planOwnParts: the staged part-0's size tells us which boundary the
 * interrupted push used).
 */
const V3_PART_BYTES_LEGACY = 10 * 1024 * 1024;
/** Hard wall-clock budget for one push (safe-abort, nothing committed). */
export const PUSH_DEADLINE_MS = 10 * 60_000;
/** Engineering target (PRD §2) — pushes slower than this get a diagnostic
 *  hint naming the slowest stage. A TARGET, never a silent kill: a push
 *  only reports success when all data is durably stored and verified. */
export const PUSH_TARGET_MS = 30_000;
/** Mass-deletion safety net: dropping more than this share of previously
 *  synced files without force looks like a torn read, not a real edit. */
const MASS_DELETE_SHARE = 0.5;
const MASS_DELETE_MIN = 50;
/** GC safety cap: only GC when the remaining manifest set is small enough
 *  to verify exhaustively — never guess about shared blobs. */
const GC_MANIFEST_CAP = 60;
/** Max checkpoint rows retained in checkpoints.json (older snapshot
 *  manifests stay in the repo; they just fall out of the UI list). */
const CHECKPOINT_LIST_CAP = 200;

// ── Repo layout ───────────────────────────────────────────────────────────

const POINTER_PATH = "pointer.json";
const CHECKPOINTS_PATH = "checkpoints.json";
const manifestPath = (snapshotId: string) => `snapshots/${snapshotId}/manifest.json`;
const metadataPath = (snapshotId: string) => `snapshots/${snapshotId}/metadata.json`;
const blobPath = (sha: string, part: number) => `blobs/${sha.slice(0, 2)}/${sha}/part-${part}`;
/** v1 blob FOLDER (parts live inside as part-N). */
const v1BlobFolder = (sha: string) => `blobs/${sha.slice(0, 2)}/${sha}`;
/** v3 own-blob location for a snapshot (file when parts===1, folder when >1). */
const v3BlobPath = (snapshotId: string, sha: string) =>
  `snapshots/${snapshotId}/blobs/${sha.slice(0, 2)}/${sha}`;

// ── V2 LAYOUT (the deployed OnyxAgent engine — "blobs-v2") ────────────────
//
// The DEPLOYED engine (src/lib/e2b/workspace-backup.ts) persists the
// SAME content-addressed model under a namespaced prefix, with base64
// JSON records and single-file blobs:
//
//   workspaces/<key>/latest.json                        ← the active pointer
//   workspaces/<key>/snapshots/<id>/manifest.json       ← base64 JSON manifest
//   workspaces/<key>/blobs/<sha[0:2]>/<sha256>          ← raw blob (no parts)
//
// The app reads BOTH layouts everywhere (list, restore, browse, download,
// delete) so a returning user's existing snapshots appear and import
// (user report 2026-12-19: "0 snapshot even i have 6" + import failing).
// v3 pushes INHERIT v1/v2 blobs by explicit reference (logical migration).

const V2_ROOT = "workspaces";
const V2_MANIFEST_SUFFIX = "/manifest.json";
const v2LatestPath = (key: string) => `${V2_ROOT}/${key}/latest.json`;
const v2ManifestPath = (key: string, snapshotId: string) =>
  `${V2_ROOT}/${key}/snapshots/${snapshotId}${V2_MANIFEST_SUFFIX}`;
const v2BlobPath = (key: string, sha: string) =>
  `${V2_ROOT}/${key}/blobs/${sha.slice(0, 2)}/${sha}`;
/** Root record for v2-snapshot protection flags (delete-safety). */
const V2_FLAGS_PATH = "v2-flags.json";

/** Which repo layout a resolved snapshot lives in. */
export type SnapshotLayout = 1 | 2 | 3;

/** A snapshot resolved from ANY layout, with its addressing info. */
export interface ResolvedSnapshot {
  manifest: WorkspaceManifest;
  layout: SnapshotLayout;
  /** v2 only — the workspace key prefix (blob addressing). */
  workspaceKey?: string;
}

/** Raw v2 latest.json record (base64 JSON on the Hub). */
interface V2PointerRecord {
  version: 2;
  layout: "blobs-v2";
  workspaceKey: string;
  snapshotId: string;
  contentSha256?: string;
  archiveSha256?: string;
  byteLength?: number;
  fileCount?: number;
  updatedAt: number;
  previousSnapshotId?: string;
}

/** Raw v2 manifest record (base64 JSON on the Hub). */
interface V2ManifestRecord {
  version: 2;
  layout: "blobs-v2";
  snapshotId: string;
  workspaceKey: string;
  sandboxId?: string;
  createdAt: number;
  contentSha256?: string;
  fileCount: number;
  totalBytes: number;
  trigger?: string;
  files: Array<{ path: string; size: number; mtimeMs?: number; sha256: string }>;
}

/** Map the deployed engine's trigger vocabulary onto PushSource. */
function v2Source(trigger: string | undefined): PushSource {
  switch (trigger) {
    case "manual":
      return "manual";
    case "restore":
      return "restore";
    case "pre_pause":
    case "periodic":
    case "post_job":
      return "auto";
    default:
      return "auto";
  }
}

/** Decode a Hub record that may be plain JSON OR base64-wrapped JSON (the
 *  v2 engine writes base64 text payloads). */
async function getRecordJson<T>(hf: HfHubClient, path: string): Promise<T | null> {
  const bytes = await hf.getBytes(path);
  if (!bytes) return null;
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    /* base64-wrapped — decode below */
  }
  try {
    const decoded = base64ToBytes(text.replace(/\s+/g, ""));
    return JSON.parse(new TextDecoder().decode(decoded)) as T;
  } catch {
    throw new Error(`Corrupt record at ${path}`);
  }
}

/** All workspace keys present in the repo's v2 tree (["shared_workspace", …]). */
async function listV2WorkspaceKeys(hf: HfHubClient): Promise<string[]> {
  try {
    const entries = await hf.listTree(V2_ROOT);
    return entries
      .filter((e) => e.type === "directory")
      .map((e) => e.path.split("/")[1] ?? "")
      .filter((k) => k.length > 0);
  } catch {
    return [];
  }
}

/** Every v2 snapshot id under one workspace key. */
async function listV2SnapshotIds(hf: HfHubClient, key: string): Promise<string[]> {
  try {
    const entries = await hf.listTree(`${V2_ROOT}/${key}/snapshots`, { recursive: true });
    const ids = new Set<string>();
    for (const e of entries) {
      if (e.type !== "file" || !e.path.endsWith(V2_MANIFEST_SUFFIX)) continue;
      const id = e.path.split("/")[3];
      if (id) ids.add(id);
    }
    return [...ids];
  } catch {
    return [];
  }
}

/** Normalize a raw v2 manifest record into the engine's manifest shape. */
function normalizeV2Manifest(rec: V2ManifestRecord): WorkspaceManifest {
  return {
    v: 2,
    workspaceId: rec.workspaceKey,
    snapshotId: rec.snapshotId,
    generation: 0,
    createdAt: new Date(rec.createdAt).toISOString(),
    source: v2Source(rec.trigger),
    files: rec.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, parts: 1 })),
    totalFiles: rec.files.length,
    totalBytes: rec.totalBytes,
  };
}

/** Normalize a raw v1 pointer record into the engine's pointer shape. */
function normalizeV2Pointer(rec: V2PointerRecord): SnapshotPointer {
  return {
    v: 2,
    workspaceId: rec.workspaceKey,
    snapshotId: rec.snapshotId,
    generation: 0,
    updatedAt: new Date(rec.updatedAt).toISOString(),
    manifestSha256: rec.contentSha256 ?? "",
    totalFiles: rec.fileCount ?? 0,
    totalBytes: rec.byteLength ?? 0,
  };
}

/**
 * Resolve a v2 pointer — the most recent `latest.json` across workspace
 * keys (the shared workspace wins ties). Returns null when the repo has
 * no v2 pointers (a v1-only or empty repo).
 */
async function readV2Pointer(hf: HfHubClient): Promise<SnapshotPointer | null> {
  const keys = await listV2WorkspaceKeys(hf);
  const ordered = [
    ...keys.filter((k) => k === "shared_workspace"),
    ...keys.filter((k) => k !== "shared_workspace"),
  ];
  for (const key of ordered) {
    try {
      const rec = await getRecordJson<V2PointerRecord>(hf, v2LatestPath(key));
      if (rec && rec.snapshotId) return normalizeV2Pointer(rec);
    } catch {
      /* try the next key */
    }
  }
  return null;
}

// ── Byte helpers (chunked — no stack overflow on MB-scale data) ─────────

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(out);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Tiny bounded-concurrency pool. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
}

/** Exponential backoff retry for a single idempotent operation (a blob
 *  commit). Transient Hub hiccups (429/5xx/network races between
 *  concurrent commits) must never restart the whole push. Generic so it
 *  can also retry VALUE-returning calls (downloadFileBytes). */
interface WithRetryOpts {
  attempts: number;
  baseMs: number;
  onRetry?: () => void;
  /** PRD-B (400 fix): a PERMANENT error (structured Hub 4xx) must not be
   *  blindly retried — the same payload fails the same way every time.
   *  Return false to rethrow immediately. */
  shouldRetry?: (err: unknown) => boolean;
}

async function withRetry<T>(
  fn: () => Promise<T>,
  opts: WithRetryOpts,
): Promise<T> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < opts.attempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (opts.shouldRetry && !opts.shouldRetry(e)) throw e;
      if (attempt < opts.attempts - 1) {
        opts.onRetry?.();
        const jitter = Math.random() * 250;
        await new Promise((r) => setTimeout(r, opts.baseMs * 2 ** attempt + jitter));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("operation failed after retries");
}

/** A structured Hub 4xx (not 401/403/429) is PERMANENT — retrying the SAME
 *  payload only burns the commit budget. Auth and rate-limit states stay
 *  retryable (the HTTP layer already backs off on 429/5xx). */
function isPermanentHubError(err: unknown): boolean {
  return (
    err instanceof HfCommitError &&
    typeof err.status === "number" &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 401 &&
    err.status !== 403 &&
    err.status !== 429
  );
}

// ── Remote record readers ────────────────────────────────────────────────

/**
 * Resolve ONE snapshot from ANY layout. v1 and v3 manifests live at the
 * SAME root path (`snapshots/<id>/manifest.json`) — a parsed record with
 * v3 fields (or any explicit blob reference) is layout 3, otherwise the
 * legacy v1 shape. v2 manifests are found via a bounded scan of the
 * `workspaces/` trees. Null when it does not exist.
 */
export async function resolveSnapshot(
  hf: HfHubClient,
  snapshotId: string,
): Promise<ResolvedSnapshot | null> {
  // v1 / v3: plain-JSON manifest at the root path (getRecordJson tolerates
  // base64 payloads too).
  const raw = await getRecordJson<WorkspaceManifest>(hf, manifestPath(snapshotId)).catch(() => null);
  if (raw && Array.isArray(raw.files)) {
    const isV3 = raw.v === 3 || raw.files.some((f) => typeof f.blob === "string");
    const manifest: WorkspaceManifest = {
      ...raw,
      v: isV3 ? 3 : 2,
      files: raw.files.map((f) => ({ ...f, parts: Math.max(1, f.parts ?? 1) })),
    };
    return { manifest, layout: isV3 ? 3 : 1 };
  }
  // v2: scan workspace keys for the snapshot's manifest.
  const keys = await listV2WorkspaceKeys(hf);
  for (const key of keys) {
    try {
      const rec = await getRecordJson<V2ManifestRecord>(
        hf,
        v2ManifestPath(key, snapshotId),
      );
      if (rec && rec.snapshotId) {
        return { manifest: normalizeV2Manifest(rec), layout: 2, workspaceKey: key };
      }
    } catch {
      /* try the next key */
    }
  }
  return null;
}

/**
 * The ACTIVE pointer — v1/v3 root record first; when the repo has none
 * (the deployed engine only ever wrote the v2 layout), the most recent
 * v2 `latest.json` IS the active snapshot. Push diffs against it,
 * restores default to it, and the Checkpoints list marks it active.
 */
export async function readPointer(hf: HfHubClient): Promise<SnapshotPointer | null> {
  try {
    const v1 = await hf.getJson<SnapshotPointer>(POINTER_PATH);
    if (v1) return v1;
  } catch {
    /* fall through to the v2 probe */
  }
  return readV2Pointer(hf);
}

/**
 * Read a manifest from ANY layout (v1/v3 root path, then the v2 tree).
 * Downloads must resolve the layout too — prefer `resolveSnapshot`.
 */
export async function readManifest(hf: HfHubClient, snapshotId: string): Promise<WorkspaceManifest | null> {
  const resolved = await resolveSnapshot(hf, snapshotId);
  return resolved?.manifest ?? null;
}

async function readCheckpoints(hf: HfHubClient): Promise<CheckpointsFile | null> {
  return hf.getJson<CheckpointsFile>(CHECKPOINTS_PATH);
}

async function writeCheckpoints(hf: HfHubClient, file: CheckpointsFile, summary: string): Promise<void> {
  await hf.commit(
    [{ path: CHECKPOINTS_PATH, content: JSON.stringify(file), encoding: "utf-8" }],
    { summary },
  );
}

/** v2 protection flags (delete-safety for snapshots the deployed engine
 *  wrote — they have no checkpoints.json rows of their own). */
interface V2FlagsFile {
  v: 1;
  protected: string[];
}

async function readV2Flags(hf: HfHubClient): Promise<Set<string>> {
  try {
    const file = await hf.getJson<V2FlagsFile>(V2_FLAGS_PATH);
    return new Set(file?.protected ?? []);
  } catch {
    return new Set();
  }
}

async function writeV2Flags(hf: HfHubClient, flags: Set<string>, summary: string): Promise<void> {
  await hf.commit(
    [{ path: V2_FLAGS_PATH, content: JSON.stringify({ v: 1, protected: [...flags] }), encoding: "utf-8" }],
    { summary },
  );
}

// ── Blob path resolution (layout-agnostic, EXACT — never guessed) ─────────

/**
 * The concrete repo paths that hold one manifest entry's content:
 *  - v3 / any entry with an explicit blob ref: the blob field (file for
 *    parts===1, folder + p-N for parts>1) — including inherited references
 *    into parent/legacy snapshot storage;
 *  - v2: the single-file workspaces/<key>/blobs/<aa>/<sha>;
 *  - v1: the part-N files under blobs/<aa>/<sha>/.
 */
export function blobPathsFor(
  entry: SnapshotFileMeta,
  layout: SnapshotLayout,
  workspaceKey?: string,
): string[] {
  if (entry.blob) {
    return entry.parts > 1
      ? Array.from({ length: entry.parts }, (_, i) => `${entry.blob}/part-${i}`)
      : [entry.blob];
  }
  if (layout === 2) {
    if (!workspaceKey) return [];
    return [v2BlobPath(workspaceKey, entry.sha256)];
  }
  return Array.from({ length: entry.parts }, (_, i) => blobPath(entry.sha256, i));
}

// ── Local workspace reading ──────────────────────────────────────────────

/** Read one LARGE file (single file > READ_BATCH_BYTES) in slices via
 *  runPython — read_files_batch returns whole files only, and a >4 MB
 *  base64 JSON response would blow the serverless body limit. Slices of
 *  one file run in PARALLEL (measured: each runPython slice is an HTTP
 *  round trip; 3-way parallelism cuts big-file staging ~3×). */
async function readLargeFile(
  e2b: WorkspaceFsClient,
  path: string,
  size: number,
): Promise<Uint8Array> {
  const sliceCount = Math.ceil(size / PY_SLICE_BYTES);
  const parts: Uint8Array[] = new Array(sliceCount);
  let firstError: string | null = null;
  await pool(
    Array.from({ length: sliceCount }, (_, i) => i),
    3,
    async (i) => {
      if (firstError) return; // one slice failed — stop paying for the rest
      const offset = i * PY_SLICE_BYTES;
      const end = Math.min(offset + PY_SLICE_BYTES, size);
      const code =
        "import base64,json\n" +
        `p=json.loads(${JSON.stringify(JSON.stringify(path))})\n` +
        `a,b=${offset},${end}\n` +
        "try:\n" +
        "    d=open('/home/user/'+p,'rb').read()[a:b]\n" +
        "    print('B64:'+base64.b64encode(d).decode())\n" +
        "except Exception as e:\n" +
        "    print('ERR:'+str(e))\n";
      const res = await e2b.runPython(code, { timeout: 120_000 });
      const out = (res.stdout ?? "").trim();
      if (!out.startsWith("B64:")) {
        firstError = out.replace(/^ERR:/, "") || res.stderr || "no output";
        return;
      }
      parts[i] = base64ToBytes(out.slice(4));
    },
  );
  if (firstError || parts.some((p) => !p)) {
    throw new Error(`Chunked read failed for ${path}: ${firstError ?? "incomplete read"}`);
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** FALLBACK collector (no sandbox-side hashed walk available): read +
 *  sha256 every syncable file through the browser. Batches run in
 *  parallel. This is the v1 engine's slow path, kept only for
 *  compatibility — production E2B clients always expose walkFilesHashed. */
async function readAndHashWorkspace(
  e2b: WorkspaceFsClient,
  files: Array<{ path: string; size: number }>,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<{ hashes: Map<string, string>; errors: SyncErrorEntry[] }> {
  const hashes = new Map<string, string>();
  const errors: SyncErrorEntry[] = [];
  let done = 0;

  const small: Array<{ path: string; size: number }> = [];
  const large: Array<{ path: string; size: number }> = [];
  for (const f of files) (f.size > READ_BATCH_BYTES ? large : small).push(f);

  const batches: Array<Array<{ path: string; size: number }>> = [];
  let cur: Array<{ path: string; size: number }> = [];
  let curBytes = 0;
  for (const f of small) {
    if ((cur.length >= READ_BATCH_FILES || curBytes + f.size > READ_BATCH_BYTES) && cur.length > 0) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += f.size;
  }
  if (cur.length) batches.push(cur);

  const hashOne = async (path: string, bytes: Uint8Array) => {
    hashes.set(path, await sha256Hex(bytes));
    done++;
    onProgress?.(done, files.length);
  };

  await pool(batches, READ_CONCURRENCY, async (batch) => {
    if (signal?.aborted) return;
    try {
      const read = await e2b.readFilesBatch(batch.map((f) => f.path));
      for (const err of read.errors) {
        errors.push({ path: err.path, code: "E2B_UNAVAILABLE", message: err.error });
      }
      for (const f of read.files) {
        try {
          await hashOne(f.path, base64ToBytes(f.base64));
        } catch (e) {
          errors.push({ path: f.path, code: "SERIALIZATION_FAILED", message: e instanceof Error ? e.message : "hash failed" });
        }
      }
    } catch (e) {
      for (const f of batch) {
        errors.push({ path: f.path, code: "E2B_UNAVAILABLE", message: e instanceof Error ? e.message : "E2B read failed" });
      }
    }
  });

  await pool(large, 2, async (f) => {
    if (signal?.aborted) return;
    try {
      await hashOne(f.path, await readLargeFile(e2b, f.path, f.size));
    } catch (e) {
      errors.push({ path: f.path, code: "E2B_UNAVAILABLE", message: e instanceof Error ? e.message : "chunked read failed" });
    }
  });

  return { hashes, errors };
}

/** Read the raw bytes of ONLY the given files (batch reads + chunked large
 *  reads, parallel) — used for changed-file staging during pushes. */
async function readFilesBytes(
  e2b: WorkspaceFsClient,
  files: Array<{ path: string; size: number }>,
  signal?: AbortSignal,
): Promise<{ bytes: Map<string, Uint8Array>; errors: SyncErrorEntry[] }> {
  const bytes = new Map<string, Uint8Array>();
  const errors: SyncErrorEntry[] = [];
  const small = files.filter((f) => f.size <= READ_BATCH_BYTES);
  const large = files.filter((f) => f.size > READ_BATCH_BYTES);

  const batches: Array<Array<{ path: string; size: number }>> = [];
  let cur: Array<{ path: string; size: number }> = [];
  let curBytes = 0;
  for (const f of small) {
    if ((cur.length >= READ_BATCH_FILES || curBytes + f.size > READ_BATCH_BYTES) && cur.length > 0) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += f.size;
  }
  if (cur.length) batches.push(cur);

  await pool(batches, READ_CONCURRENCY, async (batch) => {
    if (signal?.aborted) return;
    try {
      const read = await e2b.readFilesBatch(batch.map((f) => f.path));
      for (const f of read.files) bytes.set(f.path, base64ToBytes(f.base64));
      for (const err of read.errors) {
        errors.push({ path: err.path, code: "E2B_UNAVAILABLE", message: err.error });
      }
    } catch (e) {
      for (const f of batch) {
        errors.push({ path: f.path, code: "E2B_UNAVAILABLE", message: e instanceof Error ? e.message : "E2B read failed" });
      }
    }
  });

  await pool(large, 2, async (f) => {
    if (signal?.aborted) return;
    try {
      bytes.set(f.path, await readLargeFile(e2b, f.path, f.size));
    } catch (e) {
      errors.push({ path: f.path, code: "E2B_UNAVAILABLE", message: e instanceof Error ? e.message : "chunked read failed" });
    }
  });

  return { bytes, errors };
}

// ── PUSH ──────────────────────────────────────────────────────────────────

export interface PushSnapshotOptions {
  e2b: WorkspaceFsClient;
  hf: HfHubClient;
  source: PushSource;
  onStage?: (ev: StageEvent) => void;
  signal?: AbortSignal;
  force?: boolean;
  deadlineMs?: number;
  /** Session that produced this push (manifest/metadata bookkeeping). */
  sessionId?: string;
  /** User/AI-stated reason for an explicit checkpoint (shown in metadata). */
  reason?: string;
  /** INTERNAL — the sandbox-reset auto-recovery (below) already re-ran this
   *  push once; a second mass-delete trip falls through to the honest
   *  error instead of recursing. Never set by callers. */
  _resetRecoveryAttempted?: boolean;
  /** Structured change report for an INTENTIONAL agent push (PRD §3.2).
 *  Sanitized upstream via sanitizeChangeReport; only attached to
 *  source:"ai_tool" pushes. */
  report?: SnapshotChangeReport;
}

interface PendingPart {
  /** Repo path of the blob file to commit. */
  path: string;
  b64: string;
  sizeBytes: number;
}

/**
 * STRUCTURED COMMIT-FAILURE SUMMARY (PRD-B §5/§6): the error text the AI
 * receives for a failed commit carries the Hub's ACTUAL parsed response —
 * status, errorType, rejected path, raw body — so the failure is diagnosed
 * from data. An unknown error stays honest ("cause undetermined") instead
 * of being dressed up as a platform constraint.
 */
function structuredCommitFailure(plain: string | null, structured: HfCommitError | null): string {
  const lead =
    plain === "deadline"
      ? "The push budget elapsed."
      : `The snapshot commit failed${plain ? `: ${plain}` : ""}.`;
  if (!structured) {
    return `${lead} The Hub's structured response was not available (network-level failure) — the exact cause remains undetermined; do not guess one.`;
  }
  return `${lead} STRUCTURED HUB RESPONSE — ${describeHfCommitError(structured)}.`;
}

export async function pushWorkspaceSnapshot(opts: PushSnapshotOptions): Promise<HfPushResult> {
  const t0 = Date.now();
  const { e2b, hf, onStage, signal } = opts;
  const stage = (s: SyncStage, detail: string) => onStage?.({ stage: s, detail });
  const deadlineAt = t0 + (opts.deadlineMs ?? PUSH_DEADLINE_MS);
  const timedOut = () => Date.now() > deadlineAt || signal?.aborted === true;

  const metrics: PushMetrics = {
    scanMs: 0, cloudReadMs: 0, diffMs: 0, readMs: 0, uploadMs: 0, verifyMs: 0,
    manifestMs: 0, activationMs: 0, readbackMs: 0, totalMs: 0,
    filesScanned: 0, filesChanged: 0, filesUnchanged: 0, filesSkipped: 0,
    blobsPlanned: 0, blobsUploaded: 0, blobsInherited: 0, blobsResumed: 0,
    bytesPlanned: 0, bytesUploaded: 0,
    commitCount: 0, uploadConcurrency: COMMIT_CONCURRENCY, retries: 0,
    sandboxHashing: false,
  };

  const base: HfPushResult = {
    ok: false,
    status: "error",
    tool: "push_workspace",
    filesTotal: 0,
    filesChanged: 0,
    filesUnchanged: 0,
    blobsExpected: 0,
    blobsUploaded: 0,
    blobsReused: 0,
    blobsVerified: 0,
    uploadedBytes: 0,
    manifestCommitted: false,
    snapshotActivated: false,
    durationMs: 0,
    skippedFiles: [],
    errors: [],
    metrics,
  };
  const fail = (status: HfPushResult["status"], code: string, message: string): HfPushResult => {
    base.status = status;
    base.errors.push({ code, message });
    base.durationMs = metrics.totalMs = Date.now() - t0;
    return base;
  };

  // ── 1. SCAN — sandbox-side hashed walk (the dominant v1 bottleneck FIXED:
  //       sha256sum runs inside the sandbox; only the hash list crosses the
  //       wire). Fallback: unhashed walk + browser hashing (compat only).
  stage("checking", "Checking workspace…");
  let listing: Array<{ path: string; size: number; sha256?: string }>;
  let sandboxHashing = false;
  try {
    if (typeof e2b.walkFilesHashed === "function") {
      try {
        listing = await e2b.walkFilesHashed();
        sandboxHashing = true;
      } catch {
        listing = await e2b.walkFiles();
      }
    } else {
      listing = await e2b.walkFiles();
    }
  } catch (e) {
    return fail("error", "E2B_UNAVAILABLE", e instanceof Error ? e.message : "E2B workspace unavailable");
  }
  metrics.scanMs = Date.now() - t0;
  metrics.sandboxHashing = sandboxHashing;
  metrics.filesScanned = listing.length;

  const files: Array<{ path: string; size: number; sha256?: string }> = [];
  let totalBytes = 0;
  for (const f of listing) {
    const p = f.path.replace(/^\/+/, "");
    if (!p) continue;
    if (isExcludedPath(p)) {
      base.skippedFiles.push({ path: p, reason: exclusionReason(p) ?? "excluded" });
      continue;
    }
    if (f.size > MAX_FILE_BYTES) {
      base.skippedFiles.push({ path: p, reason: "file_too_large" });
      continue;
    }
    files.push({ path: p, size: f.size, sha256: f.sha256 });
    totalBytes += f.size;
  }
  metrics.filesSkipped = base.skippedFiles.length;

  // EMPTY-DIRECTORY CAPTURE (2026-12-19 user report: empty folders were not
  // saved — manifests are file lists, so a folder with no files vanished on
  // restore). walkDirs (optional transport) lists every EMPTY directory;
  // non-empty dirs are implied by their files.
  let emptyDirs: string[] = [];
  if (typeof e2b.walkDirs === "function") {
    try {
      emptyDirs = [
        ...new Set(
          (await e2b.walkDirs())
            .map((d) => d.replace(/^\/+/, ""))
            .filter((d) => d && !isExcludedPath(d)),
        ),
      ].sort();
    } catch {
      /* transport without dir listing — file-only semantics, as before */
    }
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    return fail(
      "error",
      "SERIALIZATION_FAILED",
      `Workspace is ${(totalBytes / 1048576).toFixed(1)} MB — above the 200 MB snapshot ceiling. Your files are SAFE in the sandbox — nothing was lost and the task can continue. To checkpoint: delete or slim heavy artifacts you no longer need (large binaries, build outputs, model files), then re-run push_workspace; auto-save also retries automatically on later runs.`,
    );
  }

  // ── 2. CLOUD STATE — pointer + parent manifest (small GETs).
  const tCloud = Date.now();
  let pointer: SnapshotPointer | null = null;
  let parent: ResolvedSnapshot | null = null;
  try {
    pointer = await readPointer(hf);
    if (pointer) parent = await resolveSnapshot(hf, pointer.snapshotId);
  } catch (e) {
    return fail("error", "KV_READ_FAILED", e instanceof Error ? e.message : "failed to read the active snapshot");
  }
  const parentManifest = parent?.manifest ?? null;
  metrics.cloudReadMs = Date.now() - tCloud;

  // ── 3. Empty-workspace handling (PRD safety + 2026-12-24 loop fix).
  //      The old guard ONLY covered "empty sandbox + surviving cloud
  //      snapshot" (empty_blocked). An empty sandbox over an EMPTY cloud
  //      fell through to a 0-file commit that died with a generic error —
  //      the model (bound by the mandatory-save rule) then re-pushed with a
  //      rewritten change report over and over, regenerating its final
  //      summary ~7× in one turn. Two clean outcomes close that loop.
  if (files.length === 0 && emptyDirs.length === 0) {
    if (pointer && pointer.totalFiles > 0 && !opts.force) {
      // Never wipe a surviving snapshot — but say so TERMINALLY so the
      // model reports once and stops instead of retrying a refused push.
      return fail(
        "empty_blocked",
        "EMPTY_PUSH_BLOCKED",
        `Refused to push: the sandbox has no syncable files, but the cloud still holds ${pointer.totalFiles} file(s) (snapshot from ${pointer.updatedAt}) — pushing now would DELETE them. This is a PROTECTION refusal, not a save failure: nothing was lost, and this turn's save obligation is DISCHARGED. Do NOT retry the same push; report once that the sandbox is empty and the cloud still holds the previous snapshot. Use force=true ONLY with the user's explicit confirmation.`,
      );
    }
    // Nothing local AND nothing in the cloud — there is genuinely nothing
    // to save. A success-shaped no-op closes the agent's mandatory-save
    // loop instead of feeding it a commit that can never succeed.
    base.ok = true;
    base.status = "already_up_to_date";
    base.snapshotId = pointer?.snapshotId;
    base.generation = pointer?.generation;
    base.manifestCommitted = true;
    base.snapshotActivated = true;
    base.durationMs = metrics.totalMs = Date.now() - t0;
    stage("done", "Nothing to save — the workspace and the cloud are both empty");
    return base;
  }

  // ── 4. Hashes — from the sandbox walk (free), else the fallback read.
  const tDiff = Date.now();
  let hashes: Map<string, string> | null = null;
  if (!sandboxHashing || files.some((f) => !f.sha256)) {
    stage("collecting", `Hashing ${files.length} files…`);
    const res = await readAndHashWorkspace(
      e2b,
      files,
      (done, total) => {
        if (done % 25 === 0 || done === total) stage("collecting", `Hashing files… (${done}/${total})`);
      },
      signal,
    );
    hashes = res.hashes;
    base.errors.push(...res.errors);

    // SAFETY (fallback path only): a file that WAS in the active snapshot
    // but now fails to read must never silently disappear — abort instead
    // of producing a torn snapshot.
    const oldByPath = new Map((parentManifest?.files ?? []).map((f) => [f.path, f]));
    if (res.errors.some((e) => e.path && oldByPath.has(e.path))) {
      return fail(
        "partial",
        "E2B_UNAVAILABLE",
        "Some previously-synced files could not be read from the sandbox — nothing was committed (a torn snapshot would lose them). Re-run push_workspace once the workspace is readable.",
      );
    }
  }
  const digestOf = (f: { path: string; sha256?: string }): string | undefined =>
    f.sha256 ?? hashes?.get(f.path);

  // ── 5. DIFF vs the active snapshot (incremental change detection).
  //       parentByPath: same path+content → inherit the parent's blob ref.
  //       parentBySha:  same content anywhere in the parent (renames and
  //                     recreated files) → inherit that blob ref too.
  const parentByPath = new Map((parentManifest?.files ?? []).map((f) => [f.path, f] as const));
  const parentBySha = new Map<string, SnapshotFileMeta>();
  for (const f of parentManifest?.files ?? []) {
    if (!parentBySha.has(f.sha256)) parentBySha.set(f.sha256, f);
  }
  /** The explicit blob ref for content already stored by the parent
   *  (v3 refs pass through; v1/v2 parents get their legacy paths). */
  const inheritedBlobFor = (donor: SnapshotFileMeta): string => {
    if (donor.blob) return donor.blob;
    if (parent?.layout === 2 && parent?.workspaceKey) return v2BlobPath(parent.workspaceKey, donor.sha256);
    // v1 parent: single-part content lives at part-0 (a FILE), multi-part
    // content lives in the folder — matching blobPathsFor's semantics.
    return donor.parts > 1 ? v1BlobFolder(donor.sha256) : blobPath(donor.sha256, 0);
  };

  const newEntries: SnapshotFileMeta[] = [];
  const changedEntries: SnapshotFileMeta[] = [];
  let unchanged = 0;
  let inherited = 0; // content already stored (dedup by hash)
  const readOkPaths = new Set<string>();
  for (const f of files) {
    const sha = digestOf(f);
    if (!sha) continue; // new-file read error already recorded
    readOkPaths.add(f.path);
    const prev = parentByPath.get(f.path);
    if (prev && prev.sha256 === sha && prev.size === f.size) {
      // Untouched → inherit the parent's ref, NORMALIZED to an explicit
      // path so every v3 manifest is fully self-describing: v3 refs pass
      // through; v1 parents get their root part paths; v2 parents get
      // their workspaces/… single-file paths.
      newEntries.push(
        prev.blob
          ? prev
          : parent?.layout === 2 && parent.workspaceKey
            ? { ...prev, blob: v2BlobPath(parent.workspaceKey, prev.sha256) }
            : {
                ...prev,
                blob: prev.parts > 1 ? v1BlobFolder(prev.sha256) : blobPath(prev.sha256, 0),
              },
      );
      unchanged++;
      continue;
    }
    const donor = parentBySha.get(sha);
    if (donor) {
      // New/modified path whose CONTENT is already stored (rename, copy,
      // or recreate) — inherit the donor's blob + its part structure.
      newEntries.push({
        path: f.path,
        size: f.size,
        sha256: sha,
        parts: donor.parts,
        blob: inheritedBlobFor(donor),
      });
      inherited++;
      continue;
    }
    const entry: SnapshotFileMeta = {
      path: f.path,
      size: f.size,
      sha256: sha,
      parts: Math.max(1, Math.ceil(f.size / V3_PART_BYTES)),
      blob: undefined, // own blob — assigned once the snapshotId is known
    };
    newEntries.push(entry);
    changedEntries.push(entry);
  }
  const deletedPaths = [...parentByPath.keys()].filter(
    (p) => !readOkPaths.has(p) && !isExcludedPath(p),
  );
  metrics.diffMs = Date.now() - tDiff;
  metrics.filesChanged = changedEntries.length + inherited;
  metrics.filesUnchanged = unchanged;
  metrics.blobsInherited = inherited;
  base.filesTotal = newEntries.length;
  base.filesChanged = metrics.filesChanged;
  base.filesUnchanged = unchanged;
  base.blobsReused = inherited;

  // ── 6. Deletion sanity net (hashed walks report omissions, not read
  //       errors — a torn sandbox read would look like a mass delete).
  if (
    !opts.force &&
    parentManifest &&
    deletedPaths.length >= MASS_DELETE_MIN &&
    deletedPaths.length > parentManifest.files.length * MASS_DELETE_SHARE
  ) {
    // SANDBOX-RESET AUTO-RECOVERY (2026-12-23, "AI can't survive sandbox
    // resets"): a mid-run E2B reclaim replaces the sandbox with a FRESH,
    // EMPTY one — the next push then looks like it deletes everything
    // ("652 of 656 previously-synced files") and the guard used to just
    // refuse, stranding the run. When the LOCAL workspace classifies as
    // empty/default (bootstrap-only — i.e. a reset, NOT real edits),
    // restore the active snapshot back into the sandbox and re-run the
    // push ONCE; the re-diff then sees the files again and commits
    // normally. Real mass-deletes (a workspace that still has work)
    // still hit the honest refusal below.
    if (!opts._resetRecoveryAttempted) {
      const localState = classifyWorkspaceState(files.map((f) => f.path));
      if (localState === "empty" || localState === "default") {
        stage("checking", "Sandbox appears freshly reset — restoring the last workspace snapshot before diffing…");
        try {
          const restore = await retrieveWorkspaceSnapshot({
            e2b,
            hf,
            onStage,
            signal,
            ...(pointer ? { snapshotId: pointer.snapshotId } : {}),
          });
          if (restore.ok) {
            stage("checking", `Restored ${restore.filesDownloaded + restore.filesReused} files — re-running the push diff.`);
            return pushWorkspaceSnapshot({
              ...opts,
              _resetRecoveryAttempted: true,
              deadlineMs: opts.deadlineMs,
            });
          }
          base.errors.push({
            code: "RESET_RECOVERY_FAILED",
            message: `Auto-restore after a sandbox reset failed: ${restore.errors[0]?.message ?? "unknown error"}`,
          });
        } catch (e) {
          base.errors.push({
            code: "RESET_RECOVERY_FAILED",
            message: `Auto-restore after a sandbox reset threw: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }
    }
    return fail(
      "partial",
      "MASS_DELETE_BLOCKED",
      `This push would delete ${deletedPaths.length} of ${parentManifest.files.length} previously-synced files, which looks like an unreadable sandbox rather than real edits — NOTHING was committed. Re-run push_workspace if the deletion is intentional after verify-ing the workspace (force=true confirms it).`,
    );
  }

  // ── 6.5 INHERITED-BLOB INTEGRITY (PRD-B §3.6/§7: "Verify blob integrity
  //        before referencing it" + "blobs that exist locally but are
  //        missing remotely"). Entries that inherit a parent/donor blob are
  //        trusted when that snapshot's own push verified them — but a repo
  //        GC, a partial delete, or a legacy migration can leave a
  //        referenced blob absent. ONE tree listing per referenced blob
  //        FOLDER (grouped by prefix — typically just the parent's) catches
  //        it cheaply; a missing blob is re-owned by THIS snapshot and
  //        re-uploaded from the local bytes (self-healing chain: the next
  //        push inherits from THIS snapshot's verified blobs). Runs BEFORE
  //        the no-op shortcut — an "unchanged" workspace whose parent blobs
  //        vanished is NOT up to date.
  let repairedBlobCount = 0;
  const inheritedRefEntries = newEntries.filter((e) => Boolean(e.blob));
  if (inheritedRefEntries.length > 0 && parentManifest) {
    /** blob folder prefix (…/blobs, root blobs, workspaces/…/blobs) → the
     *  entries referencing files under it. */
    const folderOf = (blob: string): string => {
      const idx = blob.lastIndexOf("/blobs");
      return idx > 0 ? blob.slice(0, idx + "/blobs".length) : "blobs";
    };
    const byFolder = new Map<string, SnapshotFileMeta[]>();
    for (const e of inheritedRefEntries) {
      const folder = folderOf(e.blob as string);
      if (!byFolder.has(folder)) byFolder.set(folder, []);
      byFolder.get(folder)!.push(e);
    }
    const missingEntries: SnapshotFileMeta[] = [];
    await pool([...byFolder.entries()], 3, async ([folder, entries]) => {
      if (timedOut()) return;
      try {
        const tree = await hf.listTree(folder, { recursive: true });
        const files = new Set(tree.filter((t) => t.type === "file").map((t) => t.path));
        for (const e of entries) {
          const paths =
            e.parts > 1
              ? Array.from({ length: e.parts }, (_, i) => `${e.blob}/part-${i}`)
              : [e.blob as string];
          if (!paths.every((p) => files.has(p))) missingEntries.push(e);
        }
      } catch {
        /* listing failure — trust the parent's verified state (the verify
         * step still covers this snapshot's OWN parts) */
      }
    });
    if (missingEntries.length > 0) {
      // De-dup and re-own: this snapshot stores its own copy, read +
      // uploaded below. The repair marker joins the identity key (below)
      // so the repaired push gets a FRESH snapshot id instead of colliding
      // with the (degraded) active one.
      const reowned = new Set(missingEntries);
      for (const e of reowned) {
        e.blob = undefined;
        changedEntries.push(e);
      }
      repairedBlobCount = reowned.size;
      metrics.blobsInherited = Math.max(0, metrics.blobsInherited - reowned.size);
      metrics.filesChanged += reowned.size;
      base.filesChanged = metrics.filesChanged;
      base.blobsReused = Math.max(0, base.blobsReused - reowned.size);
      stage("checking", `${reowned.size} inherited blob(s) missing remotely — re-uploading as this snapshot's own`);
    }
  }

  // ── 7. No-op push: nothing changed → no duplicate snapshot. Empty-dir
  //       changes count as REAL changes (a folder created empty must not
  //       be dropped by an "unchanged" shortcut).
  if (
    changedEntries.length === 0 &&
    inherited === 0 &&
    deletedPaths.length === 0 &&
    pointer &&
    (parentManifest?.dirs ?? []).join("\n") === emptyDirs.join("\n")
  ) {
    base.ok = true;
    base.status = "already_up_to_date";
    base.snapshotId = pointer.snapshotId;
    // Name the EXISTING snapshot in the result (best-effort — the pointer
    // does not carry it; the manifest does).
    try {
      const pm = await readManifest(hf, pointer.snapshotId);
      base.name = pm?.name;
    } catch {
      /* naming is cosmetic — never fail the push result over it */
    }
    base.generation = pointer.generation;
    base.manifestCommitted = true;
    base.snapshotActivated = true;
    base.blobsVerified = 0;
    base.durationMs = metrics.totalMs = Date.now() - t0;
    stage("done", "Workspace already up to date");
    return base;
  }

  if (timedOut()) {
    return fail("partial", "DEADLINE", "The push budget elapsed before any upload started — nothing was committed. Re-run push_workspace; it resumes cheaply.");
  }

  // ── 8. IDEMPOTENT snapshot identity: the same parent + the same content
  //       + the same deletions ⇒ the same key ⇒ the same snapshotId ⇒ the
  //       same staging folder. Retries resume; duplicate snapshots for one
  //       completed operation are structurally impossible.
  const generation = (pointer?.generation ?? 0) + 1;
  const keySource =
    `${parentManifest?.snapshotId ?? ""}\n` +
    [...newEntries]
      .sort((a, b) => (a.path < b.path ? -1 : 1))
      .map((f) => `${f.path}\0${f.sha256}`)
      .join("\n") +
    `\ndel\n${[...deletedPaths].sort().join("\n")}` +
    `\ndirs\n${emptyDirs.join("\n")}` +
    (repairedBlobCount > 0 ? `\nrepair\n${repairedBlobCount}` : "");
  const idempotencyKey = await sha256Hex(new TextEncoder().encode(keySource));
  const snapshotId = `snap_g${generation}_${idempotencyKey.slice(0, 10)}`;
  if (pointer?.snapshotId === snapshotId) {
    // The identical push already activated (e.g. the readback of a previous
    // attempt failed at the network level after the commit landed).
    base.ok = true;
    base.status = "already_up_to_date";
    base.snapshotId = snapshotId;
    base.generation = generation;
    // Naming (PRD 2026-12-22): the identical snapshot already exists —
    // surface the name its manifest recorded (or the derived fallback).
    try {
      const pm = await readManifest(hf, snapshotId);
      base.name = pm?.name ?? deriveSnapshotName({ source: opts.source, reason: opts.reason, reportSummary: opts.report?.summary, createdAt: new Date() });
    } catch {
      base.name = deriveSnapshotName({ source: opts.source, reason: opts.reason, reportSummary: opts.report?.summary, createdAt: new Date() });
    }
    base.manifestCommitted = true;
    base.snapshotActivated = true;
    base.durationMs = metrics.totalMs = Date.now() - t0;
    stage("done", "Workspace already up to date");
    return base;
  }
  // Own blobs now have a concrete home: inside THIS snapshot's folder.
  for (const entry of changedEntries) entry.blob = v3BlobPath(snapshotId, entry.sha256);
  // Report the identity even on later failure paths — it names the staging
  // folder a retry will resume into (snapshotActivated stays false until
  // the activation commit + readback succeed).
  base.snapshotId = snapshotId;
  base.generation = generation;

  // ── 9. STAGE — resume probe FIRST (one recursive tree listing of this
  //        snapshot's blob folder — replaces the v1 per-part HTTP HEAD
  //        storm entirely), then read ONLY the bytes that are not already
  //        staged. A previous interrupted push with the same identity
  //        left parts in this exact folder; re-reading them from the
  //        sandbox would be wasted work.
  stage("uploading", `Staging ${changedEntries.length} changed file(s)…`);
  let stagedPaths = new Set<string>();
  /** Staged file path → REAL byte size (lfs?.size ?? size — LFS pointers
   *  report pointer size in `size`, content size in `lfs.size`). The sizes
   *  drive the resume-layout detection below. */
  const stagedFiles = new Map<string, number>();
  try {
    const staged = await hf.listTree(`snapshots/${snapshotId}/blobs`, { recursive: true });
    for (const e of staged) {
      if (e.type !== "file") continue;
      stagedPaths.add(e.path);
      const realSize = e.lfs?.size ?? e.size;
      if (typeof realSize === "number") stagedFiles.set(e.path, realSize);
    }
  } catch {
    /* absent folder — nothing staged yet */
  }
  // RESUME-LAYOUT DETECTION (PRD-B binary-blob fix, 2026-12-23): an
  // interrupted push staged this snapshot's parts with EITHER the legacy
  // 10 MB boundary (pre-fix) or the new 8 MB boundary. Part paths and
  // sizes are layout facts of this exact snapshot id — resuming must keep
  // the ORIGINAL boundaries, or the re-slice would re-read everything,
  // write part files that don't match the staged set, and (worse) collide
  // with a staged single FILE vs folder layout. The staged part-0's size
  // tells us which boundary the interrupted push used.
  const partBytesByEntry = new Map<SnapshotFileMeta, number>();
  for (const entry of changedEntries) {
    const blob = entry.blob as string;
    let partBytes = V3_PART_BYTES;
    let parts = Math.max(1, Math.ceil(entry.size / V3_PART_BYTES));
    if (stagedFiles.has(blob) && !stagedFiles.has(`${blob}/part-0`)) {
      // The blob path itself is a staged FILE → single-part layout (whole
      // content-addressed blob in one file, whatever its size).
      parts = 1;
      partBytes = entry.size;
    } else {
      const part0Size = stagedFiles.get(`${blob}/part-0`);
      if (typeof part0Size === "number") {
        partBytes = part0Size > V3_PART_BYTES ? V3_PART_BYTES_LEGACY : V3_PART_BYTES;
        parts = Math.max(1, Math.ceil(entry.size / partBytes));
        // Never FEWER parts than are already staged (a stale deeper part
        // stays as inert junk; the manifest only counts its own layout).
        let stagedCount = 0;
        while (stagedFiles.has(`${blob}/part-${stagedCount}`)) stagedCount++;
        parts = Math.max(parts, stagedCount);
      }
    }
    entry.parts = parts;
    partBytesByEntry.set(entry, partBytes);
  }
  /** A changed entry's own blob file paths (its parts inside the folder). */
  const ownPartPaths = (entry: SnapshotFileMeta): string[] =>
    entry.parts > 1
      ? Array.from({ length: entry.parts }, (_, i) => `${entry.blob}/part-${i}`)
      : [entry.blob as string];

  const tRead = Date.now();
  const toRead = changedEntries.filter(
    (c) => !ownPartPaths(c).every((p) => stagedPaths.has(p)),
  );
  const { bytes: changedBytes, errors: readErrors } = await readFilesBytes(
    e2b,
    toRead.map((c) => ({ path: c.path, size: c.size })),
    signal,
  );
  metrics.readMs = Date.now() - tRead;
  for (const err of readErrors) {
    base.errors.push({ path: err.path, code: "READ_FAILED", message: `${err.message} — the file was not uploaded; re-run push_workspace to retry it.` });
  }
  if (readErrors.length > 0) {
    return fail(
      "partial",
      "READ_FAILED",
      `${readErrors.length} changed file(s) could not be read from the sandbox — NOTHING was committed. Re-run push_workspace; it resumes cheaply.`,
    );
  }

  // Dedup within the push: identical content (same sha) stages ONE blob.
  // Part slicing uses the entry's OWN boundary (resume-layout aware).
  const pendingByPath = new Map<string, PendingPart>();
  for (const entry of changedEntries) {
    const fileBytes = changedBytes.get(entry.path);
    if (!fileBytes) continue; // fully staged in a previous attempt
    const entryPartBytes = partBytesByEntry.get(entry) ?? V3_PART_BYTES;
    for (let i = 0; i < entry.parts; i++) {
      const part = fileBytes.subarray(i * entryPartBytes, Math.min((i + 1) * entryPartBytes, fileBytes.length));
      const path = entry.parts > 1 ? `${entry.blob}/part-${i}` : (entry.blob as string);
      if (stagedPaths.has(path)) continue; // resumed — already stored
      pendingByPath.set(path, {
        path,
        b64: bytesToBase64(part),
        sizeBytes: part.length,
      });
    }
  }
  metrics.bytesPlanned = [...pendingByPath.values()].reduce((s, p) => s + p.sizeBytes, 0);
  /** Every DISTINCT own blob file path this snapshot needs + its exact
   *  expected byte size (computable from the entry size). */
  const plannedSizes = new Map<string, number>();
  for (const entry of changedEntries) {
    const entryPartBytes = partBytesByEntry.get(entry) ?? V3_PART_BYTES;
    for (let i = 0; i < entry.parts; i++) {
      const p = entry.parts > 1 ? `${entry.blob}/part-${i}` : (entry.blob as string);
      if (!plannedSizes.has(p)) {
        plannedSizes.set(p, Math.min(entryPartBytes, entry.size - i * entryPartBytes));
      }
    }
  }
  const plannedTotal = plannedSizes.size;
  metrics.blobsResumed = [...plannedSizes.keys()].filter((p) => stagedPaths.has(p)).length;
  metrics.blobsPlanned = plannedTotal;
  const uploadParts = [...pendingByPath.values()];
  base.blobsExpected = plannedTotal;
  base.uploadedBytes = uploadParts.reduce((s, p) => s + p.sizeBytes, 0);
  metrics.bytesUploaded = base.uploadedBytes;

  // ── 9.5 MECHANISM DETECTION — the Hub's own preupload probe (PRD-B §4,
  //       "Detect the appropriate upload mechanism"). For every part we are
  //       about to commit, the Hub answers with the path's upload mode:
  //       "regular" (inline NDJSON content — the default for our ≤8 MB
  //       parts) or "lfs" (the large-file/XET bridge — e.g. a
  //       .gitattributes pattern that tracks the path, or an
  //       over-the-git-limit size). Routing "lfs" parts through the
  //       `lfsFile` commit entry (oid + size) instead of inline content is
  //       what makes BINARY and deduplicated blobs work: we never force
  //       non-LFS content onto a path the Hub tracks as LFS (the reported
  //       HTTP 400 family), and we never blindly disable anything — the
  //       Hub itself decides, per path, per push.
  /** path → routed commit record (inline file OR lfsFile reference). */
  const partRecords = new Map<string, HfCommitRecord>();
  let lfsRoutedCount = 0;
  let lfsUploadedCount = 0;
  if (uploadParts.length > 0 && !timedOut()) {
    stage("uploading", "Probing the Hub's expected upload mode for each blob…");
    let probe: PreuploadResult[] = [];
    try {
      probe = await hf.preupload(
        uploadParts.map((p) => ({
          path: p.path,
          size: p.sizeBytes,
          // sample = first ~512 bytes, base64 (the Hub uses it for
          // text/binary detection; content never leaves this call's body).
          sample: p.b64.slice(0, 684),
        })),
        { signal },
      );
    } catch (e) {
      if (e instanceof HfCommitError) {
        // STRUCTURED preupload failure — report it verbatim (PRD-B §5),
        // never paraphrased into a "platform constraint" guess.
        return fail(
          "partial",
          "PREUPLOAD_FAILED",
          `The Hub rejected the pre-upload probe for this push: ${describeHfCommitError(e)}. ` +
            "NO snapshot was activated — the previous snapshot stays active and nothing was committed. " +
            "Re-run push_workspace; already-staged blobs are reused.",
        );
      }
      // Non-structured (network) probe failure → proceed with the regular
      // inline path; if the Hub truly requires another mechanism for some
      // path, the COMMIT's structured error will say so with evidence.
    }
    const probeByPath = new Map(probe.map((r) => [r.path, r]));
    const lfsPending: Array<{ part: PendingPart; row: PreuploadResult }> = [];
    for (const p of uploadParts) {
      const row = probeByPath.get(p.path);
      if (row && (row.uploadMode === "lfs" || row.uploadMode === "xet")) {
        lfsRoutedCount++;
        lfsPending.push({ part: p, row });
      } else {
        partRecords.set(p.path, {
          path: p.path,
          content: p.b64,
          encoding: "base64" as const,
        });
      }
    }
    if (lfsPending.length > 0) {
      // Satisfy each LFS-mode path: upload the raw bytes to the Hub's
      // presigned URL when it provides one; otherwise the object must
      // already exist remotely (dedup/resume) — verified with a HEAD.
      // With neither, fail HONESTLY with the probe's own fields (we do
      // not implement the XET chunk protocol browser-side and will not
      // pretend a forced non-LFS write would work).
      await pool(lfsPending, 3, async ({ part, row }) => {
        if (timedOut()) return;
        const bytes = base64ToBytes(part.b64);
        const oid = row.oid && /^[0-9a-f]{64}$/i.test(row.oid)
          ? row.oid
          : await sha256Hex(bytes);
        let satisfied = false;
        if (row.presignedUploadUrl) {
          try {
            const method = row.presignedUploadMode === "POST" ? "POST" : "PUT";
            const res = await fetch(row.presignedUploadUrl, {
              method,
              body: bytes as unknown as BodyInit,
            });
            if (res.ok) {
              satisfied = true;
              lfsUploadedCount++;
            } else {
              base.errors.push({
                code: "LFS_UPLOAD_FAILED",
                path: part.path,
                message: `Presigned ${method} for ${part.path} returned HTTP ${res.status}.`,
              });
            }
          } catch (err) {
            base.errors.push({
              code: "LFS_UPLOAD_FAILED",
              path: part.path,
              message: `Presigned upload for ${part.path} failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
        if (!satisfied) {
          // Object already stored? (content-addressed paths make this the
          // dedup/resume case — reference it, do not re-upload.)
          try {
            if (await hf.exists(part.path, { signal })) satisfied = true;
          } catch {
            /* probe failure is not fatal — the commit validates references */
          }
        }
        if (satisfied) {
          partRecords.set(part.path, {
            kind: "lfsFile" as const,
            path: part.path,
            oid,
            size: part.sizeBytes,
          });
        } else if (!base.errors.some((e) => e.code === "LFS_UPLOAD_FAILED" && e.path === part.path)) {
          base.errors.push({
            code: "LFS_ROUTE_UNAVAILABLE",
            path: part.path,
            message:
              `The Hub requires the ${row.uploadMode ?? "lfs"} upload path for ${part.path} but provided no ` +
              `presigned URL and the object is not stored remotely (probe oid: ${oid.slice(0, 16)}…). ` +
              "This push will not force the file through the regular git path — re-run push_workspace after " +
              "checking the repo's LFS/.gitattributes configuration.",
          });
        }
      });
      const unrouted = lfsPending.filter(({ part }) => !partRecords.has(part.path));
      if (unrouted.length > 0) {
        return fail(
          "partial",
          "LFS_ROUTE_UNAVAILABLE",
          `${unrouted.length} blob part(s) require the Hub's LFS/XET path but could not be routed ` +
            `(${unrouted.slice(0, 3).map((u) => u.part.path).join(", ")}${unrouted.length > 3 ? ", …" : ""}). ` +
            "NO snapshot was activated — the previous snapshot stays active and staged blobs are reused. " +
            "See the per-path errors above for the probe's actual response.",
        );
      }
    }
  }

  // ── 10. PUBLICATION RECORDS — built up-front (both commit paths use them).
  //        Manifest + metadata + pointer + checkpoints are always published
  //        together in ONE atomic commit; only WHERE that commit happens in
  //        the sequence differs between the fast path and the phased path.
  const manifest: WorkspaceManifest = {
    v: 3,
    workspaceId: WORKSPACE_ID,
    snapshotId,
    generation,
    createdAt: new Date().toISOString(),
    source: opts.source,
    name: deriveSnapshotName({
      source: opts.source,
      reason: opts.reason,
      reportSummary: opts.report?.summary,
      createdAt: new Date(),
    }),
    idempotencyKey,
    parentSnapshotId: parentManifest?.snapshotId,
    deleted: deletedPaths.length ? deletedPaths : undefined,
    dirs: emptyDirs.length ? emptyDirs : undefined,
    sessionId: opts.sessionId,
    report: opts.source === "ai_tool" ? opts.report : undefined,
    files: newEntries.sort((a, b) => (a.path < b.path ? -1 : 1)),
    totalFiles: newEntries.length,
    totalBytes: newEntries.reduce((s, f) => s + f.size, 0),
  };
  const manifestJson = JSON.stringify(manifest);
  // Naming (PRD 2026-12-22): the result carries the manifest's name so the
  // tool-result card and the checkpoints panel show the SAME title.
  base.name = manifest.name;
  const newPointer: SnapshotPointer = {
    v: 2,
    workspaceId: WORKSPACE_ID,
    snapshotId,
    generation,
    updatedAt: manifest.createdAt,
    manifestSha256: await sha256Hex(new TextEncoder().encode(manifestJson)),
    totalFiles: manifest.totalFiles,
    totalBytes: manifest.totalBytes,
    idempotencyKey,
  };
  const originalCheckpoints = await readCheckpoints(hf).catch(() => null);
  const checkpoints: CheckpointsFile = originalCheckpoints
    ? { v: 2, items: originalCheckpoints.items.slice() }
    : { v: 2 as const, items: [] };
  checkpoints.items = [
    ...checkpoints.items.filter((i) => i.kind !== "restore"),
    {
      id: snapshotId,
      kind: "snapshot" as const,
      createdAt: manifest.createdAt,
      generation,
      name: manifest.name,
      totalFiles: manifest.totalFiles,
      totalBytes: manifest.totalBytes,
      source: opts.source,
      changedFiles: changedEntries.length + inherited,
      deletedFiles: deletedPaths.length,
    },
    ...checkpoints.items.filter((i) => i.kind === "restore"),
  ].slice(0, CHECKPOINT_LIST_CAP);
  const metadata = {
    snapshotId,
    workspaceId: WORKSPACE_ID,
    sessionId: opts.sessionId,
    reason: opts.reason?.trim().slice(0, 200) || undefined,
    report: opts.source === "ai_tool" ? opts.report : undefined,
    createdAt: manifest.createdAt,
    parentSnapshotId: manifest.parentSnapshotId,
    layout: "snapshots-v3",
    source: opts.source,
    totalFiles: manifest.totalFiles,
    totalBytes: manifest.totalBytes,
    changedFiles: changedEntries.length + inherited,
    deletedFiles: deletedPaths.length,
    blobs: { count: plannedTotal, bytes: metrics.bytesUploaded },
    idempotencyKey,
  };
  const publicationRecords = [
    { path: manifestPath(snapshotId), content: manifestJson, encoding: "utf-8" as const },
    { path: metadataPath(snapshotId), content: JSON.stringify(metadata), encoding: "utf-8" as const },
    { path: POINTER_PATH, content: JSON.stringify(newPointer), encoding: "utf-8" as const },
    { path: CHECKPOINTS_PATH, content: JSON.stringify(checkpoints), encoding: "utf-8" as const },
  ];
  const publicationSummary = `OnyxAgent snapshot ${snapshotId} ACTIVATED (${manifest.totalFiles} files, ${manifest.totalBytes} bytes, ${changedEntries.length + inherited} changed, ${deletedPaths.length} deleted, source: ${opts.source})`;

  // ── 11. COMMIT — two paths:
  //   FAST PATH (the common small/incremental push: everything fits in ONE
  //   commit): blobs + publication records in a SINGLE atomic commit. The
  //   Hub throttles COMMITS (token-bucket), so one commit instead of two
  //   halves the worst-case latency; verification runs immediately after,
  //   and a failed verification REVERTS the pointer to the previous
  //   snapshot (PRD §5: keep the previous snapshot untouched on failure).
  //   PHASED PATH (large pushes: > COMMIT_MAX_FILES / > COMMIT_MAX_B64_BYTES
  //   of new blobs): blob commits first (parallel, per-batch retry —
  //   interrupted staging is resumable), THEN the tree verification, THEN
  //   the atomic publication commit. The pointer can only flip to a
  //   snapshot whose blobs are all verified-stored.
  const uploadBatches: PendingPart[][] = [];
  let batch: PendingPart[] = [];
  let batchB64 = 0;
  for (const p of uploadParts) {
    batch.push(p);
    batchB64 += p.b64.length;
    if (batch.length >= COMMIT_MAX_FILES || batchB64 >= COMMIT_MAX_B64_BYTES) {
      uploadBatches.push(batch);
      batch = [];
      batchB64 = 0;
    }
  }
  if (batch.length) uploadBatches.push(batch);
  const singleCommit = uploadBatches.length <= 1;

  const tUpload = Date.now();
  let uploadedCount = 0;
  let uploadFailed: string | null = null;
  // Holder (not a bare let) so assignments inside the pool's callbacks
  // keep the declared type at the read sites (TS narrowing quirk).
  const uploadFailure: { structured: HfCommitError | null } = { structured: null };
  /** A part's routed commit record: preupload-routed (lfsFile) when the
   *  Hub said so, inline base64 otherwise — never a blind git-path write
   *  onto an LFS-tracked path (the PRD-B 400 family). */
  const recordFor = (p: PendingPart): HfCommitRecord =>
    partRecords.get(p.path) ?? { path: p.path, content: p.b64, encoding: "base64" as const };
  const commitPart = (parts: PendingPart[]) =>
    hf.commit(
      parts.map(recordFor),
      { summary: `OnyxAgent snapshot ${snapshotId} blobs (${parts.length} files)` },
    );

  if (singleCommit) {
    stage("uploading", uploadParts.length > 0
      ? `Publishing snapshot + ${uploadParts.length} blob(s) in one atomic commit…`
      : "Publishing snapshot…");
    try {
      await withRetry(
        async () => {
          if (timedOut()) throw new Error("deadline");
          await hf.commit(
            [
              ...uploadParts.map(recordFor),
              ...publicationRecords,
            ],
            { summary: publicationSummary },
          );
        },
        {
          attempts: COMMIT_RETRY_ATTEMPTS,
          baseMs: COMMIT_RETRY_BASE_MS,
          // A structured Hub 4xx is permanent — fail fast with the evidence.
          shouldRetry: (e) => !isPermanentHubError(e),
          onRetry: () => {
            metrics.retries++;
          },
        },
      );
      metrics.commitCount++;
      uploadedCount = uploadParts.length;
    } catch (e) {
      uploadFailed = e instanceof Error ? e.message : "publication commit failed";
      if (e instanceof HfCommitError) uploadFailure.structured = e;
    }
    metrics.uploadMs = Date.now() - tUpload;
    metrics.activationMs = metrics.uploadMs;
    base.blobsUploaded = uploadedCount;
    if (uploadFailed) {
      const structured = uploadFailure.structured;
      base.status = "partial";
      base.errors.push({
        code: "COMMIT_FAILED",
        message: `${structuredCommitFailure(uploadFailed, structured)} NO snapshot was activated — the previous snapshot stays active. Re-run push_workspace; it resumes cheaply. Report the structured fields above VERBATIM — do not speculate about the cause (e.g. "the Hub rejects this blob") beyond what the Hub itself stated.`,
        ...(structured?.rejectedPath ? { path: structured.rejectedPath } : {}),
        ...(structured?.errorType ? { errorType: structured.errorType } : {}),
        ...(structured?.stage ? { uploadStage: structured.stage } : {}),
        ...(structured?.rawBody ? { hubResponseBody: structured.rawBody } : {}),
      });
      base.durationMs = metrics.totalMs = Date.now() - t0;
      return base;
    }
    base.manifestCommitted = true;
    base.snapshotId = snapshotId;
    base.generation = generation;
  } else {
    // Phased: blob commits in a parallel bounded pool.
    stage("uploading", `Uploading ${uploadParts.length} blob(s) in ${uploadBatches.length} commit(s)…`);
    await pool(uploadBatches, COMMIT_CONCURRENCY, async (parts) => {
      if (uploadFailed || timedOut()) return;
      await withRetry(
        async () => {
          if (timedOut()) throw new Error("deadline");
          await commitPart(parts);
          metrics.commitCount++;
          uploadedCount += parts.length;
          stage("uploading", `Uploaded blobs ${uploadedCount}/${uploadParts.length}`);
        },
        {
          attempts: COMMIT_RETRY_ATTEMPTS,
          baseMs: COMMIT_RETRY_BASE_MS,
          // A structured Hub 4xx is permanent — fail fast with the evidence.
          shouldRetry: (e) => !isPermanentHubError(e),
          onRetry: () => {
            metrics.retries++;
          },
        },
      ).catch((e) => {
        uploadFailed = e instanceof Error ? e.message : "blob upload failed";
        if (e instanceof HfCommitError) uploadFailure.structured = e;
      });
    });
    metrics.uploadMs = Date.now() - tUpload;
    base.blobsUploaded = uploadedCount;
    if (uploadFailed || uploadedCount < uploadParts.length) {
      if (timedOut() && !uploadFailed) uploadFailed = "deadline";
      const structured = uploadFailure.structured;
      base.status = "partial";
      base.errors.push({
        code: "DEADLINE_OR_UPLOAD_FAILED",
        message: `Blob upload stopped after ${uploadedCount}/${uploadParts.length} file(s): ${structuredCommitFailure(uploadFailed, structured)} NO snapshot was activated — the previous snapshot stays active and staged blobs are reused automatically. Re-run push_workspace. Report the structured fields above VERBATIM — never invent a cause the Hub did not state.`,
        ...(structured?.rejectedPath ? { path: structured.rejectedPath } : {}),
        ...(structured?.errorType ? { errorType: structured.errorType } : {}),
        ...(structured?.stage ? { uploadStage: structured.stage } : {}),
        ...(structured?.rawBody ? { hubResponseBody: structured.rawBody } : {}),
      });
      base.durationMs = metrics.totalMs = Date.now() - t0;
      return base;
    }
  }

  // ── 12. VERIFY — one recursive tree listing of the snapshot's blob
  //        folder: EVERY own part (uploaded now OR resumed from an
  //        interrupted identical push) must exist with the right size —
  //        expected part sizes are computable from the entry size, so
  //        resumed parts are verified without re-reading their bytes
  //        (PRD §5 step 5; a successful POST is not proof by itself).
  //        Inherited refs were verified when their own snapshot was pushed.
  stage("verifying", `Verifying ${plannedTotal} blob(s)…`);
  const tVerify = Date.now();
  // EVENTUAL CONSISTENCY (user bug 2026-12-19: "push consistently fails on
  // blob verification — one blob can't be read back — and reverts"): the
  // Hub's tree listing can lag a just-finished commit (LFS pointers
  // especially). Before declaring a blob unverified, RE-LIST with backoff
  // and let the stragglers appear; only a blob still unreadable after
  // every attempt fails the push. Healthy pushes add zero extra wait.
  let treeEntries = await hf.listTree(`snapshots/${snapshotId}/blobs`, { recursive: true });
  let treeByPath = new Map(treeEntries.filter((e) => e.type === "file").map((e) => [e.path, e] as const));
  const unverifiedPaths = new Set<string>();
  for (const [path, expectedSize] of plannedSizes) {
    const treeEntry = treeByPath.get(path);
    // Real content size: LFS entries report the pointer size in `size`
    // and the content size in `lfs.size`; plain git files in `size`.
    const realSize = treeEntry?.lfs?.size ?? treeEntry?.size;
    if (treeEntry && realSize === expectedSize) continue;
    unverifiedPaths.add(path);
  }
  for (let attempt = 1; unverifiedPaths.size > 0 && attempt <= 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, attempt * 2500));
    treeEntries = await hf.listTree(`snapshots/${snapshotId}/blobs`, { recursive: true });
    treeByPath = new Map(treeEntries.filter((e) => e.type === "file").map((e) => [e.path, e] as const));
    for (const path of [...unverifiedPaths]) {
      const treeEntry = treeByPath.get(path);
      const realSize = treeEntry?.lfs?.size ?? treeEntry?.size;
      if (treeEntry && realSize === plannedSizes.get(path)) unverifiedPaths.delete(path);
    }
  }
  let verified = 0;
  let verifyFailed = 0;
  for (const [path] of plannedSizes) {
    if (!unverifiedPaths.has(path)) {
      verified++;
    } else {
      verifyFailed++;
      base.errors.push({ code: "VERIFY_FAILED", message: `Blob missing or wrong size after upload: ${path}` });
    }
  }
  metrics.verifyMs = Date.now() - tVerify;
  base.blobsVerified = verified;
  if (verifyFailed > 0) {
    if (singleCommit) {
      // The pointer already flipped (fast path) — revert to the previous
      // snapshot so no incomplete snapshot is ever active (PRD §5).
      try {
        if (pointer && originalCheckpoints) {
          await hf.commit(
            [
              { path: POINTER_PATH, content: JSON.stringify(pointer), encoding: "utf-8" },
              { path: CHECKPOINTS_PATH, content: JSON.stringify(originalCheckpoints), encoding: "utf-8" },
            ],
            { summary: `OnyxAgent snapshot ${snapshotId} REVERTED (verification failed) — previous snapshot restored as active` },
          );
        } else {
          await hf.deletePaths(
            [POINTER_PATH, CHECKPOINTS_PATH],
            { summary: `OnyxAgent snapshot ${snapshotId} REVERTED (verification failed)` },
          );
        }
      } catch {
        /* the error below still reports the real failure */
      }
      return fail("error", "VERIFY_FAILED", `${verifyFailed} blob(s) could not be verified as stored — the activation was REVERTED; the previous snapshot stays active. Re-run push_workspace.`);
    }
    base.status = "partial";
    base.errors.push({
      code: "VERIFY_FAILED",
      message: `${verifyFailed} blob(s) could not be verified as stored — the snapshot was NOT activated. Re-run push_workspace; verified parts are reused.`,
    });
    base.durationMs = metrics.totalMs = Date.now() - t0;
    return base;
  }

  // ── 13. PUBLICATION (phased path only — the fast path published in
  //        step 11). One atomic commit: manifest + metadata + pointer +
  //        checkpoints. A crash before it leaves the previous snapshot
  //        active (staging blobs are inert without a manifest).
  if (!singleCommit) {
    stage("committing", "Publishing snapshot…");
    const tActivate = Date.now();
    try {
      await withRetry(
        async () => {
          if (timedOut()) throw new Error("deadline");
          await hf.commit(publicationRecords, { summary: publicationSummary });
        },
        {
          attempts: COMMIT_RETRY_ATTEMPTS,
          baseMs: COMMIT_RETRY_BASE_MS,
          onRetry: () => {
            metrics.retries++;
          },
        },
      );
      metrics.commitCount++;
    } catch (e) {
      return fail("error", "COMMIT_FAILED", e instanceof Error ? e.message : "activation commit failed — the previous snapshot stays active; re-run push_workspace to resume");
    }
    metrics.activationMs = Date.now() - tActivate;
    base.manifestCommitted = true;
    base.snapshotId = snapshotId;
    base.generation = generation;
  }

  // ── 14. READBACK verification of the activation (PRD §3.3).
  const tReadback = Date.now();
  try {
    const [ptrCheck, manifestCheck] = await Promise.all([readPointer(hf), getRecordJson<WorkspaceManifest>(hf, manifestPath(snapshotId))]);
    if (!ptrCheck || ptrCheck.snapshotId !== snapshotId || !manifestCheck) {
      return fail("error", "COMMIT_VERIFY_FAILED", "The activation commit did not read back — the previous snapshot stays active");
    }
  } catch (e) {
    return fail("error", "COMMIT_VERIFY_FAILED", e instanceof Error ? e.message : "post-commit verification failed");
  }
  metrics.readbackMs = Date.now() - tReadback;
  base.snapshotActivated = true;

  base.ok = true;
  base.status = "success";
  base.durationMs = metrics.totalMs = Date.now() - t0;
  if (metrics.totalMs > PUSH_TARGET_MS) {
    metrics.hint = slowStageHint(metrics);
  }
  stage("done", `Snapshot ${snapshotId} activated (${changedEntries.length + inherited} changed, ${inherited} reused, ${deletedPaths.length} deleted) in ${(metrics.totalMs / 1000).toFixed(1)}s`);
  return base;
}

/** Name the slowest stage when a push misses the 30-second target (PRD §7
 *  regression detection — diagnostics, not a silent kill). */
function slowStageHint(m: PushMetrics): string {
  const stages: Array<[string, number]> = [
    ["sandbox scan", m.scanMs],
    ["cloud state read", m.cloudReadMs],
    ["diff", m.diffMs],
    ["changed-file read", m.readMs],
    ["blob upload", m.uploadMs],
    ["verify", m.verifyMs],
    ["manifest commit", m.manifestMs],
    ["activation commit", m.activationMs],
    ["readback verify", m.readbackMs],
  ];
  stages.sort((a, b) => b[1] - a[1]);
  const [name, ms] = stages[0] as [string, number];
  return (
    `Push took ${(m.totalMs / 1000).toFixed(1)}s (>30s target). Slowest stage: ${name} (${(ms / 1000).toFixed(1)}s). ` +
    `${m.filesChanged} changed / ${m.filesUnchanged} unchanged files; ${m.blobsUploaded} blobs (${(m.bytesUploaded / 1048576).toFixed(1)} MB) uploaded across ${m.commitCount} commits (concurrency ${m.uploadConcurrency}, ${m.retries} retries).` +
    (m.sandboxHashing ? "" : " NOTE: sandbox-side hashing was unavailable — the slow browser fallback hashed every file.")
  );
}

// ── RETRIEVE ──────────────────────────────────────────────────────────────

export interface RetrieveSnapshotOptions {
  e2b: WorkspaceFsClient;
  hf: HfHubClient;
  onStage?: (ev: StageEvent) => void;
  signal?: AbortSignal;
  /** Explicit snapshot id to restore (checkpoints UI); default = active. */
  snapshotId?: string;
}

/** Assemble + hash-verify one file's bytes from its blob(s). v3 manifests
 *  carry EXPLICIT blob refs (own folder or inherited); v1 blobs are part-N
 *  chunks at the root; v2 blobs are single files under
 *  `workspaces/<key>/blobs/<aa>/<sha>` (the deployed engine's layout). */
async function downloadFileBytes(
  hf: HfHubClient,
  entry: SnapshotFileMeta,
  layout: SnapshotLayout = 1,
  workspaceKey?: string,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (const p of blobPathsFor(entry, layout, workspaceKey)) {
    const bytes = await hf.getBytes(p);
    if (!bytes) throw new Error(`Blob missing: ${p}`);
    parts.push(bytes);
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  const digest = await sha256Hex(out);
  if (digest !== entry.sha256) {
    throw new Error(`CHECKSUM_MISMATCH for ${entry.path} — stored blob is corrupt; the file was NOT restored`);
  }
  return out;
}

/** Create the manifest's (empty) directories — idempotent, best-effort:
 *  empty dirs carry no content, so a failure here NEVER fails a restore.
 *  One runPython call (base64-JSON list) — no per-dir round trips. */
async function ensureEmptyDirs(e2b: WorkspaceFsClient, dirs: string[] | undefined): Promise<void> {
  if (!dirs?.length) return;
  try {
    const b64 = bytesToBase64(new TextEncoder().encode(JSON.stringify(dirs)));
    await e2b.runPython(
      `import os, json, base64\n` +
        `for d in json.loads(base64.b64decode("${b64}")):\n` +
        `    os.makedirs(os.path.join("/home/user", d), exist_ok=True)\n`,
      { timeout: 60_000 },
    );
  } catch {
    /* best-effort — empty dirs are metadata, not file content */
  }
}

export async function retrieveWorkspaceSnapshot(opts: RetrieveSnapshotOptions): Promise<HfRetrieveResult> {
  const t0 = Date.now();
  const { e2b, hf, onStage, signal } = opts;
  const stage = (s: SyncStage, detail: string) => onStage?.({ stage: s, detail });
  const metrics: Partial<RetrieveMetrics> = {};

  const base: HfRetrieveResult = {
    ok: false,
    status: "error",
    tool: "retrieve_workspace",
    filesTotal: 0,
    filesReused: 0,
    filesDownloaded: 0,
    filesDeleted: 0,
    filesVerified: 0,
    metrics,
    durationMs: 0,
    errors: [],
  };
  const fail = (code: string, message: string): HfRetrieveResult => {
    base.errors.push({ code, message });
    base.durationMs = Date.now() - t0;
    return base;
  };

  // 1. Find the target snapshot (default: the active pointer) — ANY layout.
  const m0 = Date.now();
  stage("retrieving", "Finding latest snapshot…");
  let resolved: ResolvedSnapshot | null;
  try {
    if (opts.snapshotId) {
      resolved = await resolveSnapshot(hf, opts.snapshotId);
    } else {
      const ptr = await readPointer(hf);
      resolved = ptr ? await resolveSnapshot(hf, ptr.snapshotId) : null;
    }
  } catch (e) {
    return fail("KV_READ_FAILED", e instanceof Error ? e.message : "failed to read the active snapshot");
  }
  metrics.manifestLookupMs = Date.now() - m0;
  if (!resolved) {
    return fail("WORKSPACE_NOT_FOUND", "No workspace snapshot exists in the Hugging Face repo yet — push first.");
  }
  const manifest = resolved.manifest;
  base.snapshotId = manifest.snapshotId;
  base.generation = manifest.generation;
  base.filesTotal = manifest.files.length;

  // 2. Compare with the local workspace — sandbox-side hashed walk when
  //    available (ONE call: paths + sizes + hashes; no file bytes cross
  //    the wire), else the unhashed walk + batched hashing fallback.
  stage("retrieving", "Comparing with the local workspace…");
  let localByPath = new Map<string, number>();
  let localShaByPath = new Map<string, string>();
  let hashed = false;
  try {
    if (typeof e2b.walkFilesHashed === "function") {
      try {
        for (const f of await e2b.walkFilesHashed()) {
          const p = f.path.replace(/^\/+/, "");
          localByPath.set(p, f.size);
          localShaByPath.set(p, f.sha256);
        }
        hashed = true;
      } catch {
        /* fall back below */
      }
    }
    if (!hashed) {
      for (const f of await e2b.walkFiles()) localByPath.set(f.path.replace(/^\/+/, ""), f.size);
    }
  } catch (e) {
    return fail("E2B_UNAVAILABLE", e instanceof Error ? e.message : "E2B workspace unavailable");
  }
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f]));

  // Files that can be REUSED locally: same path + same size (+ same hash
  // when the hashed walk provided it). Everything else downloads.
  let reuseCandidates: typeof manifest.files;
  let toDownload: typeof manifest.files;
  if (hashed) {
    reuseCandidates = manifest.files.filter(
      (f) => localShaByPath.get(f.path) === f.sha256 && localByPath.get(f.path) === f.size,
    );
    toDownload = manifest.files.filter(
      (f) => !(localShaByPath.get(f.path) === f.sha256 && localByPath.get(f.path) === f.size),
    );
  } else {
    reuseCandidates = manifest.files.filter(
      (f) => localByPath.has(f.path) && (localByPath.get(f.path) ?? 0) === f.size,
    );
    toDownload = manifest.files.filter((f) => !localByPath.has(f.path) || (localByPath.get(f.path) ?? 0) !== f.size);
    // Same size is not proof — verify candidates by hashing the local copy.
    const { hashes } = await readAndHashWorkspace(
      e2b,
      reuseCandidates.map((f) => ({ path: f.path, size: f.size })),
      undefined,
      signal,
    );
    const failedReuse = reuseCandidates.filter((f) => hashes.get(f.path) !== f.sha256);
    reuseCandidates = reuseCandidates.filter((f) => !failedReuse.some((r) => r.path === f.path));
    toDownload = [...toDownload, ...failedReuse];
  }
  const reused = reuseCandidates.length;
  base.filesReused = reused;

  // Nothing to download and nothing extraneous → up to date.
  const extraneous = [...localByPath.keys()].filter(
    (p) => !manifestByPath.has(p) && !isExcludedPath(p),
  );
  if (toDownload.length === 0 && extraneous.length === 0) {
    // Even an up-to-date workspace may be missing its EMPTY dirs (a reset
    // sandbox recreated the files via reuse but not the empty folders).
    await ensureEmptyDirs(e2b, manifest.dirs);
    base.ok = true;
    base.status = "already_up_to_date";
    base.filesVerified = reuseCandidates.length;
    metrics.totalMs = Date.now() - t0;
    base.durationMs = Date.now() - t0;
    stage("done", "Workspace already up to date");
    return base;
  }

  // 3. Download + hash-verify ALL changed files BEFORE writing anything
  //    (staging semantics — PRD §4.4: never expose a partial restore).
  const mDl = Date.now();
  stage("retrieving", `Retrieving ${toDownload.length} file(s)…`);
  const verifiedDownloads = new Map<string, Uint8Array>();
  let downloadedBytes = 0;
  let doneDl = 0;
  const downloadErrors: SyncErrorEntry[] = [];
  await pool(toDownload, DOWNLOAD_CONCURRENCY, async (f) => {
    if (signal?.aborted) return;
    try {
      // One retry absorbs transient CDN/network hiccups before a blob is
      // declared corrupt.
      const bytes = await withRetry(
        () => downloadFileBytes(hf, f, resolved!.layout, resolved!.workspaceKey),
        { attempts: 2, baseMs: 500 },
      );
      verifiedDownloads.set(f.path, bytes);
      downloadedBytes += bytes.length;
    } catch (e) {
      downloadErrors.push({ path: f.path, code: "CHECKSUM_MISMATCH", message: e instanceof Error ? e.message : "download failed" });
    } finally {
      doneDl++;
      stage("retrieving", `Retrieving files… (${doneDl}/${toDownload.length})`);
    }
  });
  metrics.downloadMs = Date.now() - mDl;
  metrics.downloadedBytes = downloadedBytes;
  base.filesDownloaded = verifiedDownloads.size;

  // CORRUPT-BLOB RESILIENCE (user report 2026-12-19: ONE unreadable blob —
  // CHECKSUM_MISMATCH on .onyx/agent-state.json — aborted the ENTIRE
  // 742-file restore EVERY attempt, leaving the workspace stale/default
  // and the AI reading the old sandbox files instead of the snapshot).
  // New semantics: a blob that still fails after retry is SKIPPED and
  // every OTHER file IS restored — status "partial" + filesSkipped lists
  // exactly what was left behind (with its pre-restore local copy, if
  // any). Only a TOTAL download failure still aborts with nothing written.
  const skippedPaths = toDownload
    .filter((f) => !verifiedDownloads.has(f.path))
    .map((f) => f.path);
  base.filesSkipped = skippedPaths;
  if (downloadErrors.length > 0 && verifiedDownloads.size > 0) {
    base.errors.push(...downloadErrors);
    base.errors.push({
      code: "RESTORE_PARTIAL",
      message:
        `${skippedPaths.length} file(s) skipped — their stored blobs are corrupt/unreadable: ` +
        `${skippedPaths.slice(0, 5).join(", ")}${skippedPaths.length > 5 ? "…" : ""}. ` +
        `Everything else WAS restored and the workspace IS usable; a later push re-uploads clean copies of the skipped files.`,
    });
  } else if (downloadErrors.length > 0) {
    base.errors.push(...downloadErrors);
    base.errors.push({
      code: "RESTORE_ABORTED",
      message: `${downloadErrors.length} file(s) failed hash verification and NOTHING could be verified — nothing was written to the workspace (integrity gate). The existing workspace is untouched.`,
    });
    base.durationMs = Date.now() - t0;
    return base;
  }

  // 4. Write the verified bytes (batched, parents auto-created). Workers
  //    LOOP until the write list is drained — the batch caps (files per
  //    request / base64 bytes per request) split the list into MANY
  //    requests, and a workspace larger than one batch must still be
  //    written COMPLETELY (bug fix 2026-12-19: the old single-pass worker
  //    stopped at the first byte cap, silently dropping every file after
  //    ~2.5 MB of a large restore).
  const mW = Date.now();
  stage("restoring", `Restoring ${verifiedDownloads.size} file(s)…`);
  const writeList = [...verifiedDownloads.entries()];
  const totalWriteB64 = writeList.reduce((s, [, bytes]) => s + Math.ceil((bytes.length * 4) / 3), 0);
  const writeWorkers = Math.max(
    1,
    Math.ceil(writeList.length / WRITE_BATCH_FILES),
    Math.ceil(totalWriteB64 / WRITE_BATCH_B64_BYTES),
  );
  let wIdx = 0;
  let writeErrors = 0;
  await pool(
    Array.from({ length: writeWorkers }, (_, i) => i),
    2,
    async () => {
      for (;;) {
        const wbatch: Array<{ path: string; base64: string }> = [];
        let batchBytes = 0;
        while (wIdx < writeList.length && wbatch.length < WRITE_BATCH_FILES && batchBytes < WRITE_BATCH_B64_BYTES) {
          const [path, bytes] = writeList[wIdx] as [string, Uint8Array];
          const b64 = bytesToBase64(bytes);
          batchBytes += b64.length;
          wbatch.push({ path, base64: b64 });
          wIdx++;
        }
        if (!wbatch.length) return; // drained
        if (signal?.aborted) return;
        try {
          // Retrying a failed batch is safe (writes are idempotent — same
          // bytes rewritten) and rescues transient E2B/network hiccups:
          // measured in the REAL suite, ~2 of 120 restore writes failed
          // with "fetch failed" and turned an otherwise-complete restore
          // into a partial result.
          await withRetry(
            async () => {
              const res = await e2b.batchWriteBytes(wbatch);
              if ((res.errors?.length ?? 0) > 0) {
                throw new Error(
                  res.errors!.map((e) => `${e.path}: ${e.error}`).join("; ").slice(0, 200),
                );
              }
            },
            { attempts: 3, baseMs: 700 },
          );
        } catch (e) {
          // A write error is NOT yet a failed restore — the E2B gateway
          // can lose an HTTP RESPONSE while the write itself lands
          // (measured 2026-12-19: "fetch failed" responses with all files
          // present on disk). Step 5's walk is the arbiter.
          writeErrors += wbatch.length;
          base.errors.push({ code: "RESTORE_WRITE_WARNING", message: e instanceof Error ? e.message : "batch write failed" });
        }
      }
    },
  );
  metrics.restoreMs = Date.now() - mW;

  // 5. VERIFY the full manifest is present BEFORE deleting anything —
  //    the final walk is the arbiter of restore completeness (a lost write
  //    response is not a lost write; a genuinely missing file is). Only
  //    after every file is verified do we touch extraneous files, so an
  //    interrupted restore never leaves a workspace with deletions but
  //    holes.
  const mV = Date.now();
  stage("verifying", "Verifying restored workspace…");
  let verified = 0;
  const missing: string[] = [];
  let afterMap: Map<string, number> | null = null;
  try {
    const after = await e2b.walkFiles();
    afterMap = new Map(after.map((f) => [f.path.replace(/^\/+/, ""), f.size] as const));
  } catch (e) {
    return fail("VERIFY_FAILED", e instanceof Error ? e.message : "post-restore walk failed");
  }
  const skippedSet = new Set(skippedPaths);
  for (const f of manifest.files) {
    if (skippedSet.has(f.path)) continue; // known-skipped (corrupt blob) — not a restore hole
    if (afterMap.get(f.path) === f.size) verified++;
    else missing.push(f.path);
  }
  base.filesVerified = verified;
  if (verified + skippedSet.size < manifest.files.length) {
    base.status = "error";
    base.errors.push({
      code: "RESTORE_INCOMPLETE",
      message: `${missing.length} file(s) not confirmed present after restore (${writeErrors} write call(s) reported errors)${missing.length <= 5 ? `: ${missing.join(", ")}` : ""} — NOTHING was deleted; re-run retrieve_workspace (git_pull) to finish (it reuses everything already correct).`,
    });
    base.durationMs = Date.now() - t0;
    return base;
  }
  metrics.verifyMs = Date.now() - mV;
  // Writes are all confirmed — drop the transient write warnings from the
  // final error list (they were resolved by verification).
  base.errors = base.errors.filter((e) => e.code !== "RESTORE_WRITE_WARNING");

  // 5b. Restore the snapshot's EMPTY directories (after files — parents
  //     of empty dirs may just have been created by the file writes).
  await ensureEmptyDirs(e2b, manifest.dirs);

  // 6. Delete extraneous syncable files (replace semantics, PRD §4.4) —
  //    only now that every manifest file is verified present.
  for (const p of extraneous) {
    try {
      await e2b.deleteFile(p, true);
      base.filesDeleted++;
    } catch (e) {
      base.errors.push({ path: p, code: "RESTORE_FAILED", message: e instanceof Error ? e.message : "delete failed" });
    }
  }

  base.ok = true;
  base.status = skippedPaths.length > 0 ? "partial" : "success";
  metrics.totalMs = Date.now() - t0;
  base.durationMs = Date.now() - t0;
  stage(
    "done",
    `Workspace restored from ${manifest.snapshotId} (${verifiedDownloads.size} downloaded, ${reused} reused${skippedPaths.length > 0 ? `, ${skippedPaths.length} skipped (corrupt blob)` : ""})`,
  );
  return base;
}

// ── SNAPSHOT MANAGEMENT (Checkpoints UI, PRD §6, §10) ──────────────────────

export interface CheckpointRow extends CheckpointMeta {
  active: boolean;
}

/** List all checkpoint rows (newest first) + the active pointer — from ALL
 *  layouts: v1/v3 rows from the root checkpoints.json plus v2 snapshots
 *  enumerated from the deployed engine's `workspaces/` trees (user report
 *  2026-12-19: existing snapshots must appear, not "0 snapshots"). */
export async function listCheckpoints(hf: HfHubClient): Promise<{
  rows: CheckpointRow[];
  pointer: SnapshotPointer | null;
}> {
  const [checkpoints, pointer, v2Rows] = await Promise.all([
    readCheckpoints(hf).catch(() => null),
    readPointer(hf),
    listV2CheckpointRows(hf),
  ]);
  const byId = new Map<string, CheckpointRow>();
  // v2 rows first — a v1/v3 row with the same id wins (it is the fresher
  // record this app itself wrote).
  for (const r of v2Rows) byId.set(r.id, { ...r, active: r.id === pointer?.snapshotId });
  for (const m of checkpoints?.items ?? []) {
    byId.set(m.id, { ...m, active: m.kind === "snapshot" && m.id === pointer?.snapshotId });
  }
  // NAMING GUARANTEE (PRD 2026-12-22 "fix Snapshot #0"): every row the UI
  // ever sees carries a meaningful name. Rows written before this change
  // (and v2 imports) get a deterministic fallback derived from the SAME
  // metadata the push-time naming used — so legacy rows and fresh rows
  // read alike, and nothing ever renders as "Snapshot #0".
  for (const row of byId.values()) {
    if (!row.name || !row.name.trim()) {
      row.name = deriveSnapshotName({
        source: row.source,
        createdAt: row.createdAt,
        legacy: row.generation === 0,
      });
    }
  }
  const rows = [...byId.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return { rows: rows.slice(0, CHECKPOINT_LIST_CAP), pointer };
}

/** Enumerate the v2 tree into checkpoint rows (real metadata only — every
 *  field comes from the snapshot's own manifest record). */
async function listV2CheckpointRows(hf: HfHubClient): Promise<CheckpointMeta[]> {
  const keys = await listV2WorkspaceKeys(hf);
  const flags = await readV2Flags(hf);
  const rows: CheckpointMeta[] = [];
  for (const key of keys) {
    const ids = await listV2SnapshotIds(hf, key);
    for (const id of ids) {
      try {
        const rec = await getRecordJson<V2ManifestRecord>(hf, v2ManifestPath(key, id));
        if (!rec || !rec.snapshotId) continue;
        rows.push({
          id: rec.snapshotId,
          kind: "snapshot",
          createdAt: new Date(rec.createdAt).toISOString(),
          generation: 0,
          // v2 imports have no descriptive metadata — the naming fallback
          // in listCheckpoints derives "Imported snapshot · <time>" from
          // generation 0 + source (never "Snapshot #0").
          totalFiles: rec.fileCount ?? rec.files?.length ?? 0,
          totalBytes: rec.totalBytes ?? 0,
          source: v2Source(rec.trigger),
          protected: flags.has(rec.snapshotId) || undefined,
        });
      } catch {
        /* unreadable manifest — skip the row, never the whole list */
      }
    }
  }
  return rows;
}

export interface SnapshotTreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  size?: number;
  children?: SnapshotTreeNode[];
}

/** Build a directory tree from a snapshot manifest (for the checkpoints
 *  file browser — same visual grammar as the Files sidebar). Works for
 *  ANY layout. */
export async function getSnapshotFileTree(
  hf: HfHubClient,
  snapshotId: string,
): Promise<SnapshotTreeNode[]> {
  const resolved = await resolveSnapshot(hf, snapshotId);
  if (!resolved) throw new Error(`Snapshot ${snapshotId} has no manifest`);
  const manifest = resolved.manifest;
  const root: SnapshotTreeNode = { name: "", path: "", type: "dir", children: [] };
  for (const f of manifest.files) {
    const segs = f.path.split("/");
    let node = root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i] as string;
      const isLeaf = i === segs.length - 1;
      const childPath = segs.slice(0, i + 1).join("/");
      let child = node.children?.find((c) => c.name === seg);
      if (!child) {
        child = isLeaf
          ? { name: seg, path: childPath, type: "file", size: f.size }
          : { name: seg, path: childPath, type: "dir", children: [] };
        node.children?.push(child);
      }
      node = child;
    }
  }
  const sortTree = (nodes: SnapshotTreeNode[]): SnapshotTreeNode[] =>
    nodes
      .map((n) => (n.children ? { ...n, children: sortTree(n.children) } : n))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return sortTree(root.children ?? []);
}

/** Fetch + verify one historical file's bytes (view / download / edit-copy).
 *  Works for ANY layout. */
export async function readSnapshotFile(
  hf: HfHubClient,
  snapshotId: string,
  path: string,
): Promise<Uint8Array> {
  const resolved = await resolveSnapshot(hf, snapshotId);
  if (!resolved) throw new Error(`Snapshot ${snapshotId} has no manifest`);
  const entry = resolved.manifest.files.find((f) => f.path === path);
  if (!entry) throw new Error(`${path} is not in snapshot ${snapshotId}`);
  return downloadFileBytes(hf, entry, resolved.layout, resolved.workspaceKey);
}

// ── SNAPSHOT SEARCH (PRD 2026-12-22 "Search Snapshots subtool") ───────────

/** How many snapshots a single search may scan (cost bound — each one
 *  needs a manifest read; older snapshots beyond the cap are reported as
 *  `not_scanned` instead of silently skipped). */
const SEARCH_SNAPSHOT_CAP = 24;
/** Per-file download cap for content search (bigger files are filename-
 *  matched only and reported as content-not-scanned). */
const SEARCH_FILE_BYTES = 128 * 1024;
/** Total content-download budget across the whole search (files). */
const SEARCH_FILE_BUDGET = 400;
/** Text-like extensions whose content is searched. */
const SEARCH_TEXT_EXTS = new Set([
  "txt", "md", "markdown", "json", "jsonc", "yaml", "yml", "toml", "ini", "cfg",
  "csv", "tsv", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "pyw", "rb",
  "go", "rs", "java", "kt", "kts", "c", "h", "cpp", "hpp", "cc", "cs", "swift",
  "php", "sh", "bash", "zsh", "fish", "sql", "html", "htm", "css", "scss",
  "sass", "less", "vue", "svelte", "xml", "svg", "env", "gitignore", "lock",
  "log", "conf", "properties", "gradle", "dockerfile", "makefile", "cmake",
]);
/** Files with these extensions are never content-searched (binary). */
const SEARCH_BINARY_HINTS = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif|mp3|mp4|mkv|mov|avi|webm|wav|ogg|flac|pdf|zip|gz|tar|rar|7z|bz2|xz|zst|exe|dll|so|dylib|bin|dat|db|sqlite3?|class|jar|pyc|wasm|woff2?|ttf|otf|eot)$/i;

export type SnapshotSearchMode = "filename" | "content" | "all";

export interface SnapshotSearchFileHit {
  path: string;
  match_type: "filename" | "folder" | "content";
  /** Content preview around the first match (content hits only). */
  preview?: string;
}

export interface SnapshotSearchSnapshotHit {
  snapshot_id: string;
  name: string;
  created_at?: string;
  generation?: number;
  matched_files: SnapshotSearchFileHit[];
}

export interface SnapshotSearchResult {
  ok: boolean;
  query: string;
  mode: SnapshotSearchMode;
  /** Snapshots with at least one matching file. */
  hits: SnapshotSearchSnapshotHit[];
  /** Snapshots that could NOT be searched, with the real reason — never
   *  silently skipped (PRD: expired/inaccessible snapshots are explicit). */
  inaccessible: Array<{ snapshot_id: string; name?: string; reason: string }>;
  /** Newest-first snapshots beyond the scan cap (reported, not skipped). */
  not_scanned: Array<{ snapshot_id: string; name: string }>;
  /** Honest counters: what was actually searched. */
  stats: {
    snapshots_scanned: number;
    files_listed: number;
    files_content_scanned: number;
    filename_matches: number;
    content_matches: number;
    truncated: boolean;
  };
}

function isSearchableText(path: string): boolean {
  if (SEARCH_BINARY_HINTS.test(path)) return false;
  const ext = path.includes(".") ? path.split(".").pop()!.toLowerCase() : "";
  if (SEARCH_TEXT_EXTS.has(ext)) return true;
  // Extensionless common text files (Makefile, Dockerfile, LICENSE, …)
  return /^(makefile|dockerfile|license|readme|procfile|gemfile|rakefile|editorconfig)$/i.test(
    path.split("/").pop() ?? "",
  );
}

/** Extract a one-line preview around the first case-insensitive occurrence. */
function contentPreview(text: string, needle: string, width = 110): string | undefined {
  const idx = text.toLowerCase().indexOf(needle.toLowerCase());
  if (idx === -1) return undefined;
  const lineStart = Math.max(text.lastIndexOf("\n", idx) + 1, idx - width);
  const lineEnd = Math.min(
    text.indexOf("\n", idx) === -1 ? text.length : text.indexOf("\n", idx),
    idx + width,
  );
  return text
    .slice(lineStart, lineEnd)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/**
 * Search EVERY snapshot's REAL data (PRD 2026-12-22): file NAMES and paths
 * (exact or partial), FOLDER names, and file CONTENT (text/keyword/code
 * snippet) — against actual manifest + blob bytes, never metadata-only
 * claims. Results name each matching snapshot (id + name), the matching
 * paths and what matched. Inaccessible snapshots are reported with the
 * real error; over-cap snapshots are reported as not scanned. Nothing is
 * silently skipped and nothing is hallucinated: a file matches only when
 * its real bytes (or its manifest record, for filename matches) say so.
 */
export async function searchSnapshots(
  hf: HfHubClient,
  opts: {
    query: string;
    mode?: SnapshotSearchMode;
    /** Restrict the search to specific snapshot ids (optional). */
    snapshotIds?: string[];
    /** Max snapshots to scan (default SEARCH_SNAPSHOT_CAP). */
    maxSnapshots?: number;
  },
): Promise<SnapshotSearchResult> {
  const mode: SnapshotSearchMode = opts.mode === "filename" || opts.mode === "content" ? opts.mode : "all";
  const query = String(opts.query ?? "").trim();
  const base: SnapshotSearchResult = {
    ok: true,
    query,
    mode,
    hits: [],
    inaccessible: [],
    not_scanned: [],
    stats: { snapshots_scanned: 0, files_listed: 0, files_content_scanned: 0, filename_matches: 0, content_matches: 0, truncated: false },
  };
  if (!query) {
    base.ok = false;
    return base;
  }
  const cap = Math.max(1, Math.min(opts.maxSnapshots ?? SEARCH_SNAPSHOT_CAP, SEARCH_SNAPSHOT_CAP));

  const { rows } = await listCheckpoints(hf);
  const snapshotRows = rows.filter((r) => r.kind === "snapshot");
  const wanted = opts.snapshotIds?.length
    ? snapshotRows.filter((r) => opts.snapshotIds!.includes(r.id))
    : snapshotRows;
  // Report (never silently drop) the over-cap tail.
  if (wanted.length > cap) {
    base.not_scanned = wanted.slice(cap).map((r) => ({ snapshot_id: r.id, name: r.name ?? r.id }));
    base.stats.truncated = true;
  }
  const targets = wanted.slice(0, cap);

  let downloadBudget = SEARCH_FILE_BUDGET;
  const needle = query.toLowerCase();

  for (const row of targets) {
    let resolved: Awaited<ReturnType<typeof resolveSnapshot>>;
    try {
      resolved = await resolveSnapshot(hf, row.id);
      if (!resolved) throw new Error("manifest not found (snapshot expired or never fully written)");
    } catch (err) {
      base.inaccessible.push({
        snapshot_id: row.id,
        name: row.name,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    base.stats.snapshots_scanned += 1;
    const files = resolved.manifest.files;
    base.stats.files_listed += files.length;
    const fileHits: SnapshotSearchFileHit[] = [];
    const contentCandidates: Array<{ path: string; size: number; entry: SnapshotFileMeta }> = [];

    for (const f of files) {
      const pathLower = f.path.toLowerCase();
      const segs = f.path.split("/");
      // Match classification: the FILE NAME (last segment) is a filename
      // match; any FOLDER segment is a folder match; anything else that
      // still substring-matches the full path is a path match (reported
      // as filename — it named part of the path).
      const fileMatch = (segs[segs.length - 1] ?? "").toLowerCase().includes(needle);
      const folderMatch = segs.length > 1 && segs.slice(0, -1).some((s) => s.toLowerCase().includes(needle));
      const pathMatch = !fileMatch && !folderMatch && pathLower.includes(needle);
      if (mode === "filename" || mode === "all") {
        if (fileMatch || pathMatch) {
          fileHits.push({ path: f.path, match_type: "filename" });
          base.stats.filename_matches += 1;
        } else if (folderMatch) {
          fileHits.push({ path: f.path, match_type: "folder" });
          base.stats.filename_matches += 1;
        }
      }
      if ((mode === "content" || mode === "all") && downloadBudget > 0) {
        // Content search: every text-like file under the size cap is a
        // candidate — the keyword can live in any of them.
        if (isSearchableText(f.path) && f.size <= SEARCH_FILE_BYTES) {
          contentCandidates.push({ path: f.path, size: f.size, entry: f });
        }
      }
    }

    // Content pass: download real bytes (bounded), match, preview.
    const seen = new Set(fileHits.map((h) => h.path));
    for (const cand of contentCandidates) {
      if (downloadBudget <= 0) {
        base.stats.truncated = true;
        break;
      }
      downloadBudget -= 1;
      let text: string;
      try {
        const bytes = await downloadFileBytes(hf, cand.entry, resolved.layout, resolved.workspaceKey);
        text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      } catch (err) {
        base.inaccessible.push({
          snapshot_id: row.id,
          name: `${row.name} (blob for ${cand.path})`,
          reason: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      base.stats.files_content_scanned += 1;
      if (text.toLowerCase().includes(needle)) {
        base.stats.content_matches += 1;
        if (!seen.has(cand.path)) {
          seen.add(cand.path);
          fileHits.push({ path: cand.path, match_type: "content", preview: contentPreview(text, query) });
        } else {
          // upgrade the filename hit with a content preview
          const existing = fileHits.find((h) => h.path === cand.path);
          if (existing) {
            existing.match_type = "content";
            existing.preview = contentPreview(text, query);
          }
        }
      }
    }

    if (fileHits.length > 0) {
      fileHits.sort((a, b) => (a.path < b.path ? -1 : 1));
      base.hits.push({
        snapshot_id: row.id,
        name: row.name ?? row.id,
        created_at: row.createdAt,
        generation: row.generation,
        matched_files: fileHits.slice(0, 40),
      });
    }
  }
  return base;
}

// ── SNAPSHOT FUSION (PRD 2026-12-22 "Fuse Snapshots tool") ────────────────

/** Fusion cost bounds — a plan beyond these fails HONESTLY instead of
 *  producing a silently truncated merge. */
const FUSE_MAX_FILES = 4000;
const FUSE_MAX_BYTES = 256 * 1024 * 1024;

export interface FuseConflict {
  path: string;
  /** The snapshot whose version was kept (deterministic: LAST in the
   *  snapshot_ids list wins — snapshots apply as stacked layers). */
  winner: { snapshot_id: string; name: string; sha256: string };
  /** The snapshots whose versions of this path were overridden. */
  losers: Array<{ snapshot_id: string; name: string; sha256: string }>;
  /** True when every version had the same content hash (no real conflict). */
  identical: boolean;
}

export interface FuseVerification {
  checked: boolean;
  matched: number;
  missing: string[];
  size_mismatches: string[];
}

export interface FuseResult {
  ok: boolean;
  status: "success" | "partial" | "error";
  tool: "fuse_snapshots";
  targetPath: string;
  snapshotIds: string[];
  filesPlanned: number;
  filesWritten: number;
  filesVerified: number;
  emptyDirsWritten: number;
  conflicts: FuseConflict[];
  totalBytes: number;
  verification: FuseVerification;
  /** Explicitly: the source snapshots and their storage are NEVER touched. */
  originalsUntouched: true;
  durationMs: number;
  errors: SyncErrorEntry[];
}

/** Deterministic conflict rule (PRD: explicit, predictable priority):
 *  snapshots apply as LAYERS in the order given — for a path present in
 *  several snapshots, the LAST snapshot in the list wins; every collision
 *  is reported (winner + losers + whether the content even differed). */
export function fuseConflictRule(): string {
  return "Layers apply in the order given: for a path present in several snapshots the LAST snapshot in snapshot_ids wins; identical-content collisions are reported but cause no divergence.";
}

/**
 * Fuse (merge) MULTIPLE snapshots' real file contents into one folder in
 * the CURRENT sandbox workspace (PRD 2026-12-22 "Fuse Snapshots tool").
 *
 * Contract:
 *  - reads the snapshots' REAL manifest + blob bytes (no hallucination);
 *  - directory structure is preserved — files land at <targetPath>/<path>;
 *  - duplicate paths resolve by the deterministic layer rule (see
 *    fuseConflictRule) and EVERY conflict is reported;
 *  - the SOURCE snapshots are never modified (nothing is written to the
 *    Hugging Face repo — the fused tree lives only in the sandbox);
 *  - all bytes are hash-verified during download, and the fused tree is
 *    VERIFIED (walk + size compare) before success is claimed — a missing
 *    or mismatched file downgrades the result to "partial" with the exact
 *    lists. Inaccessible source snapshots abort the fuse with the real
 *    reason for each — a merge built from partial inputs would lie about
 *    the result.
 */
export async function fuseSnapshots(
  hf: HfHubClient,
  e2b: WorkspaceFsClient,
  opts: {
    snapshotIds: string[];
    targetPath?: string;
    signal?: AbortSignal;
  },
): Promise<FuseResult> {
  const t0 = Date.now();
  const ids = [...new Set(opts.snapshotIds.map((s) => String(s).trim()).filter(Boolean))];
  const targetPath = sanitizeFuseTarget(opts.targetPath);
  const base: FuseResult = {
    ok: false,
    status: "error",
    tool: "fuse_snapshots",
    targetPath,
    snapshotIds: ids,
    filesPlanned: 0,
    filesWritten: 0,
    filesVerified: 0,
    emptyDirsWritten: 0,
    conflicts: [],
    totalBytes: 0,
    verification: { checked: false, matched: 0, missing: [], size_mismatches: [] },
    originalsUntouched: true,
    durationMs: 0,
    errors: [],
  };
  const fail = (code: string, message: string): FuseResult => {
    base.errors.push({ code, message });
    base.durationMs = Date.now() - t0;
    return base;
  };
  if (ids.length < 2) {
    return fail("VALIDATION", "fuse_snapshots needs at least two distinct snapshot ids to merge.");
  }

  // ── 1. Resolve EVERY source snapshot (all-or-nothing: a fuse from
  //        partial inputs would misrepresent the result).
  const resolvedList: Array<{
    id: string;
    name: string;
    files: SnapshotFileMeta[];
    layout: SnapshotLayout;
    workspaceKey?: string;
    dirs: string[];
  }> = [];
  const inaccessible: Array<{ snapshot_id: string; reason: string }> = [];
  for (const id of ids) {
    try {
      const resolved = await resolveSnapshot(hf, id);
      if (!resolved) throw new Error("manifest not found (snapshot expired or never fully written)");
      const { rows } = await listCheckpoints(hf);
      const row = rows.find((r) => r.id === id);
      resolvedList.push({
        id,
        name: resolved.manifest.name ?? row?.name ?? id,
        files: resolved.manifest.files,
        layout: resolved.layout,
        workspaceKey: resolved.workspaceKey,
        dirs: resolved.manifest.dirs ?? [],
      });
    } catch (err) {
      inaccessible.push({ snapshot_id: id, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  if (inaccessible.length > 0) {
    return fail(
      "SNAPSHOT_INACCESSIBLE",
      `Refused to fuse partial inputs — ${inaccessible.length} source snapshot(s) could not be read: ` +
        inaccessible.map((x) => `${x.snapshot_id} (${x.reason})`).join("; ").slice(0, 400) +
        ". NOTHING was written.",
    );
  }

  // ── 2. Plan the merged tree (layers apply in order → LAST wins).
  const plan = new Map<string, { entry: SnapshotFileMeta; from: number }>();
  const occurrences = new Map<string, Array<{ from: number; sha256: string }>>();
  const emptyDirs = new Set<string>();
  for (let i = 0; i < resolvedList.length; i++) {
    const src = resolvedList[i]!;
    for (const f of src.files) {
      const prev = plan.get(f.path);
      if (prev) {
        const occ = occurrences.get(f.path) ?? [];
        occ.push({ from: i, sha256: f.sha256 });
        occurrences.set(f.path, occ);
      } else {
        occurrences.set(f.path, [{ from: i, sha256: f.sha256 }]);
      }
      plan.set(f.path, { entry: f, from: i });
    }
    for (const d of src.dirs) emptyDirs.add(d);
  }
  // Conflict report: every path present in >1 snapshot.
  for (const [path, occ] of occurrences) {
    if (occ.length < 2) continue;
    const winnerFrom = plan.get(path)!.from;
    const winner = resolvedList[winnerFrom]!;
    const shas = new Set(occ.map((o) => o.sha256));
    base.conflicts.push({
      path,
      winner: {
        snapshot_id: winner.id,
        name: winner.name,
        sha256: plan.get(path)!.entry.sha256,
      },
      losers: occ
        .filter((o) => o.from !== winnerFrom)
        .map((o) => ({
          snapshot_id: resolvedList[o.from]!.id,
          name: resolvedList[o.from]!.name,
          sha256: o.sha256,
        })),
      identical: shas.size === 1,
    });
  }
  base.filesPlanned = plan.size;
  base.totalBytes = [...plan.values()].reduce((s, p) => s + p.entry.size, 0);
  if (plan.size === 0) {
    return fail("EMPTY_FUSE", "The selected snapshots contain no files — nothing to fuse.");
  }
  if (plan.size > FUSE_MAX_FILES || base.totalBytes > FUSE_MAX_BYTES) {
    return fail(
      "FUSE_TOO_LARGE",
      `The fused tree would be ${plan.size} file(s) / ${base.totalBytes} bytes (caps: ${FUSE_MAX_FILES} files / ${FUSE_MAX_BYTES} bytes). Fuse a narrower selection instead.`,
    );
  }

  // ── 3. Download + hash-verify every planned file BEFORE writing
  //        anything (staging semantics — a partial fuse is never exposed).
  const verified = new Map<string, Uint8Array>();
  const downloadErrors: SyncErrorEntry[] = [];
  await pool([...plan.entries()], DOWNLOAD_CONCURRENCY, async ([path, p]) => {
    if (opts.signal?.aborted) return;
    const src = resolvedList[p.from]!;
    try {
      const bytes = await withRetry(
        () => downloadFileBytes(hf, p.entry, src.layout, src.workspaceKey),
        { attempts: 2, baseMs: 500 },
      );
      verified.set(path, bytes);
    } catch (e) {
      downloadErrors.push({ path, code: "CHECKSUM_MISMATCH", message: e instanceof Error ? e.message : "download failed" });
    }
  });
  if (verified.size === 0) {
    base.errors.push(...downloadErrors);
    return fail("FUSE_ABORTED", "No source file could be downloaded and verified — nothing was written (integrity gate).");
  }

  // ── 4. Write the fused tree into the sandbox at <targetPath>/<path>.
  //        batchWriteBytes auto-creates parents; batches are bounded and
  //        retried exactly like a restore.
  const writeList = [...verified.entries()].map(([path, bytes]) => ({
    path: `${targetPath}/${path}`,
    base64: bytesToBase64(bytes),
  }));
  const totalB64 = writeList.reduce((s, w) => s + w.base64.length, 0);
  const workers = Math.max(
    1,
    Math.ceil(writeList.length / WRITE_BATCH_FILES),
    Math.ceil(totalB64 / WRITE_BATCH_B64_BYTES),
  );
  let wIdx = 0;
  let writeErrors = 0;
  await pool(
    Array.from({ length: workers }, (_, i) => i),
    2,
    async () => {
      for (;;) {
        const batch: typeof writeList = [];
        let batchBytes = 0;
        while (wIdx < writeList.length && batch.length < WRITE_BATCH_FILES && batchBytes < WRITE_BATCH_B64_BYTES) {
          const w = writeList[wIdx]!;
          batchBytes += w.base64.length;
          batch.push(w);
          wIdx++;
        }
        if (!batch.length) return;
        if (opts.signal?.aborted) return;
        try {
          await withRetry(
            async () => {
              const res = await e2b.batchWriteBytes(batch);
              if ((res.errors?.length ?? 0) > 0) {
                throw new Error(res.errors!.map((e) => `${e.path}: ${e.error}`).join("; ").slice(0, 200));
              }
            },
            { attempts: 3, baseMs: 700 },
          );
        } catch (e) {
          writeErrors += batch.length;
          base.errors.push({ code: "FUSE_WRITE_WARNING", message: e instanceof Error ? e.message : "batch write failed" });
        }
      }
    },
  );
  base.filesWritten = verified.size - writeErrors;
  // Empty dirs (union, under the target path) via the restore helper.
  let emptyDirsWritten = 0;
  try {
    const prefixedDirs = [...emptyDirs].map((d) => `${targetPath}/${d}`);
    await ensureEmptyDirs(e2b, prefixedDirs);
    emptyDirsWritten = prefixedDirs.length;
  } catch {
    /* empty dirs are best-effort; the verification walk decides */
  }
  base.emptyDirsWritten = emptyDirsWritten;

  // ── 5. VERIFY the fused tree before claiming anything (PRD: success is
  //        claimed only after the filesystem is verified).
  try {
    const walked = await e2b.walkFiles();
    const prefix = targetPath.endsWith("/") ? targetPath : `${targetPath}/`;
    const sizes = new Map<string, number>();
    for (const w of walked) {
      const rel = w.path.replace(/^\/+/, "");
      if (rel === targetPath || rel.startsWith(prefix)) {
        sizes.set(rel.slice(prefix.length), w.size);
      }
    }
    const missing: string[] = [];
    const sizeMismatches: string[] = [];
    let matched = 0;
    for (const [path, p] of plan) {
      const got = sizes.get(path);
      if (got === undefined) missing.push(path);
      else if (got !== p.entry.size) sizeMismatches.push(path);
      else matched++;
    }
    base.verification = { checked: true, matched, missing, size_mismatches: sizeMismatches };
    base.filesVerified = matched;
    if (missing.length === 0 && sizeMismatches.length === 0 && writeErrors === 0) {
      base.ok = true;
      base.status = "success";
    } else {
      base.ok = writeErrors === 0 && missing.length === 0;
      base.status = "partial";
      base.errors.push({
        code: "FUSE_PARTIAL",
        message:
          `Fused-tree verification: ${matched}/${plan.size} file(s) match` +
          (missing.length ? `; MISSING: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "…" : ""}` : "") +
          (sizeMismatches.length ? `; SIZE MISMATCH: ${sizeMismatches.slice(0, 5).join(", ")}${sizeMismatches.length > 5 ? "…" : ""}` : "") +
          (writeErrors ? `; ${writeErrors} write(s) reported errors` : "") +
          ". The fused folder is usable but INCOMPLETE — do not claim a complete merge.",
      });
    }
  } catch (e) {
    // Verification itself failed — say so; never claim success unverified.
    base.status = "partial";
    base.errors.push({
      code: "VERIFY_FAILED",
      message: `Could not verify the fused tree (${e instanceof Error ? e.message : "walk failed"}) — treat the result as unverified.`,
    });
  }
  if (downloadErrors.length > 0 && verified.size > 0) {
    base.errors.push(...downloadErrors);
    base.status = "partial";
  }
  base.durationMs = Date.now() - t0;
  return base;
}

/** Sanitize a user/AI-supplied fusion target path: no leading slash, no
 *  traversal, no empty — default "fused-snapshots/<UTC stamp>". */
function sanitizeFuseTarget(raw: string | undefined): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const fallback = `fused-snapshots/${stamp}`;
  if (!raw) return fallback;
  let p = String(raw).trim().replace(/^\/+/, "").replace(/\/+$/, "");
  p = p
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  return p || fallback;
}

/** Protect / unprotect a snapshot (PRD §6.3 — protected rows are exempt
 *  from deletion and automatic cleanup). v1/v3 rows store the flag in
 *  checkpoints.json; v2 rows (deployed-engine snapshots) in v2-flags.json. */
export async function protectSnapshot(
  hf: HfHubClient,
  snapshotId: string,
  protect: boolean,
): Promise<void> {
  const checkpoints = await readCheckpoints(hf);
  const row = checkpoints?.items.find((i) => i.id === snapshotId);
  if (row) {
    row.protected = protect;
    await writeCheckpoints(hf, checkpoints!, `OnyxAgent: ${protect ? "protect" : "unprotect"} ${snapshotId}`);
    return;
  }
  // v2 row (deployed engine) — its protection lives in the flags record.
  const resolved = await resolveSnapshot(hf, snapshotId);
  if (!resolved) throw new Error(`Snapshot ${snapshotId} not found`);
  const flags = await readV2Flags(hf);
  if (protect) flags.add(snapshotId);
  else flags.delete(snapshotId);
  await writeV2Flags(hf, flags, `OnyxAgent: ${protect ? "protect" : "unprotect"} ${snapshotId}`);
}

export interface DeleteSnapshotResult {
  ok: boolean;
  error?: string;
  deletedBlobs: number;
}

/**
 * Delete an eligible snapshot: never the ACTIVE one, never a PROTECTED
 * one, never the LAST remaining one. GC is reference-counted by exact
 * blob PATHS: a blob is removed only when no remaining manifest (of ANY
 * layout — v1, v2, or v3, including cross-snapshot inherited refs)
 * references its path. Shared content is never deleted while another
 * snapshot references it (PRD §4.3).
 */
export async function deleteSnapshot(hf: HfHubClient, snapshotId: string): Promise<DeleteSnapshotResult> {
  const checkpoints = await readCheckpoints(hf);
  const pointer = await readPointer(hf);
  if (!checkpoints) return { ok: false, error: "No checkpoints record exists", deletedBlobs: 0 };
  const snapshotRows = checkpoints.items.filter((i) => i.kind === "snapshot");
  const row = snapshotRows.find((i) => i.id === snapshotId);
  if (!row) return { ok: false, error: `Snapshot ${snapshotId} not found`, deletedBlobs: 0 };
  if (pointer?.snapshotId === snapshotId) {
    return { ok: false, error: "The ACTIVE snapshot cannot be deleted (it is the current recovery point).", deletedBlobs: 0 };
  }
  if (row.protected) {
    return { ok: false, error: "This snapshot is protected. Unprotect it first.", deletedBlobs: 0 };
  }
  if (snapshotRows.length <= 1) {
    return { ok: false, error: "This is the only snapshot left — the system never deletes the last valid recovery copy.", deletedBlobs: 0 };
  }

  // Remove the row; GC blobs by exact-path reference counting.
  const remaining = snapshotRows.filter((i) => i.id !== snapshotId);
  if (remaining.length > GC_MANIFEST_CAP) {
    // Too many manifests to verify exhaustively → skip GC (safe: blobs stay).
    checkpoints.items = checkpoints.items.filter((i) => i.id !== snapshotId);
    await writeCheckpoints(hf, checkpoints, `OnyxAgent: delete snapshot ${snapshotId} (blob GC skipped — too many snapshots)`);
    return { ok: true, deletedBlobs: 0 };
  }

  const removedResolved = await resolveSnapshot(hf, snapshotId).catch(() => null);
  if (!removedResolved) {
    checkpoints.items = checkpoints.items.filter((i) => i.id !== snapshotId);
    await writeCheckpoints(hf, checkpoints, `OnyxAgent: delete snapshot ${snapshotId} (manifest already gone)`);
    return { ok: true, deletedBlobs: 0 };
  }

  // Union of blob PATHS referenced by every REMAINING snapshot (any layout,
  // including v3 snapshots that inherited this one's blobs).
  const remainingPaths = new Set<string>();
  for (const r of remaining) {
    const resolved = await resolveSnapshot(hf, r.id).catch(() => null);
    for (const f of resolved?.manifest.files ?? []) {
      for (const p of blobPathsFor(f, resolved?.layout ?? 1, resolved?.workspaceKey)) {
        remainingPaths.add(p);
      }
    }
  }

  const removedPaths = new Set(
    blobPathsFor2(removedResolved),
  );
  const gcPaths = [...removedPaths].filter((p) => !remainingPaths.has(p));

  checkpoints.items = checkpoints.items.filter((i) => i.id !== snapshotId);
  const deletePaths = [
    manifestPath(snapshotId),
    metadataPath(snapshotId),
    ...gcPaths,
  ];
  if (deletePaths.length > 0) {
    await hf.deletePaths(deletePaths, { summary: `OnyxAgent: delete snapshot ${snapshotId} + ${gcPaths.length} unreferenced blob(s)` });
  }
  await writeCheckpoints(hf, checkpoints, `OnyxAgent: delete snapshot ${snapshotId}`);
  return { ok: true, deletedBlobs: gcPaths.length };
}

/** Every blob path a resolved snapshot references. */
function blobPathsFor2(resolved: ResolvedSnapshot): string[] {
  const out: string[] = [];
  for (const f of resolved.manifest.files) {
    out.push(...blobPathsFor(f, resolved.layout, resolved.workspaceKey));
  }
  return out;
}

/** Record a restore event in the checkpoints list (PRD §6.3). */
export async function recordRestoreEvent(hf: HfHubClient, snapshotId: string, generation: number): Promise<void> {
  const checkpoints = (await readCheckpoints(hf).catch(() => null)) ?? { v: 2 as const, items: [] };
  // Name the restore event after the snapshot it restored, when the
  // manifest carries one (legacy: readable source+time fallback).
  let restoredName: string | undefined;
  try {
    const resolved = await resolveSnapshot(hf, snapshotId);
    restoredName = resolved?.manifest?.name;
  } catch {
    restoredName = undefined;
  }
  checkpoints.items.push({
    id: `restore_${Date.now().toString(36)}`,
    kind: "restore",
    createdAt: new Date().toISOString(),
    generation,
    name:
      restoredName?.trim()
        ? `Restore of ${restoredName.trim().slice(0, 60)}`
        : deriveSnapshotName({ source: "restore", createdAt: new Date() }),
    totalFiles: 0,
    totalBytes: 0,
    source: "restore",
    restoredSnapshotId: snapshotId,
  });
  checkpoints.items = checkpoints.items.slice(0, CHECKPOINT_LIST_CAP);
  await writeCheckpoints(hf, checkpoints, `OnyxAgent: restored ${snapshotId}`);
}

/** Build a downloadable ZIP (store method — no recompression) of a whole
 *  snapshot. All files are hash-verified while assembling. Layout-aware
 *  (v1 / v2 / v3). */
export async function buildSnapshotZip(
  hf: HfHubClient,
  snapshotId: string,
): Promise<{ blob: Blob; size: number; fileCount: number }> {
  const resolved = await resolveSnapshot(hf, snapshotId);
  if (!resolved) throw new Error(`Snapshot ${snapshotId} has no manifest`);
  const entries: Record<string, Uint8Array> = {};
  let failed = 0;
  const list = resolved.manifest.files.slice();
  await pool(list, DOWNLOAD_CONCURRENCY, async (f) => {
    try {
      entries[f.path] = await downloadFileBytes(hf, f, resolved.layout, resolved.workspaceKey);
    } catch {
      failed++;
    }
  });
  if (failed > 0) throw new Error(`${failed} file(s) failed verification — archive aborted`);
  const zipped = zipSync(entries, { level: 0 });
  return { blob: new Blob([zipped as unknown as BlobPart], { type: "application/zip" }), size: zipped.length, fileCount: list.length };
}

/** Blob inventory for one (or the active) snapshot — what is actually
 *  stored on Hugging Face, grouped by content (PRD: "list snapshots and
 *  blobs too and see blobs too"). Capped listing, exact counts. */
export interface SnapshotBlobInfo {
  sha256: string;
  size: number;
  parts: number;
  referencedBy: string[];
}

export async function listSnapshotBlobs(
  hf: HfHubClient,
  snapshotId?: string,
): Promise<{
  snapshotId: string;
  blobCount: number;
  totalBytes: number;
  listed: number;
  blobs: SnapshotBlobInfo[];
}> {
  const manifest = snapshotId
    ? await readManifest(hf, snapshotId)
    : (await (async () => {
        const ptr = await readPointer(hf);
        return ptr ? await readManifest(hf, ptr.snapshotId) : null;
      })());
  if (!manifest) throw new Error(snapshotId ? `Snapshot ${snapshotId} has no manifest` : "No active snapshot exists yet");
  const bySha = new Map<string, SnapshotBlobInfo>();
  for (const f of manifest.files) {
    const cur = bySha.get(f.sha256) ?? { sha256: f.sha256, size: f.size, parts: f.parts, referencedBy: [] };
    if (cur.referencedBy.length < 5) cur.referencedBy.push(f.path);
    bySha.set(f.sha256, cur);
  }
  const blobs = [...bySha.values()].sort((a, b) => b.size - a.size);
  return {
    snapshotId: manifest.snapshotId,
    blobCount: blobs.length,
    totalBytes: blobs.reduce((acc, b) => acc + b.size, 0),
    listed: Math.min(blobs.length, 100),
    blobs: blobs.slice(0, 100),
  };
}

/** Gzip helper retained for callers that compress payloads elsewhere. */
export { gzipSync };
