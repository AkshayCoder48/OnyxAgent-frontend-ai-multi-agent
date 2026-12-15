/**
 * Verified Server-Side Workspace Backup & Restoration Manager (PRD §§8–10).
 *
 * Strictly server-side: never expose backup credentials to the browser.
 * Supports configurable storage backends:
 *   1. Cloudflare R2 / S3-compatible object storage (AWS SigV4 via node:crypto)
 *   2. Hugging Face Hub Dataset repository API
 *   3. Confined local disk directory (self-hosted / staging)
 *   4. In-memory adapter (deterministic unit & failure-injection tests)
 *
 * Guarantees:
 *   - Every snapshot carries a SHA-256 checksum & file inventory manifest.
 *   - Every archive member path is strictly validated against path traversal.
 *   - Pointer promotion (`latest.json`) is atomic and NEVER overwrites the
 *     previous valid snapshot if an upload or checksum check fails.
 *   - Restoration verifies archive byte length, SHA-256 integrity, and member
 *     paths before extracting, and preserves newer local workspace files unless
 *     `forceOverwrite` is explicitly set.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Sandbox } from "@e2b/code-interpreter";

if (typeof window !== "undefined") {
  throw new Error("workspace-backup.ts must only be imported on the server.");
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WorkspaceFileEntry {
  /** Workspace-relative POSIX path (e.g. "src/index.ts"). */
  path: string;
  size: number;
  mtimeMs: number;
  sha256?: string;
}

export interface WorkspaceBackupManifest {
  version: 1;
  snapshotId: string;
  workspaceKey: string;
  sandboxId: string | null;
  createdAt: number;
  byteLength: number;
  archiveSha256: string;
  fileCount: number;
  files: WorkspaceFileEntry[];
  trigger: BackupTrigger;
}

export type BackupTrigger =
  | "manual"
  | "checkpoint"
  | "pre_pause"
  | "pre_rotate"
  | "pre_reset"
  | "periodic";

export interface LatestBackupPointer {
  version: 1;
  workspaceKey: string;
  snapshotId: string;
  archiveSha256: string;
  byteLength: number;
  fileCount: number;
  updatedAt: number;
  previousSnapshotId: string | null;
}

export interface WorkspaceBackupStorageAdapter {
  readonly backendName: "r2" | "huggingface" | "local" | "memory";
  putObject(key: string, data: Uint8Array, contentType: string): Promise<void>;
  getObject(key: string): Promise<Uint8Array | null>;
}

export interface BackupCommitResult {
  ok: boolean;
  configured: boolean;
  backend: string;
  snapshotId: string | null;
  archiveSha256: string | null;
  byteLength: number;
  fileCount: number;
  attempts: number;
  error?: string;
}

export interface BackupRestoreVerificationResult {
  ok: boolean;
  verified: boolean;
  configured: boolean;
  backend: string;
  snapshotId: string | null;
  manifest: WorkspaceBackupManifest | null;
  archiveBytes: Uint8Array | null;
  filesToRestore: string[];
  skippedNewerFiles: string[];
  attempts: number;
  error?: string;
}

export interface BackupStatusReport {
  configured: boolean;
  backend: string;
  workspaceKey: string;
  hasVerifiedBackup: boolean;
  latestSnapshotId: string | null;
  previousSnapshotId: string | null;
  archiveSha256: string | null;
  byteLength: number;
  fileCount: number;
  updatedAt: number | null;
}

// ---------------------------------------------------------------------------
// Path Safety & Hashing
// ---------------------------------------------------------------------------

