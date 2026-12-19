"use client";

/**
 * Hugging Face workspace snapshot engine (Workspace Persistence PRD §3-4, §10).
 *
 * THE STORAGE MODEL (one private dataset repo in the user's HF account):
 *
 *   snapshots/<snapshotId>/manifest.json   full file list (path, size, sha256)
 *   blobs/<sha[0:2]>/<sha256>/part-N       content-addressed raw byte parts
 *   pointer.json                           the ACTIVE snapshot (atomic flip)
 *   checkpoints.json                       checkpoint metadata + restore events
 *
 * PUSH ORDER (PRD §3.1 — never reversed):
 *   walk → hash → diff vs active snapshot → HEAD-check existing blobs →
 *   upload missing blobs (batched commits) → VERIFY every part is stored →
 *   one ATOMIC commit (manifest + pointer + checkpoints) → readback verify.
 * The pointer can therefore only flip to a snapshot whose blobs are all
 * verified-stored. A crash mid-push leaves the previous snapshot active;
 * already-uploaded blobs are content-addressed so a re-push resumes cheaply.
 *
 * INTEGRITY: blob identity = sha256 of the RAW file bytes. Blobs are never
 * compressed — the address is the content, so dedup + verification are pure.
 * Every downloaded blob is hash-verified BEFORE anything is written to the
 * sandbox; restores assemble the complete set first (PRD §4.4 staging).
 *
 * This engine replaces the OnyxBase KV workspace sync for FILESYSTEM
 * persistence (PRD §5) — KV remains in use only for unrelated features
 * (skills cloud, knowledge base).
 */

import { gzipSync, zipSync } from "fflate";
import { isExcludedPath, exclusionReason } from "@/lib/onyxbase/ignore";
import type { HfHubClient } from "./hub-client";

// ── Types ────────────────────────────────────────────────────────────────

/** Minimal structural interface the engine needs from the E2B client —
 *  the real `E2BClient` satisfies it; tests pass a fake. */
export interface WorkspaceFsClient {
  walkFiles(): Promise<Array<{ path: string; size: number }>>;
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
  /** Number of 2 MB blob parts. */
  parts: number;
}

export interface WorkspaceManifest {
  v: 2;
  workspaceId: string;
  snapshotId: string;
  generation: number;
  createdAt: string;
  source: PushSource;
  files: SnapshotFileMeta[];
  totalFiles: number;
  totalBytes: number;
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
}

export type PushSource = "ai_tool" | "auto" | "manual" | "restore";

export type CheckpointKind = "snapshot" | "restore";

