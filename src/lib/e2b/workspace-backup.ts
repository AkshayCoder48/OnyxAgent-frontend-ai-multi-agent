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

import { AsyncLocalStorage } from "node:async_hooks";
import type { Dirent } from "node:fs";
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

/** Ownership lease window (PRD §13): twice the checkpoint interval by
 *  default. A heartbeat older than this is a stale owner and may be taken
 *  over by a new sandbox. */
export function workspaceLeaseMs(): number {
  const interval = Number(process.env.ONYX_WORKSPACE_CHECKPOINT_INTERVAL_MS ?? 300_000);
  return Math.max(2 * (Number.isFinite(interval) ? interval : 300_000), 600_000);
}

/** Configurable workspace archive cap (default 256 MB). Snapshots REFUSE to
 *  commit (loudly) rather than silently dropping files over the cap. */
export function workspaceBackupMaxBytes(): number {
  const raw = Number(process.env.ONYX_WORKSPACE_BACKUP_MAX_BYTES ?? 256 * 1024 * 1024);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 256 * 1024 * 1024;
}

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
  | "periodic"
  /** After every completed mutating AI job (auto-persistence, PRD §7.1). */
  | "post_job";

export interface LatestBackupPointer {
  version: 1;
  workspaceKey: string;
  snapshotId: string;
  archiveSha256: string;
  byteLength: number;
  fileCount: number;
  updatedAt: number;
  previousSnapshotId: string | null;
  /** LEASE / OWNERSHIP (PRD §13): the sandbox that owns the workspace's
   *  active version. A different, FRESH owner rejects later activations
   *  from stale sandboxes (older sandboxes can never replace a newer
   *  active workspace with an outdated version). */
  ownerSandboxId?: string;
  ownerHeartbeatAt?: number;
}

export interface WorkspaceBackupStorageAdapter {
  readonly backendName: "r2" | "huggingface" | "local" | "memory";
  putObject(key: string, data: Uint8Array, contentType: string): Promise<void>;
  getObject(key: string): Promise<Uint8Array | null>;
  /** Best-effort key listing for observability (Settings status). Absent
   *  = backend cannot list (callers treat that as "unsupported"). */
  listKeys?(prefix: string, limit?: number): Promise<string[]>;
  /** Bulk delete (snapshot recycling / GC — Workspace Persistence PRD §4).
   *  Absent = backend cannot delete (GC skips honestly). Implementations
   *  must treat already-missing keys as success. */
  deleteObjects?(keys: string[]): Promise<void>;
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
  /** True when the workspace was byte-identical to the active snapshot
   *  and nothing was uploaded (dedup — PRD §4). */
  noOp?: boolean;
  /** WIPE GUARD: the local workspace is EMPTY while the active snapshot
   *  holds files — the push was REFUSED so a wiped/emptied sandbox can
   *  never override a good snapshot (PRD §§7.2/8.1). Callers should
   *  restore the active snapshot instead. */
  wipedWorkspace?: boolean;
}

export interface BackupRestoreVerificationResult {
  ok: boolean;
  verified: boolean;
  configured: boolean;
  backend: string;
  snapshotId: string | null;
  manifest: WorkspaceBackupManifest | null;
  archiveBytes: Uint8Array | null;
  /** V2 (blobs) restore: the fetched + sha-verified file contents. */
  restoredFiles?: Array<{ path: string; bytes: Uint8Array }>;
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

/** Parse a Retry-After header (seconds or HTTP date) → ms, or null. */
function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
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

  async listKeys(prefix: string, limit = 500): Promise<string[]> {
    return Array.from(this.objects.keys())
      .filter((k) => k.startsWith(prefix))
      .slice(0, limit);
  }

  async deleteObjects(keys: string[]): Promise<void> {
    for (const k of keys) this.objects.delete(k);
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

  async listKeys(prefix: string, limit = 500): Promise<string[]> {
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      if (out.length >= limit) return;
      const entries = await fs
        .readdir(path.join(this.rootDir, rel), { withFileTypes: true })
        .catch(() => [] as Dirent[]);
      for (const entry of entries) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(childRel);
        else if (childRel.startsWith(prefix)) out.push(childRel);
        if (out.length >= limit) return;
      }
    };
    await walk("");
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