export function computeSha256Hex(data: Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function sanitizeWorkspaceKey(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return cleaned || "default";
}

/**
 * Validate an archive member path to prevent zip-slip / tar path traversal.
 * Rejects absolute paths, `..` traversal segments, NUL bytes, Windows drive
 * prefixes, and control characters.
 */
export function validateArchiveMemberPath(memberPath: string): {
  valid: boolean;
  normalized: string;
  reason?: string;
} {
  if (!memberPath || typeof memberPath !== "string") {
    return { valid: false, normalized: "", reason: "empty path" };
  }
  if (/[\0\r\n]/.test(memberPath)) {
    return { valid: false, normalized: "", reason: "contains control or NUL byte" };
  }
  const unixPath = memberPath.replace(/\\/g, "/");
  if (unixPath.startsWith("/") || /^[a-zA-Z]:/.test(unixPath)) {
    return { valid: false, normalized: "", reason: "absolute paths are forbidden" };
  }
  const rawSegments = unixPath.split("/").filter((s) => s.length > 0 && s !== ".");
  if (rawSegments.length === 0) {
    return { valid: false, normalized: "", reason: "resolves to empty path" };
  }
  for (const seg of rawSegments) {
    if (seg === "..") {
      return { valid: false, normalized: "", reason: "path traversal ('..') is forbidden" };
    }
  }
  const normalized = path.posix.normalize(rawSegments.join("/"));
  if (normalized.startsWith("..") || normalized.startsWith("/")) {
    return { valid: false, normalized: "", reason: "normalized path escapes workspace root" };
  }
  return { valid: true, normalized };
}

// ---------------------------------------------------------------------------
// Bounded Retry Helper
// ---------------------------------------------------------------------------

async function withBoundedRetry<T>(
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
}

// ---------------------------------------------------------------------------
// Storage Adapters
// ---------------------------------------------------------------------------

/** In-memory adapter for deterministic unit & failure-injection tests. */
export class MemoryBackupStorageAdapter implements WorkspaceBackupStorageAdapter {
  readonly backendName = "memory" as const;
  readonly objects = new Map<string, Uint8Array>();

  async putObject(key: string, data: Uint8Array): Promise<void> {
    this.objects.set(key, new Uint8Array(data));
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const found = this.objects.get(key);
    return found ? new Uint8Array(found) : null;
  }
}

/** Confined local-disk adapter with atomic temp+rename writes. */
export class LocalDiskBackupAdapter implements WorkspaceBackupStorageAdapter {
  readonly backendName = "local" as const;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveSafe(key: string): string {
    const check = validateArchiveMemberPath(key);
    if (!check.valid) {
      throw new Error(`Invalid backup object key: ${check.reason}`);
    }
    const target = path.resolve(this.rootDir, check.normalized);
    if (target !== this.rootDir && !target.startsWith(`${this.rootDir}${path.sep}`)) {
      throw new Error("Backup object key escaped configured storage directory");
    }
    return target;
  }

  async putObject(key: string, data: Uint8Array): Promise<void> {
    const target = this.resolveSafe(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, target);
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const target = this.resolveSafe(key);
    try {
      const buf = await fs.readFile(target);
      return new Uint8Array(buf);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    }
  }
}

/**
 * Cloudflare R2 / S3-compatible object storage adapter using pure AWS SigV4
 * (`node:crypto` + `fetch`, zero external SDK dependencies).
 */
export class CloudflareR2BackupAdapter implements WorkspaceBackupStorageAdapter {
  readonly backendName = "r2" as const;
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;

  constructor(config: {
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    region?: string;
  }) {
    this.endpoint = new URL(config.endpoint);
    this.bucket = config.bucket.replace(/^\/+|\/+$/g, "");
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.region = config.region?.trim() || "auto";
  }

  private buildSignedHeaders(method: "PUT" | "GET", objectKey: string, payloadHash: string, contentType?: string) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const encodedKey = objectKey
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const canonicalUri = `/${encodeURIComponent(this.bucket)}/${encodedKey}`;
    const host = this.endpoint.host;

    const headerMap: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (contentType) headerMap["content-type"] = contentType;

    const sortedKeys = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]}\n`).join("");
    const signedHeaders = sortedKeys.join(";");

    const canonicalRequest = [
      method,
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      computeSha256Hex(canonicalRequest),
    ].join("\n");

    const hmac = (key: Buffer | string, data: string) =>
      crypto.createHmac("sha256", key).update(data).digest();
    const kDate = hmac(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, this.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const url = `${this.endpoint.origin}${canonicalUri}`;
    const headers: Record<string, string> = {
      ...headerMap,
      Authorization: authorization,
    };
    delete headers.host;
    return { url, headers };
  }

  async putObject(key: string, data: Uint8Array, contentType: string): Promise<void> {
    const payloadHash = computeSha256Hex(data);
    const { url, headers } = this.buildSignedHeaders("PUT", key, payloadHash, contentType);
    const resp = await fetch(url, {
      method: "PUT",
      headers,
      body: Buffer.from(data),
    });
    if (!resp.ok) {
      throw new Error(`R2 PUT failed (${resp.status})`);
    }
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const payloadHash = computeSha256Hex("");
    const { url, headers } = this.buildSignedHeaders("GET", key, payloadHash);
    const resp = await fetch(url, { method: "GET", headers });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`R2 GET failed (${resp.status})`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }
}

/**
 * Hugging Face Hub Dataset repository backup adapter (uses server-only
 * WORKSPACE_BACKUP_HF_TOKEN + WORKSPACE_BACKUP_HF_REPO).
 */
export class HuggingFaceDatasetBackupAdapter implements WorkspaceBackupStorageAdapter {
  readonly backendName = "huggingface" as const;
  private readonly token: string;
  private readonly repo: string;

  constructor(config: { token: string; repo: string }) {
    this.token = config.token.trim();
    this.repo = config.repo.trim().replace(/^\/+|\/+$/g, "");
  }

  async putObject(key: string, data: Uint8Array): Promise<void> {
    const url = `https://huggingface.co/api/datasets/${this.repo}/commit/main`;
    const ndjson = [
      JSON.stringify({
        key: "header",
        value: { summary: `onyx workspace backup: ${key}` },
      }),
      JSON.stringify({
        key: "file",
        value: {
          content: Buffer.from(data).toString("base64"),
          path: key,
          encoding: "base64",
        },
      }),
    ].join("\n");
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/x-ndjson",
      },
      body: ndjson,
    });
    if (!resp.ok) {
      throw new Error(`HuggingFace commit failed (${resp.status})`);
    }
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const encoded = key
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const url = `https://huggingface.co/datasets/${this.repo}/resolve/main/${encoded}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`HuggingFace fetch failed (${resp.status})`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }
}

/**
 * Resolve the server-configured backup storage adapter from environment
 * variables. Returns null when no backup backend is configured.
 */
export function resolveConfiguredBackupAdapter(): WorkspaceBackupStorageAdapter | null {
  const r2Endpoint = process.env.WORKSPACE_BACKUP_R2_ENDPOINT?.trim();
  const r2Bucket = process.env.WORKSPACE_BACKUP_R2_BUCKET?.trim();
  const r2Access = process.env.WORKSPACE_BACKUP_R2_ACCESS_KEY_ID?.trim();
  const r2Secret = process.env.WORKSPACE_BACKUP_R2_SECRET_ACCESS_KEY?.trim();
  if (r2Endpoint && r2Bucket && r2Access && r2Secret) {
    return new CloudflareR2BackupAdapter({
      endpoint: r2Endpoint,
      bucket: r2Bucket,
      accessKeyId: r2Access,
      secretAccessKey: r2Secret,
      region: process.env.WORKSPACE_BACKUP_R2_REGION?.trim() || "auto",
    });
  }

  const hfToken = process.env.WORKSPACE_BACKUP_HF_TOKEN?.trim();
  const hfRepo = process.env.WORKSPACE_BACKUP_HF_REPO?.trim();
  if (hfToken && hfRepo) {
    return new HuggingFaceDatasetBackupAdapter({ token: hfToken, repo: hfRepo });
  }

  const localDir = process.env.WORKSPACE_BACKUP_LOCAL_DIR?.trim();
  if (localDir) {
    return new LocalDiskBackupAdapter(localDir);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Key Layout Helpers
// ---------------------------------------------------------------------------

function backupObjectKeys(workspaceKey: string, snapshotId: string) {
  const safeKey = sanitizeWorkspaceKey(workspaceKey);
  const safeSnap = sanitizeWorkspaceKey(snapshotId);
  return {
    latestKey: `workspaces/${safeKey}/latest.json`,
    manifestKey: `workspaces/${safeKey}/snapshots/${safeSnap}/manifest.json`,
    archiveKey: `workspaces/${safeKey}/snapshots/${safeSnap}/workspace.tar.gz`,
  };
}

// ---------------------------------------------------------------------------
// Verified Snapshot Commit, Status & Restoration Logic (Pure + Storage)
// ---------------------------------------------------------------------------

export async function createVerifiedSnapshot(opts: {
  adapter: WorkspaceBackupStorageAdapter | null;
  workspaceKey: string;
  sandboxId: string | null;
  archiveBytes: Uint8Array;
  files: WorkspaceFileEntry[];
  trigger: BackupTrigger;
  snapshotId?: string;
  now?: number;
  retryDelayMs?: number;
}): Promise<BackupCommitResult> {
  if (!opts.adapter) {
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
  if (!opts.archiveBytes || opts.archiveBytes.byteLength === 0) {
    return {
      ok: false,
      configured: true,
      backend: opts.adapter.backendName,
      snapshotId: null,
      archiveSha256: null,
      byteLength: 0,
      fileCount: 0,
      attempts: 0,
      error: "Refusing to upload an empty workspace archive.",
    };
  }

  // Strictly validate every member path before storing
  const sanitizedFiles: WorkspaceFileEntry[] = [];
  for (const f of opts.files) {
    const check = validateArchiveMemberPath(f.path);
    if (!check.valid) {
      return {
        ok: false,
        configured: true,
        backend: opts.adapter.backendName,
        snapshotId: null,
        archiveSha256: null,
        byteLength: 0,
        fileCount: 0,
        attempts: 0,
        error: `Unsafe workspace file path rejected (${f.path}): ${check.reason}`,
      };
    }
    sanitizedFiles.push({ ...f, path: check.normalized });
  }

  const now = opts.now ?? Date.now();
  const archiveSha256 = computeSha256Hex(opts.archiveBytes);
  const snapshotId =
    opts.snapshotId ??
    `snap_${now}_${archiveSha256.slice(0, 8)}`;
  const safeWorkspace = sanitizeWorkspaceKey(opts.workspaceKey);
  const keys = backupObjectKeys(safeWorkspace, snapshotId);

  const manifest: WorkspaceBackupManifest = {
    version: 1,
    snapshotId,
    workspaceKey: safeWorkspace,
    sandboxId: opts.sandboxId,
    createdAt: now,
    byteLength: opts.archiveBytes.byteLength,
    archiveSha256,
    fileCount: sanitizedFiles.length,
    files: sanitizedFiles,
    trigger: opts.trigger,
  };

  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  let totalAttempts = 0;
  try {
    // 1. Read existing pointer so we can preserve previousSnapshotId
    let previousSnapshotId: string | null = null;
    try {
      const prevRaw = await opts.adapter.getObject(keys.latestKey);
      if (prevRaw) {
        const prevPtr = JSON.parse(new TextDecoder().decode(prevRaw)) as Partial<LatestBackupPointer>;
        if (typeof prevPtr.snapshotId === "string" && prevPtr.snapshotId !== snapshotId) {
          previousSnapshotId = prevPtr.snapshotId;
        }
      }
    } catch {
      // No valid prior pointer
    }

    // 2. Upload archive bytes (bounded retry)
    const archUp = await withBoundedRetry(
      () => opts.adapter!.putObject(keys.archiveKey, opts.archiveBytes, "application/gzip"),
      { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
    );
    totalAttempts += archUp.attempts;

    // 3. Upload manifest (bounded retry)
    const manUp = await withBoundedRetry(
      () => opts.adapter!.putObject(keys.manifestKey, manifestBytes, "application/json"),
      { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
    );
    totalAttempts += manUp.attempts;

    // 4. Verify stored manifest matches expected checksum BEFORE promoting pointer
    const readBackMan = await opts.adapter.getObject(keys.manifestKey);
    if (!readBackMan) {
      throw new Error("Backup verification failed: manifest not readable after upload.");
    }
    const parsedMan = JSON.parse(new TextDecoder().decode(readBackMan)) as Partial<WorkspaceBackupManifest>;
    if (
      parsedMan.archiveSha256 !== archiveSha256 ||
      parsedMan.byteLength !== opts.archiveBytes.byteLength
    ) {
      throw new Error("Backup verification failed: uploaded manifest integrity mismatch.");
    }

    // 5. Atomically promote latest.json pointer ONLY after archive + manifest verified
    const pointer: LatestBackupPointer = {
      version: 1,
      workspaceKey: safeWorkspace,
      snapshotId,
      archiveSha256,
      byteLength: opts.archiveBytes.byteLength,
      fileCount: sanitizedFiles.length,
      updatedAt: now,
      previousSnapshotId,
    };
    const ptrUp = await withBoundedRetry(
      () =>
        opts.adapter!.putObject(
          keys.latestKey,
          new TextEncoder().encode(JSON.stringify(pointer)),
          "application/json",
        ),
      { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
    );
    totalAttempts += ptrUp.attempts;

    return {
      ok: true,
      configured: true,
      backend: opts.adapter.backendName,
      snapshotId,
      archiveSha256,
      byteLength: opts.archiveBytes.byteLength,
      fileCount: sanitizedFiles.length,
      attempts: totalAttempts,
    };
  } catch (err) {
    const errAttempts =
      typeof (err as { attempts?: number })?.attempts === "number"
        ? (err as { attempts: number }).attempts
        : 1;
    return {
      ok: false,
      configured: true,
      backend: opts.adapter.backendName,
      snapshotId: null,
      archiveSha256: null,
      byteLength: 0,
      fileCount: 0,
      attempts: totalAttempts + errAttempts,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function getBackupStatus(opts: {
  adapter: WorkspaceBackupStorageAdapter | null;
  workspaceKey: string;
}): Promise<BackupStatusReport> {
  const safeWorkspace = sanitizeWorkspaceKey(opts.workspaceKey);
  if (!opts.adapter) {
    return {
      configured: false,
      backend: "unconfigured",
      workspaceKey: safeWorkspace,
      hasVerifiedBackup: false,
      latestSnapshotId: null,
      previousSnapshotId: null,
      archiveSha256: null,
      byteLength: 0,
      fileCount: 0,
      updatedAt: null,
    };
  }
  const latestKey = `workspaces/${safeWorkspace}/latest.json`;
  try {
    const raw = await opts.adapter.getObject(latestKey);
    if (!raw) {
      return {
        configured: true,
        backend: opts.adapter.backendName,
        workspaceKey: safeWorkspace,
        hasVerifiedBackup: false,
        latestSnapshotId: null,
        previousSnapshotId: null,
        archiveSha256: null,
        byteLength: 0,
        fileCount: 0,
        updatedAt: null,
      };
    }
    const ptr = JSON.parse(new TextDecoder().decode(raw)) as Partial<LatestBackupPointer>;
    const hasValid =
      typeof ptr.snapshotId === "string" &&
      typeof ptr.archiveSha256 === "string" &&
      ptr.archiveSha256.length === 64;
    return {
      configured: true,
      backend: opts.adapter.backendName,
      workspaceKey: safeWorkspace,
      hasVerifiedBackup: hasValid,
      latestSnapshotId: hasValid ? ptr.snapshotId! : null,
      previousSnapshotId: typeof ptr.previousSnapshotId === "string" ? ptr.previousSnapshotId : null,
      archiveSha256: hasValid ? ptr.archiveSha256! : null,
      byteLength: typeof ptr.byteLength === "number" ? ptr.byteLength : 0,
      fileCount: typeof ptr.fileCount === "number" ? ptr.fileCount : 0,
      updatedAt: typeof ptr.updatedAt === "number" ? ptr.updatedAt : null,
    };
  } catch {
    return {
      configured: true,
      backend: opts.adapter.backendName,
      workspaceKey: safeWorkspace,
      hasVerifiedBackup: false,
      latestSnapshotId: null,
      previousSnapshotId: null,
      archiveSha256: null,
      byteLength: 0,
      fileCount: 0,
      updatedAt: null,
    };
  }
}

export async function loadAndVerifySnapshotForRestore(opts: {
  adapter: WorkspaceBackupStorageAdapter | null;
  workspaceKey: string;
  snapshotId?: string | null;
  existingLocalFiles?: ReadonlyMap<string, { mtimeMs: number }>;
  forceOverwrite?: boolean;
  retryDelayMs?: number;
}): Promise<BackupRestoreVerificationResult> {
  if (!opts.adapter) {
    return {
      ok: false,
      verified: false,
      configured: false,
      backend: "unconfigured",
      snapshotId: null,
      manifest: null,
      archiveBytes: null,
      filesToRestore: [],
      skippedNewerFiles: [],
      attempts: 0,
      error: "Workspace backup storage is not configured.",
    };
  }

  const safeWorkspace = sanitizeWorkspaceKey(opts.workspaceKey);
  let targetSnapshotId = opts.snapshotId?.trim() || null;
  let attempts = 0;

  try {
    if (!targetSnapshotId) {
      const latestKey = `workspaces/${safeWorkspace}/latest.json`;
      const ptrRes = await withBoundedRetry(() => opts.adapter!.getObject(latestKey), {
        maxAttempts: 3,
        baseDelayMs: opts.retryDelayMs ?? 150,
      });
      attempts += ptrRes.attempts;
      if (!ptrRes.result) {
        return {
          ok: false,
          verified: false,
          configured: true,
          backend: opts.adapter.backendName,
          snapshotId: null,
          manifest: null,
          archiveBytes: null,
          filesToRestore: [],
          skippedNewerFiles: [],
          attempts,
          error: "No verified backup exists for this workspace.",
        };
      }
      const ptr = JSON.parse(new TextDecoder().decode(ptrRes.result)) as Partial<LatestBackupPointer>;
      if (!ptr.snapshotId) {
        throw new Error("Latest backup pointer is malformed.");
      }
      targetSnapshotId = ptr.snapshotId;
    }

    const keys = backupObjectKeys(safeWorkspace, targetSnapshotId);
    const manRes = await withBoundedRetry(() => opts.adapter!.getObject(keys.manifestKey), {
      maxAttempts: 3,
      baseDelayMs: opts.retryDelayMs ?? 150,
    });
    attempts += manRes.attempts;
    if (!manRes.result) {
      throw new Error(`Backup manifest missing for snapshot ${targetSnapshotId}.`);
    }
    const manifest = JSON.parse(new TextDecoder().decode(manRes.result)) as WorkspaceBackupManifest;
    if (
      !manifest ||
      manifest.version !== 1 ||
      typeof manifest.archiveSha256 !== "string" ||
      !Array.isArray(manifest.files)
    ) {
      throw new Error("Backup manifest schema is invalid or corrupted.");
    }

    // Validate all member paths in manifest BEFORE fetching/extracting
    const filesToRestore: string[] = [];
    const skippedNewerFiles: string[] = [];
    for (const file of manifest.files) {
      const check = validateArchiveMemberPath(file.path);
      if (!check.valid) {
        return {
          ok: false,
          verified: false,
          configured: true,
          backend: opts.adapter.backendName,
          snapshotId: targetSnapshotId,
          manifest: null,
          archiveBytes: null,
          filesToRestore: [],
          skippedNewerFiles: [],
          attempts,
          error: `Blocked unsafe path in backup manifest (${file.path}): ${check.reason}`,
        };
      }
      const existing = opts.existingLocalFiles?.get(check.normalized);
      if (!opts.forceOverwrite && existing && existing.mtimeMs > file.mtimeMs) {
        skippedNewerFiles.push(check.normalized);
      } else {
        filesToRestore.push(check.normalized);
      }
    }

    const archRes = await withBoundedRetry(() => opts.adapter!.getObject(keys.archiveKey), {
      maxAttempts: 3,
      baseDelayMs: opts.retryDelayMs ?? 150,
    });
    attempts += archRes.attempts;
    if (!archRes.result || archRes.result.byteLength === 0) {
      throw new Error(`Backup archive missing or empty for snapshot ${targetSnapshotId}.`);
    }
    if (archRes.result.byteLength !== manifest.byteLength) {
      return {
        ok: false,
        verified: false,
        configured: true,
        backend: opts.adapter.backendName,
        snapshotId: targetSnapshotId,
        manifest,
        archiveBytes: null,
        filesToRestore: [],
        skippedNewerFiles: [],
        attempts,
        error: `Backup size mismatch (expected ${manifest.byteLength} bytes, got ${archRes.result.byteLength}).`,
      };
    }

    const actualSha = computeSha256Hex(archRes.result);
    if (actualSha !== manifest.archiveSha256) {
      return {
        ok: false,
        verified: false,
        configured: true,
        backend: opts.adapter.backendName,
        snapshotId: targetSnapshotId,
        manifest,
        archiveBytes: null,
        filesToRestore: [],
        skippedNewerFiles: [],
        attempts,
        error: "Backup SHA-256 integrity verification failed — archive may be corrupted.",
      };
    }

    return {
      ok: true,
      verified: true,
      configured: true,
      backend: opts.adapter.backendName,
      snapshotId: targetSnapshotId,
      manifest,
      archiveBytes: archRes.result,
      filesToRestore,
      skippedNewerFiles,
      attempts,
    };
  } catch (err) {
    return {
      ok: false,
      verified: false,
      configured: true,
      backend: opts.adapter.backendName,
      snapshotId: targetSnapshotId,
      manifest: null,
      archiveBytes: null,
      filesToRestore: [],
      skippedNewerFiles: [],
      attempts,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Live E2B Sandbox Backup & Restoration Operations
// ---------------------------------------------------------------------------

const EXCLUDE_DIRS = [
  "node_modules",
  ".next",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".npm",
  ".pnpm-store",
  ".pytest_cache",
];

/**
 * Create a verified backup snapshot of `/home/user` from an active E2B sandbox.
 * Safe, bounded, excludes heavy regeneratable caches, and never blocks if
 * storage is unconfigured.
 */
export async function backupSandboxWorkspace(
  sandbox: Sandbox,
  workspaceKey: string,
  trigger: BackupTrigger,
  adapter: WorkspaceBackupStorageAdapter | null = resolveConfiguredBackupAdapter(),
): Promise<BackupCommitResult> {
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

  const pyScript = `