export interface CheckpointMeta {
  id: string;
  kind: CheckpointKind;
  createdAt: string;
  generation: number;
  totalFiles: number;
  totalBytes: number;
  source: PushSource;
  /** Restored-from snapshot id (kind:"restore" rows). */
  restoredSnapshotId?: string;
  /** User protection against deletion + auto-cleanup (PRD §6.3). */
  protected?: boolean;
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

export interface HfPushResult {
  ok: boolean;
  status: "success" | "already_up_to_date" | "partial" | "error" | "not_configured" | "empty_blocked";
  tool: "push_workspace";
  snapshotId?: string;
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
  status: "success" | "already_up_to_date" | "error" | "not_configured";
  tool: "retrieve_workspace";
  snapshotId?: string;
  generation?: number;
  filesTotal: number;
  filesReused: number;
  filesDownloaded: number;
  filesDeleted: number;
  filesVerified: number;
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
/** Blob part size — 2 MB raw → ~2.7 MB base64, safely under the serverless
 *  body limits in BOTH directions (read_files_batch responses and
 *  batch_write_bytes requests). */
const BLOB_PART_BYTES = 2 * 1024 * 1024;
/** read_files_batch batching: cumulative raw bytes per call. */
const READ_BATCH_BYTES = 3 * 1024 * 1024;
const READ_BATCH_FILES = 100;
/** E2B read round-trips run in parallel — 3 keeps the shared /api/sandbox
 *  route polite while cutting big-walk latency ~3x vs sequential. */
const READ_CONCURRENCY = 3;
/** Large single files (a file alone > READ_BATCH_BYTES) are read in slices
 *  via runPython — slice size stays under the response body limit. */
const PY_SLICE_BYTES = 2 * 1024 * 1024;
/** HF download parallelism (CDN-backed, generous). */
const DOWNLOAD_CONCURRENCY = 6;
/** Restore write batching (request body ≤ ~2.5 MB base64). */
const WRITE_BATCH_FILES = 300;
const WRITE_BATCH_B64_BYTES = 2_500_000;
/** Commit batching: ≤ 6 parts (~16 MB base64) per Hub commit. */
const COMMIT_MAX_FILES = 6;
const COMMIT_MAX_B64_BYTES = 16 * 1024 * 1024;
/** Hard wall-clock budget for one push (safe-abort, nothing committed). */
export const PUSH_DEADLINE_MS = 10 * 60_000;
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
const blobPath = (sha: string, part: number) => `blobs/${sha.slice(0, 2)}/${sha}/part-${part}`;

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
// Writes keep the v1 layout (root records + part-N blobs).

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
export type SnapshotLayout = 1 | 2;

/** A snapshot resolved from EITHER layout, with its addressing info. */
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

/** Normalize a raw v2 pointer record into the engine's pointer shape. */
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

/**
 * Resolve ONE snapshot from EITHER layout (v1 root path first, then a
 * bounded scan of the v2 workspace trees). Null when it does not exist.
 */
export async function resolveSnapshot(
  hf: HfHubClient,
  snapshotId: string,
): Promise<ResolvedSnapshot | null> {
  // v1: plain-JSON manifest at the root path.
  const v1 = await readV1Manifest(hf, snapshotId).catch(() => null);
  if (v1) return { manifest: v1, layout: 1 };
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

// ── Remote record readers ────────────────────────────────────────────────

/** v1 manifest reader (plain JSON at the root path). */
async function readV1Manifest(hf: HfHubClient, snapshotId: string): Promise<WorkspaceManifest | null> {
  return hf.getJson<WorkspaceManifest>(manifestPath(snapshotId));
}

/**
 * The ACTIVE pointer — v1 root record first; when the repo has none (the
 * deployed engine only ever wrote the v2 layout), the most recent v2
 * `latest.json` IS the active snapshot. Push diffs against it, restores
 * default to it, and the Checkpoints list marks it active.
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
 * Read a manifest from EITHER layout (v1 root path, then the v2 tree).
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

// ── Local workspace reading ──────────────────────────────────────────────

/** Read one LARGE file (single file > READ_BATCH_BYTES) in slices via
 *  runPython — read_files_batch returns whole files only, and a >4 MB
 *  base64 JSON response would blow the serverless body limit. */
async function readLargeFile(
  e2b: WorkspaceFsClient,
  path: string,
  size: number,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  while (offset < size) {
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
      throw new Error(`Chunked read failed for ${path}: ${out.replace(/^ERR:/, "") || res.stderr || "no output"}`);
    }
    parts.push(base64ToBytes(out.slice(4)));
    offset = end;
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

/** Read + sha256 EVERY syncable file. Files are batched for
 *  read_files_batch; large files go through the chunked reader. Runs
 *  batches in parallel (READ_CONCURRENCY). Returns per-path errors. */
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

  // Batches of ≤ READ_BATCH_BYTES cumulative / ≤ READ_BATCH_FILES.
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

  // Large files — sequential slices inside each file, files in parallel 2.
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

// ── PUSH ──────────────────────────────────────────────────────────────────

export interface PushSnapshotOptions {
  e2b: WorkspaceFsClient;
  hf: HfHubClient;
  source: PushSource;
  onStage?: (ev: StageEvent) => void;
  signal?: AbortSignal;
  force?: boolean;
  deadlineMs?: number;
}

export async function pushWorkspaceSnapshot(opts: PushSnapshotOptions): Promise<HfPushResult> {
  const t0 = Date.now();
  const { e2b, hf, onStage, signal } = opts;
  const stage = (s: SyncStage, detail: string) => onStage?.({ stage: s, detail });
  const deadlineAt = t0 + (opts.deadlineMs ?? PUSH_DEADLINE_MS);
  const timedOut = () => Date.now() > deadlineAt || signal?.aborted === true;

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
  };
  const fail = (status: HfPushResult["status"], code: string, message: string): HfPushResult => {
    base.status = status;
    base.errors.push({ code, message });
    base.durationMs = Date.now() - t0;
    return base;
  };

  // 1. Walk + filter (ignore rules shared with the previous engine).
  stage("checking", "Checking workspace…");
  let listing: Array<{ path: string; size: number }>;
  try {
    listing = await e2b.walkFiles();
  } catch (e) {
    return fail("error", "E2B_UNAVAILABLE", e instanceof Error ? e.message : "E2B workspace unavailable");
  }
  const files: Array<{ path: string; size: number }> = [];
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
    files.push({ path: p, size: f.size });
    totalBytes += f.size;
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    return fail(
      "error",
      "SERIALIZATION_FAILED",
      `Workspace is ${(totalBytes / 1048576).toFixed(1)} MB — above the 200 MB snapshot ceiling.`,
    );
  }

  // 2. Read the committed cloud state.
  let pointer: SnapshotPointer | null = null;
  let oldManifest: WorkspaceManifest | null = null;
  try {
    pointer = await readPointer(hf);
    if (pointer) oldManifest = await readManifest(hf, pointer.snapshotId);
  } catch (e) {
    return fail("error", "KV_READ_FAILED", e instanceof Error ? e.message : "failed to read the active snapshot");
  }

  // 3. Empty-push guard (PRD safety: never wipe a surviving snapshot).
  if (files.length === 0 && pointer && pointer.totalFiles > 0 && !opts.force) {
    return fail(
      "empty_blocked",
      "EMPTY_PUSH_BLOCKED",
      `Refused to push: the sandbox has no syncable files, but the cloud still holds ${pointer.totalFiles} file(s) (snapshot from ${pointer.updatedAt}). Run retrieve_workspace first — use force=true ONLY with the user's explicit confirmation.`,
    );
  }

  // 4. Read + hash every file (parallel batches).
  stage("collecting", `Hashing ${files.length} files…`);
  base.filesTotal = files.length;
  const { hashes, errors: hashErrors } = await readAndHashWorkspace(
    e2b,
    files,
    (done, total) => {
      if (done % 25 === 0 || done === total) stage("collecting", `Hashing files… (${done}/${total})`);
    },
    signal,
  );
  base.errors.push(...hashErrors);

  // SAFETY: a file that WAS in the active snapshot but now fails to read
  // must never silently disappear from a new snapshot — abort the push
  // (nothing committed) instead of producing a torn snapshot.
  const oldByPath = new Map((oldManifest?.files ?? []).map((f) => [f.path, f]));
  const previouslySyncedReadFailure = hashErrors.some((e) => e.path && oldByPath.has(e.path));
  if (previouslySyncedReadFailure) {
    return fail(
      "partial",
      "E2B_UNAVAILABLE",
      "Some previously-synced files could not be read from the sandbox — nothing was committed (a torn snapshot would lose them). Re-run push_workspace once the workspace is readable.",
    );
  }

  // 5. Diff vs the active snapshot.
  const readOkPaths = new Set(hashes.keys());
  const deletedPaths = [...oldByPath.keys()].filter(
    (p) => !readOkPaths.has(p) && !isExcludedPath(p),
  );
  const newMeta: SnapshotFileMeta[] = [];
  const changed: SnapshotFileMeta[] = [];
  let unchanged = 0;
  for (const f of files) {
    const digest = hashes.get(f.path);
    if (!digest) continue; // new-file read error already recorded
    const prev = oldByPath.get(f.path);
    if (prev && prev.sha256 === digest && prev.size === f.size) {
      newMeta.push(prev);
      unchanged++;
    } else {
      const entry: SnapshotFileMeta = {
        path: f.path,
        size: f.size,
        sha256: digest,
        parts: Math.max(1, Math.ceil(f.size / BLOB_PART_BYTES)),
      };
      newMeta.push(entry);
      changed.push(entry);
    }
  }

  base.filesChanged = changed.length;
  base.filesUnchanged = unchanged;

  // 6. No-op push: nothing changed → do NOT create a duplicate snapshot.
  if (changed.length === 0 && deletedPaths.length === 0 && pointer) {
    base.ok = true;
    base.status = "already_up_to_date";
    base.snapshotId = pointer.snapshotId;
    base.generation = pointer.generation;
    base.manifestCommitted = true;
    base.snapshotActivated = true;
    base.blobsVerified = 0;
    base.durationMs = Date.now() - t0;
    stage("done", "Workspace already up to date");
    return base;
  }

  if (timedOut()) {
    return fail("partial", "DEADLINE", "The push budget elapsed before any upload started — nothing was committed. Re-run push_workspace; it resumes cheaply.");
  }

  // 7. Blob staging — read changed file bytes, split into parts.
  //    (Bytes were already read once for hashing; re-read only CHANGED
  //    files — typically a small subset.)
  stage("uploading", `Staging ${changed.length} changed file(s)…`);
  const shaSet = new Set((oldManifest?.files ?? []).map((f) => f.sha256));
  interface PendingPart {
    sha: string;
    part: number;
    path: string; // repo path
    b64: string;
  }
  // Keyed by repo path — files that share content (same sha) dedup to ONE
  // part set (content addressing).
  const pendingPartsMap = new Map<string, PendingPart>();
  const missingReads: SnapshotFileMeta[] = [];
  for (const entry of changed) {
    if (shaSet.has(entry.sha256)) continue; // blob already stored for the active snapshot
    missingReads.push(entry);
  }

  // Read changed files (re-use the batching machinery, single pass).
  const changedBytes = new Map<string, Uint8Array>();
  {
    const toRead = missingReads.map((m) => ({ path: m.path, size: m.size }));
    const readAll: Array<{ path: string; size: number }> = [];
    for (const f of toRead) readAll.push(f);
    // Small files via batch reads; large via chunked reads — reuse helpers.
    const small = readAll.filter((f) => f.size <= READ_BATCH_BYTES);
    const large = readAll.filter((f) => f.size > READ_BATCH_BYTES);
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
        for (const f of read.files) changedBytes.set(f.path, base64ToBytes(f.base64));
        for (const err of read.errors) {
          base.errors.push({ path: err.path, code: "E2B_UNAVAILABLE", message: err.error });
        }
      } catch (e) {
        for (const f of batch) {
          base.errors.push({ path: f.path, code: "E2B_UNAVAILABLE", message: e instanceof Error ? e.message : "E2B read failed" });
        }
      }
    });
    await pool(large, 2, async (f) => {
      if (signal?.aborted) return;
      try {
        changedBytes.set(f.path, await readLargeFile(e2b, f.path, f.size));
      } catch (e) {
        base.errors.push({ path: f.path, code: "E2B_UNAVAILABLE", message: e instanceof Error ? e.message : "chunked read failed" });
      }
    });
  }

  const countedShas = new Set<string>();
  for (const entry of missingReads) {
    const bytes = changedBytes.get(entry.path);
    if (!bytes) continue; // read error recorded above
    for (let i = 0; i < entry.parts; i++) {
      const part = bytes.subarray(i * BLOB_PART_BYTES, Math.min((i + 1) * BLOB_PART_BYTES, bytes.length));
      pendingPartsMap.set(blobPath(entry.sha256, i), {
        sha: entry.sha256,
        part: i,
        path: blobPath(entry.sha256, i),
        b64: bytesToBase64(part),
      });
    }
    if (!countedShas.has(entry.sha256)) {
      countedShas.add(entry.sha256);
      base.uploadedBytes += bytes.length;
    }
  }
  const pendingParts = [...pendingPartsMap.values()];

  // 8. Existence check — a previous interrupted push may have already
  //    stored some parts; never re-upload what is already there (PRD §3.4:
  //    a timeout must not restart the whole push).
  const knownPresent = new Set<string>();
  const toCheck = pendingParts.filter((p) => !shaSet.has(p.sha));
  await pool(toCheck, 8, async (p) => {
    try {
      if (await hf.exists(p.path)) knownPresent.add(`${p.sha}:${p.part}`);
    } catch {
      /* treat as absent — worst case we re-upload a duplicate-safe blob */
    }
  });
  const uploadParts = pendingParts.filter((p) => !knownPresent.has(`${p.sha}:${p.part}`));
  base.blobsExpected = pendingParts.length;
  base.blobsReused = pendingParts.length - uploadParts.length;

  // 9. Upload missing parts in batched commits.
  stage("uploading", `Uploading ${uploadParts.length} blob part(s)…`);
  let uploaded = 0;
  let batch: PendingPart[] = [];
  let batchB64Bytes = 0;
  const flushCommit = async () => {
    if (!batch.length) return;
    if (timedOut()) throw new HfDeadlineAbort();
    await hf.commit(
      batch.map((p) => ({ path: p.path, content: p.b64, encoding: "base64" as const })),
      { summary: `OnyxAgent workspace blobs (${batch.length} parts)` },
    );
    uploaded += batch.length;
    stage("uploading", `Uploaded blob parts ${uploaded}/${uploadParts.length}`);
    batch = [];
    batchB64Bytes = 0;
  };
  try {
    for (const p of uploadParts) {
      batch.push(p);
      batchB64Bytes += p.b64.length;
      if (batch.length >= COMMIT_MAX_FILES || batchB64Bytes >= COMMIT_MAX_B64_BYTES) {
        await flushCommit();
      }
    }
    await flushCommit();
  } catch (e) {
    if (e instanceof HfDeadlineAbort || timedOut()) {
      base.status = "partial";
      base.blobsUploaded = uploaded;
      base.errors.push({
        code: "DEADLINE",
        message: `The push budget elapsed after uploading ${uploaded}/${uploadParts.length} part(s). NO commit was made — the previous snapshot stays active. Re-run push_workspace; already-uploaded blobs are reused automatically.`,
      });
      base.durationMs = Date.now() - t0;
      return base;
    }
    return fail("error", "KV_WRITE_FAILED", e instanceof Error ? e.message : "blob upload failed");
  }
  base.blobsUploaded = uploaded;

  // 10. VERIFY every referenced blob part is actually stored (PRD §3.2 —
  //     a successful POST is not proof by itself).
  stage("verifying", `Verifying ${pendingParts.length} blob part(s)…`);
  let verified = 0;
  let verifyFailed = 0;
  await pool(pendingParts, 8, async (p) => {
    try {
      if (await hf.exists(p.path)) verified++;
      else {
        verifyFailed++;
        base.errors.push({ code: "VERIFY_FAILED", message: `Blob missing after upload: ${p.path}` });
      }
    } catch (e) {
      verifyFailed++;
      base.errors.push({ code: "VERIFY_FAILED", message: e instanceof Error ? e.message : `verify failed for ${p.path}` });
    }
  });
  base.blobsVerified = verified;
  if (verifyFailed > 0) {
    base.status = "partial";
    base.errors.push({
      code: "VERIFY_FAILED",
      message: `${verifyFailed} blob part(s) could not be verified as stored — the snapshot was NOT activated. Re-run push_workspace; verified parts are reused.`,
    });
    base.durationMs = Date.now() - t0;
    return base;
  }

  // 11. Atomic activation — ONE commit: manifest + pointer + checkpoints.
  const generation = (pointer?.generation ?? 0) + 1;
  const snapshotId = `snap_${Date.now().toString(36)}_g${generation}`;
  const manifest: WorkspaceManifest = {
    v: 2,
    workspaceId: WORKSPACE_ID,
    snapshotId,
    generation,
    createdAt: new Date().toISOString(),
    source: opts.source,
    files: newMeta.sort((a, b) => (a.path < b.path ? -1 : 1)),
    totalFiles: newMeta.length,
    totalBytes: newMeta.reduce((s, f) => s + f.size, 0),
  };
  const manifestJson = JSON.stringify(manifest);
  const newPointer: SnapshotPointer = {
    v: 2,
    workspaceId: WORKSPACE_ID,
    snapshotId,
    generation,
    updatedAt: manifest.createdAt,
    manifestSha256: await sha256Hex(new TextEncoder().encode(manifestJson)),
    totalFiles: manifest.totalFiles,
    totalBytes: manifest.totalBytes,
  };
  const checkpoints = (await readCheckpoints(hf).catch(() => null)) ?? { v: 2 as const, items: [] };
  checkpoints.items = [
    ...checkpoints.items.filter((i) => i.kind !== "restore"),
    {
      id: snapshotId,
      kind: "snapshot" as const,
      createdAt: manifest.createdAt,
      generation,
      totalFiles: manifest.totalFiles,
      totalBytes: manifest.totalBytes,
      source: opts.source,
    },
    ...checkpoints.items.filter((i) => i.kind === "restore"),
  ].slice(0, CHECKPOINT_LIST_CAP);

  stage("committing", "Committing snapshot…");
  try {
    await hf.commit(
      [
        { path: manifestPath(snapshotId), content: manifestJson, encoding: "utf-8" },
        { path: POINTER_PATH, content: JSON.stringify(newPointer), encoding: "utf-8" },
        { path: CHECKPOINTS_PATH, content: JSON.stringify(checkpoints), encoding: "utf-8" },
      ],
      { summary: `OnyxAgent workspace snapshot ${snapshotId} (${manifest.totalFiles} files, ${manifest.totalBytes} bytes, source: ${opts.source})` },
    );
  } catch (e) {
    return fail("error", "COMMIT_FAILED", e instanceof Error ? e.message : "snapshot commit failed — the previous snapshot stays active");
  }
  base.manifestCommitted = true;

  // 12. Readback verification of the activation commit (PRD §3.3).
  try {
    const [ptrCheck, manifestCheck] = await Promise.all([readPointer(hf), readManifest(hf, snapshotId)]);
    if (!ptrCheck || ptrCheck.snapshotId !== snapshotId || !manifestCheck) {
      return fail("error", "COMMIT_VERIFY_FAILED", "The activation commit did not read back — the previous snapshot stays active");
    }
  } catch (e) {
    return fail("error", "COMMIT_VERIFY_FAILED", e instanceof Error ? e.message : "post-commit verification failed");
  }
  base.snapshotActivated = true;

  base.ok = true;
  base.status = "success";
  base.snapshotId = snapshotId;
  base.generation = generation;
  base.durationMs = Date.now() - t0;
  stage("done", `Snapshot ${snapshotId} activated (${changed.length} changed, ${unchanged} reused)`);
  return base;
}

