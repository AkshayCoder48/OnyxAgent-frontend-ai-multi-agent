/**
 * File upload + retrieval helpers for chat attachments.
 *
 * Backendless mode: files are stored in OPFS (Origin Private File System)
 * via `@/lib/storage/opfs`, and metadata is tracked in IndexedDB via
 * `fileService` from `@/lib/services`. There is no server upload —
 * `uploadFile` writes the bytes directly to OPFS, creates a metadata row in
 * Dexie, and caches a blob URL the browser can fetch.
 *
 * `getFileUrl(fileId)` is synchronous — it returns the cached blob URL for
 * files that have been uploaded (or pre-loaded via `loadFileUrl`) in this
 * session, or `""` for files that haven't been warmed yet. Callers that need
 * to render historical attachments should call `loadFileUrl(fileId)` (or
 * `loadFileUrls(ids)`) first; the cache populates and the next render returns
 * the URL.
 */

import { ApiError } from "./api-client";
import { fileService } from "@/lib/services";
import { writeFileAtPath, makeBlobURL, readFile, isOPFSAvailable } from "@/lib/storage/opfs";
import { db } from "@/lib/db";
import { useAuthStore } from "@/stores";
import { notifyUploadsChanged } from "@/lib/uploads/registry";

export interface FileUploadResponse {
  id: string;
  filename: string;
  mime_type: string;
  size: number;
  file_type: string;
}

// In-memory LRU of fileId → blob URL, capped at BLOB_URL_CACHE_MAX
// entries. Populated by `uploadFile` and `loadFileUrl`; re-inserting an id
// refreshes its recency (Map preserves insertion order, so the FIRST key
// is always the least-recently-used). When a cap-exceeding insert evicts
// the LRU entry, its object URL is REVOKED — an unbounded, never-revoked
// map leaked the underlying blobs for the whole session (memory leak).
// Evicted ids simply miss in `getFileUrl`; callers re-warm them via
// `loadFileUrl`/`loadFileUrls` (which re-mint a fresh URL from OPFS).
const BLOB_URL_CACHE_MAX = 60;
const blobURLCache = new Map<string, string>();

// ── SESSION BLOB FALLBACK (Critical PRD 2026-12-30 §9) ─────────────────────
// In-memory bytes for uploads made while OPFS was unavailable (mobile
// webviews / private mode). Keyed by fileId; the registry row's
// storage_path carries the `memory://uploads/<id>/…` marker. Consumers
// resolve these through getSessionBlob — readUploadBytes
// (uploads/registry.ts) and readFileBytes fall back to it when the OPFS
// read fails, so the model's file tools and the vision path keep working
// for the session even without persistent storage.
const sessionBlobs = new Map<string, Blob>();

/** Remember an upload's bytes in the session fallback store. */
export function rememberSessionBlob(fileId: string, blob: Blob): void {
  // Re-put refreshes nothing (Map keeps the original key position) — but
  // re-putting the SAME bytes is harmless and keeps the API idempotent.
  sessionBlobs.set(fileId, blob);
}

/** The session-fallback bytes for an upload id, or null. */
export function getSessionBlob(fileId: string): Blob | null {
  return sessionBlobs.get(fileId) ?? null;
}

/** True when a storage path is a session-fallback marker. */
export function isSessionStoragePath(path: string): boolean {
  return typeof path === "string" && path.startsWith("memory://");
}

/** Insert/refresh a cache entry, evicting + revoking the LRU entry when
 *  the cap is exceeded. */
function cacheBlobUrl(fileId: string, url: string): void {
  // delete + set so a re-warmed id lands at the MRU end.
  blobURLCache.delete(fileId);
  blobURLCache.set(fileId, url);
  while (blobURLCache.size > BLOB_URL_CACHE_MAX) {
    const lruId = blobURLCache.keys().next().value;
    if (lruId === undefined) break;
    const lruUrl = blobURLCache.get(lruId);
    blobURLCache.delete(lruId);
    if (lruUrl) URL.revokeObjectURL(lruUrl);
  }
}

/** Revoke EVERY cached object URL and clear the cache (page teardown or
 *  explicit cleanup — frees the underlying blob memory immediately). */
export function revokeAllFileUrls(): void {
  for (const url of blobURLCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
  blobURLCache.clear();
}

// One-shot page-unload cleanup: the document dies with the page anyway,
// but revoking explicitly lets the browser drop the blob memory promptly
// (covers reloads/BFAT in the same tab too).
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => revokeAllFileUrls(), { once: true });
}