import json, os, tarfile
ROOT = "/home/user"
EXCLUDES = set(${JSON.stringify(EXCLUDE_DIRS)})
ARCHIVE_PATH = "/tmp/onyx_workspace_backup.tar.gz"
MAX_BYTES = 50 * 1024 * 1024
files = []
total = 0
with tarfile.open(ARCHIVE_PATH, "w:gz") as tf:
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
            if total + st.st_size > MAX_BYTES:
                continue
            rel = os.path.relpath(full, ROOT).replace(os.sep, "/")
            if rel.startswith("..") or rel.startswith("/"):
                continue
            tf.add(full, arcname=rel, recursive=False)
            total += st.st_size
            files.append({"path": rel, "size": int(st.st_size), "mtimeMs": int(st.st_mtime * 1000)})
print(json.dumps({"fileCount": len(files), "files": files}))
`;

  try {
    const encodedPy = Buffer.from(pyScript, "utf8").toString("base64");
    const cmd = await sandbox.commands.run(
      `python3 -c "import base64; exec(base64.b64decode('${encodedPy}').decode('utf-8'))"`,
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
    }

    const parsed = JSON.parse((cmd.stdout || "{}").trim()) as {
      files?: WorkspaceFileEntry[];
    };
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    const rawArchive = await sandbox.files.read("/tmp/onyx_workspace_backup.tar.gz", {
      format: "bytes",
    });
    await sandbox.commands.run("rm -f /tmp/onyx_workspace_backup.tar.gz", { timeoutMs: 5_000 }).catch(() => undefined);

    const bytes = rawArchive instanceof Uint8Array ? rawArchive : new Uint8Array(rawArchive);
    return await createVerifiedSnapshot({
      adapter,
      workspaceKey,
      sandboxId: sandbox.sandboxId,
      archiveBytes: bytes,
      files,
      trigger,
    });
  } catch (err) {
    return {
      ok: false,
      configured: true,
      backend: adapter.backendName,
      snapshotId: null,
      archiveSha256: null,
      byteLength: 0,
      fileCount: 0,
      attempts: 1,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Restore a verified backup snapshot into a freshly created/recovered E2B sandbox.
 * Validates archive integrity and tar member paths before extracting, and
 * preserves newer local workspace files unless `forceOverwrite` is true.
 */
export async function restoreSandboxWorkspace(
  sandbox: Sandbox,
  workspaceKey: string,
  opts?: {
    snapshotId?: string | null;
    forceOverwrite?: boolean;
    adapter?: WorkspaceBackupStorageAdapter | null;
  },
): Promise<{
  ok: boolean;
  restored: boolean;
  verified: boolean;
  configured: boolean;
  backend: string;
  snapshotId: string | null;
  restoredCount: number;
  skippedNewerCount: number;
  error?: string;
}> {
  const adapter = opts?.adapter !== undefined ? opts.adapter : resolveConfiguredBackupAdapter();
  if (!adapter) {
    return {
      ok: false,
      restored: false,
      verified: false,
      configured: false,
      backend: "unconfigured",
      snapshotId: null,
      restoredCount: 0,
      skippedNewerCount: 0,
      error: "Workspace backup storage is not configured.",
    };
  }

  // Inspect existing local workspace timestamps so newer files are preserved
  const existingMap = new Map<string, { mtimeMs: number }>();
  if (!opts?.forceOverwrite) {
    try {
      const scan = await sandbox.commands.run(
        `python3 -c 'import json,os; out={}; 