class HfDeadlineAbort extends Error {}

// ── RETRIEVE ──────────────────────────────────────────────────────────────

export interface RetrieveSnapshotOptions {
  e2b: WorkspaceFsClient;
  hf: HfHubClient;
  onStage?: (ev: StageEvent) => void;
  signal?: AbortSignal;
  /** Explicit snapshot id to restore (checkpoints UI); default = active. */
  snapshotId?: string;
}

/** Assemble + hash-verify one file's bytes from its blob parts. Downloads
 *  the parts sequentially per file (files run in parallel). V1 blobs are
 *  part-N chunks at the root; V2 blobs are single files under
 *  `workspaces/<key>/blobs/<aa>/<sha>` (the deployed engine's layout). */
async function downloadFileBytes(
  hf: HfHubClient,
  entry: SnapshotFileMeta,
  layout: SnapshotLayout = 1,
  workspaceKey?: string,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  if (layout === 2) {
    if (!workspaceKey) throw new Error(`V2 blob missing workspace key for ${entry.path}`);
    const bytes = await hf.getBytes(v2BlobPath(workspaceKey, entry.sha256));
    if (!bytes) throw new Error(`Blob missing: ${v2BlobPath(workspaceKey, entry.sha256)}`);
    parts.push(bytes);
  } else {
    for (let i = 0; i < entry.parts; i++) {
      const bytes = await hf.getBytes(blobPath(entry.sha256, i));
      if (!bytes) throw new Error(`Blob part missing: ${blobPath(entry.sha256, i)}`);
      parts.push(bytes);
    }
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

  // 1. Find the target snapshot (default: the active pointer) — EITHER
  //    layout (v1 root records or the deployed engine's v2 tree).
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

  // 2. Compare with the local workspace.
  stage("retrieving", "Comparing with the local workspace…");
  let listing: Array<{ path: string; size: number }>;
  try {
    listing = await e2b.walkFiles();
  } catch (e) {
    return fail("E2B_UNAVAILABLE", e instanceof Error ? e.message : "E2B workspace unavailable");
  }
  const localByPath = new Map(listing.map((f) => [f.path.replace(/^\/+/, ""), f.size]));
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f]));

  // Files that can be REUSED locally: same path + same size → verify by
  // hashing the local copy. Everything else downloads.
  const reuseCandidates = manifest.files.filter(
    (f) => localByPath.has(f.path) && (localByPath.get(f.path) ?? 0) === f.size,
  );
  const toDownload = manifest.files.filter(
    (f) => !reuseCandidates.some((r) => r.path === f.path),
  );

  let reused = 0;
  if (reuseCandidates.length > 0) {
    const { hashes } = await readAndHashWorkspace(
      e2b,
      reuseCandidates.map((f) => ({ path: f.path, size: f.size })),
      undefined,
      signal,
    );
    for (const f of reuseCandidates) {
      if (hashes.get(f.path) === f.sha256) reused++;
      else {
        // Hash mismatch → local copy differs → must download.
        if (!toDownload.some((d) => d.path === f.path)) toDownload.push(f);
      }
    }
  }
  base.filesReused = reused;

  // Nothing to download and nothing extraneous → up to date.
  const extraneous = [...localByPath.keys()].filter(
    (p) => !manifestByPath.has(p) && !isExcludedPath(p),
  );
  if (toDownload.length === 0 && extraneous.length === 0) {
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
      const bytes = await downloadFileBytes(hf, f, resolved.layout, resolved.workspaceKey);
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
  if (downloadErrors.length > 0) {
    base.errors.push(...downloadErrors);
    base.errors.push({
      code: "RESTORE_ABORTED",
      message: `${downloadErrors.length} file(s) failed hash verification — NOTHING was written to the workspace (integrity gate). The existing workspace is untouched.`,
    });
    base.durationMs = Date.now() - t0;
    return base;
  }

  // 4. Write the verified bytes (batched, parents auto-created).
  const mW = Date.now();
  stage("restoring", `Restoring ${verifiedDownloads.size} file(s)…`);
  const writeList = [...verifiedDownloads.entries()];
  let wIdx = 0;
  let writeErrors = 0;
  await pool(
    Array.from({ length: Math.ceil(writeList.length / WRITE_BATCH_FILES) }, (_, i) => i),
    2,
    async () => {
      const batch: Array<{ path: string; base64: string }> = [];
      let batchBytes = 0;
      while (wIdx < writeList.length && batch.length < WRITE_BATCH_FILES && batchBytes < WRITE_BATCH_B64_BYTES) {
        const [path, bytes] = writeList[wIdx] as [string, Uint8Array];
        const b64 = bytesToBase64(bytes);
        batchBytes += b64.length;
        batch.push({ path, base64: b64 });
        wIdx++;
      }
      if (!batch.length || signal?.aborted) return;
      try {
        const res = await e2b.batchWriteBytes(batch);
        writeErrors += res.errors?.length ?? 0;
        for (const err of res.errors ?? []) {
          base.errors.push({ path: err.path, code: "RESTORE_FAILED", message: err.error });
        }
      } catch (e) {
        writeErrors += batch.length;
        base.errors.push({ code: "RESTORE_FAILED", message: e instanceof Error ? e.message : "batch write failed" });
      }
    },
  );
  metrics.restoreMs = Date.now() - mW;
  if (writeErrors > 0) {
    base.durationMs = Date.now() - t0;
    base.errors.push({
      code: "RESTORE_FAILED",
      message: `${writeErrors} file write(s) failed — the workspace may be PARTIALLY restored. Re-run retrieve_workspace to finish.`,
    });
    return base;
  }

  // 5. Delete extraneous syncable files (replace semantics, PRD §4.4).
  for (const p of extraneous) {
    try {
      await e2b.deleteFile(p, true);
      base.filesDeleted++;
    } catch (e) {
      base.errors.push({ path: p, code: "RESTORE_FAILED", message: e instanceof Error ? e.message : "delete failed" });
    }
  }

  // 6. Post-restore verification: final walk must match the manifest
  //    (existence + size for every file).
  const mV = Date.now();
  stage("verifying", "Verifying restored workspace…");
  try {
    const after = await e2b.walkFiles();
    const afterMap = new Map(after.map((f) => [f.path.replace(/^\/+/, ""), f.size]));
    let verified = 0;
    for (const f of manifest.files) {
      if (afterMap.get(f.path) === f.size) verified++;
    }
    base.filesVerified = verified;
    if (verified < manifest.files.length) {
      base.errors.push({
        code: "VERIFY_FAILED",
        message: `Only ${verified}/${manifest.files.length} restored files verified present — re-run retrieve_workspace.`,
      });
      base.durationMs = Date.now() - t0;
      return base;
    }
  } catch (e) {
    base.errors.push({ code: "VERIFY_FAILED", message: e instanceof Error ? e.message : "post-restore walk failed" });
  }
  metrics.verifyMs = Date.now() - mV;

  base.ok = true;
  base.status = "success";
  metrics.totalMs = Date.now() - t0;
  base.durationMs = Date.now() - t0;
  stage("done", `Workspace restored from ${manifest.snapshotId} (${verifiedDownloads.size} downloaded, ${reused} reused)`);
  return base;
}