  private buildSignedHeaders(method: "PUT" | "GET" | "DELETE", objectKey: string, payloadHash: string, contentType?: string) {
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

  /** S3 DELETE per key (snapshot GC). Already-missing keys are success.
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

  /** S3 ListObjectsV2 (SigV4 with canonical query string). */
  async listKeys(prefix: string, limit = 500): Promise<string[]> {
    const emptyHash = computeSha256Hex("");
    const out: string[] = [];
    let continuationToken: string | null = null;
    do {
      const params = new Map<string, string>([
        ["list-type", "2"],
        ["max-keys", "1000"],
        ["prefix", prefix],
      ]);
      if (continuationToken) params.set("continuation-token", continuationToken);
      const canonicalQuery = [...params.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&");
      const now = new Date();
      const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
      const dateStamp = amzDate.slice(0, 8);
      const host = this.endpoint.host;
      const headerMap: Record<string, string> = {
        host,
        "x-amz-content-sha256": emptyHash,
        "x-amz-date": amzDate,
      };
      const sortedKeys = Object.keys(headerMap).sort();
      const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]}\n`).join("");
      const signedHeaders = sortedKeys.join(";");
      const canonicalRequest = [
        "GET",
        `/${encodeURIComponent(this.bucket)}/`,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        emptyHash,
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
      const resp = await fetch(
        `${this.endpoint.origin}/${encodeURIComponent(this.bucket)}?${canonicalQuery}`,
        {
          method: "GET",
          headers: {
            ...headerMap,
            Authorization:
              `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, ` +
              `SignedHeaders=${signedHeaders}, Signature=${signature}`,
          },
        },
      );
      if (!resp.ok) throw new Error(`R2 LIST failed (${resp.status})`);
      const xml = await resp.text();
      out.push(
        ...[...xml.matchAll(/<Key>([^<]+)<\/Key>/g)]
          .map((m) => m[1] as string)
          .filter((k) => k.startsWith(prefix)),
      );
      const next = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      continuationToken = next?.[1] ?? null;
    } while (continuationToken && out.length < limit);
    return out.slice(0, limit);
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
  private readonly apiBase = "https://huggingface.co";

  constructor(config: { token: string; repo: string }) {
    this.token = config.token.trim();
    this.repo = config.repo.trim().replace(/^\/+/g, "").replace(/\/+$/g, "");
  }

  /**
   * LIVE-VERIFIED STORAGE FORMAT (2026-12-18, real API): the Hub commit
   * endpoint REJECTS binary payloads ("Your push was rejected because it
   * contains binary files. Please use xet") — so every object, including
   * the workspace .tar.gz archive, is stored as a base64 TEXT payload
   * (encoding "utf-8"). Pure ASCII passes the text sniff; a 2MB gzip
   * archive round-tripped with an exact SHA-256 match in the live test.
   */
  private textRecord(key: string, data: Uint8Array): string {
    return JSON.stringify({
      key: "file",
      value: {
        content: Buffer.from(data).toString("base64"),
        path: key,
        encoding: "utf-8",
      },
    });
  }

  async putObject(key: string, data: Uint8Array): Promise<void> {
    await this.commitObjects([{ key, data }]);
  }

  /**
   * ATOMIC MULTI-OBJECT COMMIT: the snapshot archive, manifest, and the
   * latest.json pointer land in ONE Hub commit — all objects appear
   * together or not at all, so the pointer can never reference a missing
   * or half-uploaded archive (PRD: never activate an incomplete snapshot).
   */
  async commitObjects(files: Array<{ key: string; data: Uint8Array }>): Promise<void> {
    if (files.length === 0) return;
    const ndjson = [
      JSON.stringify({
        key: "header",
        value: { summary: `onyx workspace: ${files.length} object(s)` },
      }),
      ...files.map((f) => this.textRecord(f.key, f.data)),
    ].join("\n");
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
        new Error(`Hugging Face commit failed (${resp.status}): ${detail.slice(0, 200)}`),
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
    ].join("\n");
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
        new Error(`Hugging Face delete commit failed (${resp.status}): ${detail.slice(0, 200)}`),
        {
          status: resp.status,
          retryAfterMs: parseRetryAfterMs(resp.headers.get("retry-after")),
        },
      );
    }
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const encoded = key
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const resp = await fetch(
      `${this.apiBase}/datasets/${this.repo}/resolve/main/${encoded}`,
      { headers: { Authorization: `Bearer ${this.token}` } },
    );
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`Hugging Face fetch failed (${resp.status})`);
    }
    // Objects are stored as base64 text (see textRecord). Decode, with a
    // round-trip guard so legacy plain-text objects still read correctly.
    const text = (await resp.text()).trim();
    const buf = Buffer.from(text, "base64");
    if (buf.toString("base64") === text && text.length > 0) {
      return new Uint8Array(buf);
    }
    return new TextEncoder().encode(text);
  }

  /** Hub dataset tree listing (recursive, Link-header pagination). */
  async listKeys(prefix: string, limit = 500): Promise<string[]> {
    const out: string[] = [];
    let url: string | null = `${this.apiBase}/api/datasets/${this.repo}/tree/main?recursive=true`;
    while (url && out.length < limit) {
      const resp: Response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.token}` },
        cache: "no-store",
      });
      if (!resp.ok) {
        throw new Error(`Hugging Face tree listing failed (${resp.status})`);
      }
      const items = (await resp.json()) as Array<{ path: string; type: string }>;
      for (const item of items) {
        if (item.type === "file" && item.path.startsWith(prefix)) out.push(item.path);
      }
      const link: string = resp.headers.get("link") ?? "";
      const next = link.match(/<([^>]+)>;\s*rel="next"/);
      url = next?.[1] ?? null;
    }
    return out.slice(0, limit);
  }
}