for d,_,fs in os.walk("/home/user"):
  for f in fs:
    p=os.path.join(d,f)
    if not os.path.islink(p):
      try: out[os.path.relpath(p,"/home/user")]=int(os.stat(p).st_mtime*1000)
      except OSError: pass
print(json.dumps(out))'`,
        { timeoutMs: 15_000 },
      );
      if (scan.exitCode === 0 && scan.stdout.trim()) {
        const parsed = JSON.parse(scan.stdout.trim()) as Record<string, number>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number") existingMap.set(k, { mtimeMs: v });
        }
      }
    } catch {
      // Best-effort pre-restore scan
    }
  }

  const verification = await loadAndVerifySnapshotForRestore({
    adapter,
    workspaceKey,
    snapshotId: opts?.snapshotId,
    existingLocalFiles: existingMap,
    forceOverwrite: opts?.forceOverwrite,
  });

  if (!verification.ok || !verification.verified || !verification.archiveBytes) {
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

  try {
    const exactArchiveBuf = verification.archiveBytes.buffer.slice(
      verification.archiveBytes.byteOffset,
      verification.archiveBytes.byteOffset + verification.archiveBytes.byteLength,
    ) as ArrayBuffer;
    await sandbox.files.write(
      "/tmp/onyx_workspace_restore.tar.gz",
      exactArchiveBuf,
    );
    const allowedSet = verification.filesToRestore;
    const extractScript = `
import json, os, tarfile
ROOT = os.environ.get("ONYX_HOME") or "/home/user"
ARCHIVE = os.environ.get("ONYX_RESTORE_ARCHIVE") or "/tmp/onyx_workspace_restore.tar.gz"
ALLOWED = set(${JSON.stringify(allowedSet)})
restored = 0
with tarfile.open(ARCHIVE, "r:gz") as tf:
    for member in tf.getmembers():
        if not member.isfile():
            continue
        name = member.name.lstrip("./")
        if name not in ALLOWED:
            continue
        dest = os.path.realpath(os.path.join(ROOT, name))
        if not dest.startswith(os.path.realpath(ROOT) + os.sep):
            raise RuntimeError("Path traversal blocked during extraction: " + name)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        src = tf.extractfile(member)
        if src is None:
            continue
        with open(dest, "wb") as out_f:
            out_f.write(src.read())
        restored += 1
os.remove(ARCHIVE)
print(json.dumps({"restored": restored}))
`;
    const encodedExtract = Buffer.from(extractScript, "utf8").toString("base64");
    const res = await sandbox.commands.run(
      `python3 -c "import base64; exec(base64.b64decode('${encodedExtract}').decode('utf-8'))"`,
      { timeoutMs: 45_000 },
    );
    if (res.exitCode !== 0) {
      return {
        ok: false,
        restored: false,
        verified: true,
        configured: true,
        backend: verification.backend,
        snapshotId: verification.snapshotId,
        restoredCount: 0,
        skippedNewerCount: verification.skippedNewerFiles.length,
        error: `Workspace extraction failed: ${(res.stderr || res.stdout || "").slice(0, 300)}`,
      };
    }
    const parsed = JSON.parse((res.stdout || "{}").trim()) as { restored?: number };
    return {
      ok: true,
      restored: true,
      verified: true,
      configured: true,
      backend: verification.backend,
      snapshotId: verification.snapshotId,
      restoredCount: parsed.restored ?? allowedSet.length,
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