function fileTypeFromMime(mime: string): string {
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/msword"
  ) {
    return "docx";
  }
  return "text";
}

/**
 * Persist a chat attachment locally. The bytes go to OPFS at
 * `users/<userId>/files/<id>/<filename>`; the metadata row (with the OPFS
 * path) goes to IndexedDB via `fileService.create`. A blob URL is minted
 * immediately and cached so the caller can render the just-uploaded file.
 *
 * The `onProgress` callback is called with a percentage (0-100) as the
 * file is written to OPFS, so the UI can show a progress bar.
 *
 * Throws `ApiError(401, …)` if no user is signed in.
 */
export async function uploadFile(
  file: File,
  onProgress?: (percent: number) => void,
): Promise<FileUploadResponse> {
  const userId = useAuthStore.getState().user?.id;
  if (!userId) {
    throw new ApiError(401, "You must be signed in to upload files.");
  }

  // Report 0% immediately so the UI can show the progress bar.
  onProgress?.(0);

  const { nanoid } = await import("nanoid");
  const id = nanoid();
  const mimeType = file.type || "application/octet-stream";
  const fileType = fileTypeFromMime(mimeType);

  // Cache the blob URL up-front so the file card renders immediately.
  let blobUrl = blobURLCache.get(id);
  if (!blobUrl) {
    try {
      blobUrl = URL.createObjectURL(file);
      cacheBlobUrl(id, blobUrl);
    } catch {
      blobUrl = "";
    }
  }

  // Report 10% after blob URL creation.
  onProgress?.(10);

  try {
    const safeName = file.name.replace(/[\\/]+/g, "_");
    const subPath = `files/${id}`;
    const dirPath = `users/${userId}/${subPath}`;

    // Report 30% before OPFS write.
    onProgress?.(30);

    // ── MOBILE OPFS FALLBACK (Critical PRD 2026-12-30 §9) ──────────
    // "The AI sometimes cannot properly see and understand uploaded
    // images through the mobile viewport": some mobile browsers (in-app
    // webviews, iOS private mode, older Safari/Chrome) lack OPFS — the
    // OLD path threw right here, so the attachment NEVER reached the
    // model even though the preview (blob URL) looked fine. The bytes
    // now fall back to an IN-MEMORY session store: the upload registers,
    // the preview renders, and read_uploaded_file / mirrorUploadToSandbox
    // / /api/vision resolve the bytes through readUploadBytes()'s
    // fallback — the model receives the image within this session.
    // (Session-scoped by nature — strictly better than a hard failure.)
    let storagePath: string;
    if (!isOPFSAvailable()) {
      rememberSessionBlob(id, new Blob([file], { type: mimeType }));
      storagePath = `memory://uploads/${id}/${safeName}`;
      console.info(
        "[file-api] OPFS unavailable — upload kept in the session fallback (a refresh will not retain it).",
      );
    } else {
    // Use the EXACT SAME pattern as the skill installer:
    //   1. Read into ArrayBuffer
    //   2. Copy into a fresh ArrayBuffer (avoids the modern
    //      Uint8Array<ArrayBufferLike> shape that some OPFS impls reject)
    //   3. Wrap in a new Blob
    //   4. Write via writeFileAtPath(dirPath, filename, blob)
    // This is proven to work for skill uploads and avoids silent failures.
    const raw = new Uint8Array(await file.arrayBuffer());
    const buf = new ArrayBuffer(raw.byteLength);
    new Uint8Array(buf).set(raw);
    const blob = new Blob([buf], { type: mimeType });
    storagePath = await writeFileAtPath(dirPath, safeName, blob);

    // VERIFY PERSISTENCE (PRD §3): the upload only becomes "uploaded" after
    // the stored bytes are read back and their size matches. No fake success.
    const stored = await readFile(storagePath);
    if (!stored || stored.size !== blob.size) {
      throw new Error(
        `Persistence verification failed for ${safeName} (stored ${stored?.size ?? 0}B of ${blob.size}B).`,
      );
    }

    // Workspace copy: users/<uid>/workspace/uploads/<name> — this is the
    // folder the Files sidebar's Uploads section and the workspace tooling
    // operate on. COLLISION-SAFE: never overwrite an unrelated file with the
    // same name — a collision gets a short fileId prefix.
    try {
      let wsName = safeName;
      try {
        const existing = await readFile(`users/${userId}/workspace/uploads/${safeName}`);
        if (existing && existing.size !== blob.size) {
          wsName = `${id.slice(0, 6)}-${safeName}`;
        }
      } catch {
        /* no existing file — keep the clean name */
      }
      await writeFileAtPath(
        `users/${userId}/workspace/uploads`,
        wsName,
        new Blob([buf], { type: mimeType }),
      );
    } catch {
      // best-effort — the canonical copy (files/<id>/) is already verified.
    }
    }

    // Report 70% after OPFS write + verification, before DB insert.
    onProgress?.(70);

    await fileService.create(userId, {
      id,
      filename: file.name,
      mime_type: mimeType,
      size: file.size,
      storage_path: storagePath,
      file_type: fileType,
    });

    // Registry changed — the Files sidebar's Uploads section refreshes.
    notifyUploadsChanged();

    // Report 100% — upload complete (persisted + verified + registered).
    onProgress?.(100);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const message = err instanceof Error ? err.message : "Upload failed";
    throw new ApiError(500, message, err);
  }

  return {
    id,
    filename: file.name,
    mime_type: mimeType,
    size: file.size,
    file_type: fileType,
  };
}