/**
 * BYOK REQUEST SCOPING (Settings → API Keys → Hugging Face): a user's
 * browser-vault HF token + repo ride on every /api/sandbox request. The
 * POST handler wraps its action switch in `runWithBackupCreds` so every
 * resolveConfiguredBackupAdapter() call inside that request — sandbox
 * creation (restore-on-create + checkpoint loop), rotation (pre_rotate),
 * pause (pre_pause), and the manual backup/restore actions — prefers the
 * client-held credentials over the server env vars. AsyncLocalStorage
 * keeps the scope request-correct on warm serverless instances.
 */
const backupCredsStorage = new AsyncLocalStorage<{ hfToken?: string; hfRepo?: string }>();

export function runWithBackupCreds<T>(creds: { hfToken?: string; hfRepo?: string }, fn: () => T): T {
  return backupCredsStorage.run(creds, fn);
}

function requestBackupOverrides(): { hfToken?: string; hfRepo?: string } {
  return backupCredsStorage.getStore() ?? {};
}

/**
 * Validate a BYOK backup credential pair. The token must look like an HF
 * access token; the repo must be `owner/name` shaped. Returns cleaned
 * values or null fields when absent/invalid.
 */
export function parseBackupCreds(raw: {
  hfToken?: unknown;
  hfRepo?: unknown;
}): { hfToken?: string; hfRepo?: string } {
  const token = typeof raw.hfToken === "string" ? raw.hfToken.trim() : "";
  const repo = typeof raw.hfRepo === "string" ? raw.hfRepo.trim() : "";
  return {
    ...(token.length >= 8 && token.length <= 256 ? { hfToken: token } : {}),
    ...(repo && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,90}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/.test(repo) ? { hfRepo: repo } : {}),
  };
}

/**
 * Verify BYOK backup credentials against the real Hub (the Test button):
 * checks the token (whoami), then that the dataset repo exists — creating
 * it as PRIVATE when missing — and read-back-verifies it. Never logs or
 * returns the token.
 */