// ── SNAPSHOT MANAGEMENT (Checkpoints UI, PRD §6, §10) ──────────────────────

export interface CheckpointRow extends CheckpointMeta {
  active: boolean;
}

/** List all checkpoint rows (newest first) + the active pointer — from
 *  BOTH layouts: v1 rows from the root checkpoints.json plus v2 snapshots
 *  enumerated from the deployed engine's `workspaces/` trees (user
 *  report 2026-12-19: existing snapshots must appear, not "0 snapshots"). */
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
  // v2 rows first — a v1 row with the same id wins (it is the fresher
  // record this app itself wrote).
  for (const r of v2Rows) byId.set(r.id, { ...r, active: r.id === pointer?.snapshotId });
  for (const m of checkpoints?.items ?? []) {
    byId.set(m.id, { ...m, active: m.kind === "snapshot" && m.id === pointer?.snapshotId });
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
 *  EITHER layout. */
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
 *  Works for EITHER layout. */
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

/** Protect / unprotect a snapshot (PRD §6.3 — protected rows are exempt
 *  from deletion and automatic cleanup). v1 rows store the flag in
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

/** Delete an eligible snapshot: never the ACTIVE one, never a PROTECTED
 *  one, never the LAST remaining one. Garbage-collects blobs that are
 *  referenced by no remaining checkpoint (bounded, exhaustive, safe). */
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

  // Remove the row + the manifest files, then GC unreferenced blobs.
  const remaining = snapshotRows.filter((i) => i.id !== snapshotId);
  if (remaining.length > GC_MANIFEST_CAP) {
    // Too many manifests to verify exhaustively → skip GC (safe: blobs stay).
    checkpoints.items = checkpoints.items.filter((i) => i.id !== snapshotId);
    await writeCheckpoints(hf, checkpoints, `OnyxAgent: delete snapshot ${snapshotId} (blob GC skipped — too many snapshots)`);
    return { ok: true, deletedBlobs: 0 };
  }

  // Compute the union of blobs referenced by REMAINING snapshots.
  const remainingShas = new Set<string>();
  const remainingManifests = await Promise.all(remaining.map((r) => readManifest(hf, r.id).catch(() => null)));
  for (const m of remainingManifests) {
    for (const f of m?.files ?? []) remainingShas.add(f.sha256);
  }

  const removedManifest = await readManifest(hf, snapshotId).catch(() => null);
  const removedShas = new Set((removedManifest?.files ?? []).map((f) => f.sha256));
  const gcShas = [...removedShas].filter((s) => !remainingShas.has(s));

  checkpoints.items = checkpoints.items.filter((i) => i.id !== snapshotId);
  const deletePaths = [manifestPath(snapshotId), ...gcShas.flatMap((s) => {
    const entry = removedManifest?.files.find((f) => f.sha256 === s);
    return Array.from({ length: entry?.parts ?? 1 }, (_, i) => blobPath(s, i));
  })];
  // Blob GC honors shared references by construction: only shas absent from
  // every remaining manifest are deleted (PRD §3.5, §10).
  if (deletePaths.length > 0) {
    await hf.deletePaths(deletePaths, { summary: `OnyxAgent: delete snapshot ${snapshotId} + ${gcShas.length} unreferenced blob(s)` });
  }
  await writeCheckpoints(hf, checkpoints, `OnyxAgent: delete snapshot ${snapshotId}`);
  return { ok: true, deletedBlobs: gcShas.length };
}