/**
 * Build a fetchable URL for a chat attachment. Synchronous — returns the
 * cached blob URL if `uploadFile` or `loadFileUrl` has warmed the cache for
 * this id, or `""` otherwise. Callers that need to render historical
 * attachments should call `loadFileUrl(id)` (async) first to populate the
 * cache; the next render will return the URL.
 */
export function getFileUrl(fileId: string): string {
  return blobURLCache.get(fileId) ?? "";
}

/**
 * Async helper — load a file's blob URL from OPFS, cache it, and return it.
 * Safe to call repeatedly; subsequent calls return the cached URL without
 * re-reading OPFS. Returns `""` if the file metadata isn't found.
 */
export async function loadFileUrl(fileId: string): Promise<string> {
  const cached = blobURLCache.get(fileId);
  if (cached) {
    // LRU touch — re-insert as most-recently-used so files still being
    // rendered don't age out from under hot paths.
    blobURLCache.delete(fileId);
    blobURLCache.set(fileId, cached);
    return cached;
  }
  const userId = useAuthStore.getState().user?.id;
  if (!userId) return "";
  const row = await fileService.get(fileId, userId);
  if (!row) return "";
  try {
    const url = await makeBlobURL(row.storage_path);
    cacheBlobUrl(fileId, url);
    return url;
  } catch {
    return "";
  }
}

/**
 * Warm the cache for a batch of file ids. Useful when loading a
 * conversation's history — call this with every attached file id so the
 * subsequent `getFileUrl(id)` calls in render return the URL on the first
 * paint. Failures are swallowed (the URL just stays "").
 */
export async function loadFileUrls(fileIds: string[]): Promise<void> {
  await Promise.all(fileIds.map((id) => loadFileUrl(id).catch(() => {})));
}

/**
 * Read a file's bytes from OPFS (e.g. for sending to the agent as base64).
 * Returns null if the file isn't found or OPFS isn't available.
 */
export async function readFileBytes(fileId: string): Promise<Blob | null> {
  const userId = useAuthStore.getState().user?.id;
  if (!userId) return null;
  const row = await fileService.get(fileId, userId);
  if (!row) return null;
  try {
    return await readFile(row.storage_path);
  } catch {
    // SESSION FALLBACK (2026-12-30 §9): an upload made while OPFS was
    // unavailable resolves from the in-memory session store.
    return getSessionBlob(fileId);
  }
}

/**
 * Upload a file to the E2B sandbox at /home/user/<filename>.
 *
 * Sandbox targeting (per-chat isolation): a CODE-MODE chat passes its
 * `conversationId` + sandboxMode "separate" so the attachment lands in the
 * app's OWN sandbox (one chat = one app = its own files); agent-mode callers
 * keep the default ("shared" — the user-level workspace, unchanged).
 * No-op if no sandbox API key is provided.
 *
 * NOTE: the LIVE chat-attachment upload path mirrors files through
 * `mirrorUploadToSandbox` (uploads/registry.ts), which applies this exact
 * code-chat / agent-chat rule automatically (no caller changes needed).
/**
 * Direct Dexie access for components that need to list / link / delete files
 * (e.g. the FileSidebar). Kept here so the file-api module is the single
 * import point for chat-attachment code.
 */
export { fileService, db };