export async function verifyHuggingFaceBackupAccess(opts: {
  token: string;
  repo: string;
}): Promise<{ ok: boolean; user?: string; repo?: string; created?: boolean; error?: string }> {
  const base = "https://huggingface.co";
  try {
    const who = await fetch(`${base}/api/whoami-v2`, {
      headers: { Authorization: `Bearer ${opts.token}` },
    });
    if (!who.ok) {
      return { ok: false, error: who.status === 401 || who.status === 403 ? "Token rejected by Hugging Face (401/403)." : `Hugging Face whoami failed (${who.status}).` };
    }
    const whoData = (await who.json()) as { name?: string };
    const repoInfo = await fetch(`${base}/api/datasets/${opts.repo}`, {
      headers: { Authorization: `Bearer ${opts.token}` },
    });
    if (repoInfo.status === 404) {
      const [owner, name] = opts.repo.split("/");
      const create = await fetch(`${base}/api/repos/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "dataset", organization: owner !== whoData.name ? owner : undefined, name, private: true }),
      });
      if (!create.ok && create.status !== 409) {
        return { ok: false, user: whoData.name, error: `Could not create the private dataset repo (${create.status}). Create "${opts.repo}" manually on huggingface.co.` };
      }
    } else if (!repoInfo.ok) {
      return { ok: false, user: whoData.name, error: `Dataset repo check failed (${repoInfo.status}).` };
    }
    // Read-back: the repo must be reachable with this token.
    const probe = await fetch(`${base}/api/datasets/${opts.repo}`, {
      headers: { Authorization: `Bearer ${opts.token}` },
    });
    if (!probe.ok) {
      return { ok: false, user: whoData.name, error: "Repo exists but is not accessible with this token." };
    }
    return { ok: true, user: whoData.name, repo: opts.repo, created: repoInfo.status === 404 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Structured-logging hook fired when the wipe guard refuses a push —
 *  replaced by the route layer so guard trips land in the checkpoint
 *  event log without this module importing the scheduler. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let logWipeGuardTrip: ((workspaceKey: string, trigger: BackupTrigger, fileCount: number) => void) | null = null;
export function setWipeGuardLogger(
  fn: ((workspaceKey: string, trigger: BackupTrigger, fileCount: number) => void) | null,
): void {
  logWipeGuardTrip = fn;
}

/**
 * Resolve the backup storage adapter: client-held BYOK credentials (the
 * request scope above) take precedence over the server env vars, which
 * remain the zero-config default. Returns null when nothing is configured.
 */
export function resolveConfiguredBackupAdapter(): WorkspaceBackupStorageAdapter | null {
  // BYOK HF credentials (Settings → API Keys) take precedence over EVERY
  // server backend — the user explicitly chose their own storage.
  const byok = requestBackupOverrides();
  if (byok.hfToken && byok.hfRepo) {
    return new HuggingFaceDatasetBackupAdapter({ token: byok.hfToken, repo: byok.hfRepo });
  }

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
  /** Owner lease (PRD §13): rejects activation when a DIFFERENT fresh
   *  owner holds the workspace (stale-sandbox protection). */
  owner?: { sandboxId: string; heartbeatAt: number };
  /** Reject a conflicting (non-stale) owner instead of overwriting. */
  enforceOwnership?: boolean;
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
    const archiveUnchangedFrom: string | null = null;
    let prevSha: string | null = null;
    try {
      const prevRaw = await opts.adapter.getObject(keys.latestKey);
      if (prevRaw) {
        const prevPtr = JSON.parse(new TextDecoder().decode(prevRaw)) as Partial<LatestBackupPointer>;
        if (typeof prevPtr.snapshotId === "string" && prevPtr.snapshotId !== snapshotId) {
          previousSnapshotId = prevPtr.snapshotId;
        }
        if (typeof prevPtr.archiveSha256 === "string") {
          prevSha = prevPtr.archiveSha256;
        }
        // LEASE / OWNERSHIP (PRD §13): a different owner with a fresh
        // heartbeat owns this workspace — a stale sandbox must NOT
        // activate an outdated snapshot over it.
        if (opts.owner && opts.enforceOwnership && prevPtr.ownerSandboxId
            && prevPtr.ownerSandboxId !== opts.owner.sandboxId
            && typeof prevPtr.ownerHeartbeatAt === "number") {
          const leaseMs = workspaceLeaseMs();
          if (now - prevPtr.ownerHeartbeatAt < leaseMs) {
            return {
              ok: false,
              configured: true,
              backend: opts.adapter.backendName,
              snapshotId: null,
              archiveSha256: null,
              byteLength: 0,
              fileCount: 0,
              attempts: 0,
              error: `Ownership conflict: workspace is owned by sandbox ${prevPtr.ownerSandboxId} (fresh lease); refusing to activate an outdated snapshot.`,
            };
          }
        }
      }
    } catch {
      // No valid prior pointer
    }

    // DEDUP / NO-OP CHECKPOINT (PRD §4): the archive is byte-identical to
    // the active snapshot — nothing changed, so nothing is uploaded and the
    // current pointer stays exactly as it is.
    if (prevSha === archiveSha256 && previousSnapshotId) {
      return {
        ok: true,
        configured: true,
        backend: opts.adapter.backendName,
        snapshotId: previousSnapshotId,
        archiveSha256,
        byteLength: opts.archiveBytes.byteLength,
        fileCount: sanitizedFiles.length,
        attempts: 0,
        noOp: true,
      };
    }

    const pointer: LatestBackupPointer = {
      version: 1,
      workspaceKey: safeWorkspace,
      snapshotId,
      archiveSha256,
      byteLength: opts.archiveBytes.byteLength,
      fileCount: sanitizedFiles.length,
      updatedAt: now,
      previousSnapshotId,
      ...(opts.owner
        ? { ownerSandboxId: opts.owner.sandboxId, ownerHeartbeatAt: opts.owner.heartbeatAt }
        : {}),
    };

    // 4. Verify the stored manifest matches the expected checksum. On
    //    sequential backends this happens BEFORE the pointer is promoted;
    //    on batch (atomic) backends the whole set is already committed, so
    //    this is a post-commit integrity check — a mismatch surfaces the
    //    failure (the restore path's own verification refuses corrupted
    //    snapshots and falls back to the previous one).
    const verifyStoredManifest = async () => {
      const readBackMan = await opts.adapter!.getObject(keys.manifestKey);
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
    };

    // ATOMIC ACTIVATION (batch backends — the HF adapter): archive +
    // manifest + latest.json pointer land in ONE commit. All objects
    // appear together or not at all, so the pointer can never reference a
    // missing or half-uploaded archive.
    const batch = (
      opts.adapter as {
        commitObjects?: (files: Array<{ key: string; data: Uint8Array }>) => Promise<void>;
      }
    ).commitObjects;
    if (typeof batch === "function") {
      const batchUp = await withBoundedRetry(
        () =>
          batch.call(opts.adapter, [
            { key: keys.archiveKey, data: opts.archiveBytes },
            { key: keys.manifestKey, data: manifestBytes },
            {
              key: keys.latestKey,
              data: new TextEncoder().encode(JSON.stringify(pointer)),
            },
          ]),
        { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
      );
      totalAttempts += batchUp.attempts;
      await verifyStoredManifest();
    } else {
      // SEQUENTIAL FALLBACK (non-batch backends): upload → verify → ONLY
      // THEN promote the pointer (steps 2-5 of the original design).
      const archUp = await withBoundedRetry(
        () => opts.adapter!.putObject(keys.archiveKey, opts.archiveBytes, "application/gzip"),
        { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
      );
      totalAttempts += archUp.attempts;

      const manUp = await withBoundedRetry(
        () => opts.adapter!.putObject(keys.manifestKey, manifestBytes, "application/json"),
        { maxAttempts: 3, baseDelayMs: opts.retryDelayMs ?? 150 },
      );
      totalAttempts += manUp.attempts;

      await verifyStoredManifest();

      // 5. Atomically promote latest.json pointer ONLY after archive +
      //    manifest verified.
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
    }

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

/** Per-workspace snapshot summary (observability: Settings status + the
 *  backup_list action). Reads each workspace's active pointer. */
export interface WorkspaceSnapshotSummary {
  workspaceKey: string;
  snapshotId: string | null;
  fileCount: number;
  byteLength: number;
  updatedAt: string | null;
}

export interface WorkspaceSnapshotListing {
  ok: boolean;
  configured: boolean;
  supported: boolean;
  backend: string;
  workspaces: WorkspaceSnapshotSummary[];
  error?: string;
}

/** List every persisted workspace + its ACTIVE snapshot (PRD §16 — makes
 *  "is persistence actually saving anything?" answerable at a glance:
 *  unconfigured / empty / active are three VISIBLE states now). */
export async function listWorkspaceSnapshots(
  adapter: WorkspaceBackupStorageAdapter | null,
): Promise<WorkspaceSnapshotListing> {
  if (!adapter) {
    return {
      ok: false,
      configured: false,
      supported: false,
      backend: "unconfigured",
      workspaces: [],
      error: "No snapshot storage configured — agent workspaces are NOT being backed up.",
    };
  }
  if (!adapter.listKeys) {
    return {
      ok: true,
      configured: true,
      supported: false,
      backend: adapter.backendName,
      workspaces: [],
      error: "This storage backend cannot list snapshots.",
    };
  }
  try {
    const keys = (await adapter.listKeys("workspaces/")) ?? [];
    const pointers = keys.filter((k) => k.startsWith("workspaces/") && k.endsWith("/latest.json"));
    const workspaces: WorkspaceSnapshotSummary[] = [];
    for (const key of pointers.slice(0, 50)) {
      const raw = await adapter.getObject(key).catch(() => null);
      if (!raw) continue;
      try {
        const ptr = JSON.parse(new TextDecoder().decode(raw)) as Partial<LatestBackupPointer>;
        workspaces.push({
          workspaceKey: key.slice("workspaces/".length, -"/latest.json".length),
          snapshotId: typeof ptr.snapshotId === "string" ? ptr.snapshotId : null,
          fileCount: typeof ptr.fileCount === "number" ? ptr.fileCount : 0,
          byteLength: typeof ptr.byteLength === "number" ? ptr.byteLength : 0,
          // Pointers store epoch millis (LatestBackupPointer.updatedAt) —
          // normalize both numeric and ISO-string forms to ISO 8601.
          updatedAt:
            typeof ptr.updatedAt === "number"
              ? new Date(ptr.updatedAt).toISOString()
              : typeof ptr.updatedAt === "string" && ptr.updatedAt
                ? ptr.updatedAt
                : null,
        });
      } catch {
        // Skip unreadable pointers — never fail the whole listing.
      }
    }
    workspaces.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    return { ok: true, configured: true, supported: true, backend: adapter.backendName, workspaces };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      supported: true,
      backend: adapter.backendName,
      workspaces: [],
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
    const manifest = JSON.parse(new TextDecoder().decode(manRes.result)) as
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
  const canon = sorted.map((f) => `${f.path}\u0000${f.sha256 ?? ""}`).join("\n");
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

/** Loose read-shape for pointer JSON: accepts v1 and v2 pointers (the
 *  version literal differs, so a strict intersection would be `never`). */
export type AnyBackupPointer = Partial<Omit<LatestBackupPointer, "version">> & {
  version?: number;
  layout?: string;
  contentSha256?: string;
};

export interface LatestBackupPointerV2 {
  version: 2;
  layout: "blobs-v2";
  contentSha256: string;
  workspaceKey: string;
  snapshotId: string;
  archiveSha256: string;
  byteLength: number;
  fileCount: number;
  updatedAt: number;
  previousSnapshotId: string | null;
  ownerSandboxId?: string;
  ownerHeartbeatAt?: number;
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
        const prevPtr = JSON.parse(new TextDecoder().decode(ptrRes.result)) as AnyBackupPointer;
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
          const prevMan = JSON.parse(new TextDecoder().decode(prevManRes.result)) as {
            files?: Array<{ path?: string; sha256?: string }>;
          };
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
          const man = JSON.parse(new TextDecoder().decode(raw)) as {
            createdAt?: number;
            files?: Array<{ sha256?: string }>;
          };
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
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  ".parcel-cache",
  "coverage",
  ".nyc_output",
  "__pypackages__",
  ".tox",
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
import glob, hashlib, json, os, time
ROOT = "/home/user"
EXCLUDES = set(${JSON.stringify(EXCLUDE_DIRS)})
MAX_BYTES = ${workspaceBackupMaxBytes()}
files = []
total = 0
oversized = []

# AGENT EXECUTION STATE (PRD §9): the sandbox scheduler keeps exec state
# under /home/user/.onyx/sched — it rides in the archive automatically. Also
# synthesize the canonical .onyx/agent-state.json view so any restorer can
# see the task/execution snapshot reference without parsing sched internals.
try:
    metas = sorted(glob.glob("/home/user/.onyx/sched/execs/*/meta.json"),
                   key=os.path.getmtime, reverse=True)
    state = {"version": 1, "status": "idle", "executions": []}
    for m in metas[:10]:
        try:
            with open(m) as fh:
                d = json.load(fh)
        except Exception:
            continue
        state["executions"].append({
            "exec_id": d.get("exec_id"),
            "state": d.get("state"),
            "stage": d.get("stage"),
            "updated_at": d.get("updated_at"),
        })
    if state["executions"] and state["executions"][0]["state"] in ("running", "starting"):
        state["status"] = "running"
    elif state["executions"]:
        state["status"] = state["executions"][0]["state"] or "idle"
    state["persisted_at"] = int(time.time() * 1000)
    os.makedirs("/home/user/.onyx", exist_ok=True)
    with open("/home/user/.onyx/agent-state.json", "w") as fh:
        json.dump(state, fh, indent=2)
except Exception:
    pass

# INCREMENTAL V2 (Workspace Persistence PRD §3): per-file sha256 instead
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
                  "totalBytes": total, "maxBytes": MAX_BYTES}))
`;

  try {
    const encodedPy = Buffer.from(pyScript, "utf8").toString("base64");
    const cmd = await sandbox.commands.run(
      `python3 -c "import base64; exec(base64.b64decode('${encodedPy}').decode('utf-8'))"`,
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
    }

    const parsed = JSON.parse((cmd.stdout || "{}").trim()) as {
      files?: WorkspaceFileEntry[];
      oversized?: Array<{ path: string; size: number }>;
    };
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    if (parsed.oversized && parsed.oversized.length > 0) {
      // NEVER commit a truncated snapshot (PRD: never mark an incomplete
      // upload as successful). Raise the cap via
      // ONYX_WORKSPACE_BACKUP_MAX_BYTES or reduce the workspace.
      return {
        ok: false,
        configured: true,
        backend: adapter.backendName,
        snapshotId: null,
        archiveSha256: null,
        byteLength: 0,
        fileCount: 0,
        attempts: 1,
        error: `Workspace exceeds the backup cap (${parsed.oversized.length} file(s) over limit; largest ${Math.max(...parsed.oversized.map((o) => o.size))} bytes). Snapshot refused to avoid silent truncation.`,
      };
    }
    // (v2: no archive read — only CHANGED files' bytes are read from the
    //  sandbox, one by one, inside the incremental commit below.)

    // WIPE GUARD (PRD §§7.2, 8.1, 14): a workspace with NO user files
    // (only the synthesized .onyx/ system state) while the active snapshot
    // holds MORE files is a wiped sandbox — not a legitimate
    // "deleted everything" job. Refuse the push so a wiped workspace can
    // never override a good snapshot; the post-job hook restores the
    // active snapshot instead. `allowEmpty` is the explicit escape hatch
    // for a deliberate wipe via push_workspace.
    const userFiles = files.filter((f) => !f.path.startsWith(".onyx/"));
    if (userFiles.length === 0 && !opts?.allowEmpty) {
      const status = await getBackupStatus({ adapter, workspaceKey });
      if (status.hasVerifiedBackup && (status.fileCount ?? 0) > files.length) {
        logWipeGuardTrip?.(workspaceKey, trigger, status.fileCount ?? 0);
        return {
          ok: false,
          configured: true,
          backend: adapter.backendName,
          snapshotId: status.latestSnapshotId,
          archiveSha256: null,
          byteLength: 0,
          fileCount: 0,
          attempts: 1,
          wipedWorkspace: true,
          error:
            "Wipe guard: the workspace has no user files but the active snapshot holds " +
            `${status.fileCount} file(s). Push refused; restore the active ` +
            "snapshot (retrieve_workspace) instead of overwriting it.",
        };
      }
    }
    return await createIncrementalVerifiedSnapshot({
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

/** ONYX.md — the workspace operating rules the AI reads at the start of
 *  every fresh sandbox (PRD §5). Written ONLY into genuinely-new
 *  workspaces; once written it rides inside every snapshot like any
 *  other file, so restored sandboxes keep the version they had. */
export const ONYX_MD_TEMPLATE = `# ONYX.md — Persistent Workspace Rules

This filesystem is a PERSISTENT LOGICAL WORKSPACE. The physical sandbox is
disposable; snapshots in external durable storage make it permanent.

## Identity
- This workspace belongs to this conversation (stable across sandbox
  resets, refreshes, background/foreground switches).
- .onyx/agent-state.json tracks execution state; .onyx/ holds system data.

## Before substantial work
1. Verify the workspace: expected files present, ONYX.md readable.
2. If the workspace is EMPTY, INCOMPLETE or STALE for an existing task:
   - Do NOT assume a new task. Do NOT recreate files from guesses.
   - Call retrieve_workspace, wait, verify restored files, then resume.
3. Never silently continue with an empty workspace when a recoverable
   one may exist.

## Persisting work
- push_workspace: call after important milestones / significant changes
  when immediate durable persistence matters.
- Automatic persistence also snapshots after every completed job — but
  do NOT assume a file write is durable until a push succeeds.

## Markdown knowledge (no Knowledge Base tool)
- Store long-term knowledge as organized Markdown under knowledge/.
- Read relevant knowledge/ files before decisions that depend on them.
- Update docs when facts change; separate files for separate topics.
- Decisions, architecture, discoveries, research — document when useful.

## Interrupted tasks
- Check .onyx/agent-state.json for the last verified state.
- Never claim unsaved work was saved; report what actually persisted.
`;

/** Bootstrap a GENUINELY-NEW workspace (no snapshot existed): ONYX.md +
 *  the knowledge/ skeleton. Never called over a recoverable workspace. */
export async function bootstrapWorkspaceTemplate(sandbox: Sandbox): Promise<void> {
  const py = `
import os
os.makedirs("/home/user/knowledge", exist_ok=True)
os.makedirs("/home/user/projects", exist_ok=True)
os.makedirs("/home/user/outputs", exist_ok=True)
os.makedirs("/home/user/uploads", exist_ok=True)
os.makedirs("/home/user/.onyx", exist_ok=True)
onyx = ${JSON.stringify(ONYX_MD_TEMPLATE)}
path = "/home/user/ONYX.md"
if not os.path.exists(path):
    with open(path, "w") as fh:
        fh.write(onyx)
print("bootstrapped")
`;
  const encoded = Buffer.from(py, "utf8").toString("base64");
  await sandbox.commands
    .run(
      `python3 -c "import base64; exec(base64.b64decode('${encoded}').decode('utf-8'))"`,
      { timeoutMs: 15_000 },
    )
    .catch(() => undefined);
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

  if (!verification.ok || !verification.verified) {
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
        # Strip ONE leading "./" only — lstrip("./") also strips the dot of
        # dot-directories (.onyx/...) and silently drops every dotfile
        # from the restore (found by the live E2E: the .onyx/initialized
        # marker vanished).
        name = member.name[2:] if member.name.startswith("./") else member.name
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