/** Record a restore event in the checkpoints list (PRD §6.3). */
export async function recordRestoreEvent(hf: HfHubClient, snapshotId: string, generation: number): Promise<void> {
  const checkpoints = (await readCheckpoints(hf).catch(() => null)) ?? { v: 2 as const, items: [] };
  checkpoints.items.push({
    id: `restore_${Date.now().toString(36)}`,
    kind: "restore",
    createdAt: new Date().toISOString(),
    generation,
    totalFiles: 0,
    totalBytes: 0,
    source: "restore",
    restoredSnapshotId: snapshotId,
  });
  checkpoints.items = checkpoints.items.slice(0, CHECKPOINT_LIST_CAP);
  await writeCheckpoints(hf, checkpoints, `OnyxAgent: restored ${snapshotId}`);
}

/** Build a downloadable ZIP (store method — no recompression) of a whole
 *  snapshot. All files are hash-verified while assembling. */
export async function buildSnapshotZip(
  hf: HfHubClient,
  snapshotId: string,
): Promise<{ blob: Blob; size: number; fileCount: number }> {
  const manifest = await readManifest(hf, snapshotId);
  if (!manifest) throw new Error(`Snapshot ${snapshotId} has no manifest`);
  const entries: Record<string, Uint8Array> = {};
  let failed = 0;
  const list = manifest.files.slice();
  await pool(list, DOWNLOAD_CONCURRENCY, async (f) => {
    try {
      entries[f.path] = await downloadFileBytes(hf, f);
    } catch {
      failed++;
    }
  });
  if (failed > 0) throw new Error(`${failed} file(s) failed verification — archive aborted`);
  const zipped = zipSync(entries, { level: 0 });
  return { blob: new Blob([zipped as unknown as BlobPart], { type: "application/zip" }), size: zipped.length, fileCount: list.length };
}

/** Gzip helper retained for callers that compress payloads elsewhere. */
export { gzipSync };
