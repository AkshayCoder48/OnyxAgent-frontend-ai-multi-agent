"use client";

/**
 * Canonical uploads registry — the single source of truth for every
 * user-uploaded file (the File Persistence PRD's "canonical file record").
 *
 * ARCHITECTURE
 *   File Picker → uploadFile() [file-api.ts]
 *       ↓
 *   OPFS bytes:  users/<userId>/files/<fileId>/<filename>   (persistent)
 *       ↓ (verified — the write is read back before success is reported)
 *   Dexie record: chat_files row (fileId, name, mime, size, storage_path…)
 *       ↓
 *   ┌────────────┬───────────────────┬─────────────────┐
 *   │ Uploads UI │ Chat attachment   │ AI context      │
 *   │ (sidebar)  │ (files[] + tag)   │ (tools + tag)   │
 *   └────────────┴───────────────────┴─────────────────┘
 *       ↓ (best-effort, when a sandbox key exists)
 *   E2B sandbox mirror: uploads/<filename>  (binary-safe, base64)
 *
 * The Dexie `chat_files` row + the OPFS bytes it points at ARE the canonical
 * record. The chat message carries a structured hidden tag
 * `<user_uploaded_file file_id="…" name="…" … />` that references the record
 * by its stable fileId — never a blob URL, never a transient browser object.
 *
 * The tag is an INTERNAL representation. The UI must never render it raw:
 * `stripUploadTags()` removes it from displayed/copied text and the message
 * renderer shows the normal FileCard attachment chip instead.
 */

import { fileService } from "@/lib/services";
import { db } from "@/lib/db";
import { useAuthStore } from "@/stores";
import { getE2BClient, type E2BClient } from "@/lib/e2b/client";
import {
  readFile as opfsReadFile,
  deleteFile as opfsDeleteFile,
  isOPFSAvailable,
} from "@/lib/storage/opfs";
import { getSessionBlob } from "@/lib/file-api";

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

/** One canonical uploaded-file record (a `chat_files` row). */
export interface UploadedFileRecord {
  /** Stable file identity — never changes, referenced by the hidden tag. */
  fileId: string;
  userId: string;
  /** Message the file was attached to (null until the turn is persisted). */
  messageId: string | null;
  conversationId: string | null;
  /** Original filename as chosen by the user (display name). */
  filename: string;
  mimeType: string;
  size: number;
  /** OPFS path of the persisted bytes: users/<uid>/files/<fileId>/<name>. */
  storagePath: string;
  /** "image" | "pdf" | "docx" | "text". */
  fileType: string;
  uploadedAt: string;
}

// ---------------------------------------------------------------------------
// Hidden-tag protocol.
// ---------------------------------------------------------------------------

/**
 * Build the structured hidden tag for one attached file.
 * The tag is appended to the persisted message content so that (a) the AI
 * knows the file exists and can resolve it, and (b) the renderer can
 * reconstruct the attachment after a refresh even if the chat_files row is
 * somehow missing (defense in depth — files[] hydration is the primary path).
 */
export function buildUploadTag(file: {
  id: string;
  filename: string;
  mime_type?: string;
  size?: number;
}, sandboxPath?: string | null): string {
  const name = file.filename.replace(/"/g, "&quot;");
  const mime = (file.mime_type ?? "application/octet-stream").replace(/"/g, "&quot;");
  const size = typeof file.size === "number" ? file.size : 0;
  const sb = sandboxPath ? ` sandbox_path="${sandboxPath.replace(/"/g, "&quot;")}"` : "";
  return `<user_uploaded_file file_id="${file.id}" name="${name}" mime_type="${mime}" size="${size}"${sb} />`;
}

/** Build the full tag block appended to a user message with attachments.
 * `sandboxPaths` (when staging succeeded) adds the EXACT sandbox filesystem
 * path per file id — the model never re-searches for a known file. */
export function buildUploadTags(
  files: Array<{ id: string; filename: string; mime_type?: string; size?: number }>,
  sandboxPaths?: Record<string, string | null>,
): string {
  return files
    .map((f) => buildUploadTag(f, sandboxPaths?.[f.id] ?? null))
    .join("\n");
}

export interface ParsedUploadTag {
  fileId: string;
  name: string;
  mimeType: string;
  size: number;
  /** Exact sandbox filesystem path (uploads/<fileId>/<name>) when staging
   *  succeeded. Absent when no sandbox is configured. */
  sandboxPath?: string;
}

const UPLOAD_TAG_RE =
  /<user_uploaded_file\s+file_id="([^"]*)"\s+name="([^"]*)"\s+mime_type="([^"]*)"\s+size="(\d+)"(?:\s+sandbox_path="([^"]*)")?\s*\/>/g;

/** Legacy tag: `<@filename is uploaded check the workspace>` (pre-PRD). */
const LEGACY_TAG_RE = /<@([^>]+? is uploaded[^>]*)>/g;

/**
 * Parse every structured upload tag embedded in a message's content.
 * Accepts XML-escaped names in the tag (renders &quot; back to ").
 */
export function parseUploadTags(content: string | null | undefined): ParsedUploadTag[] {
  if (!content) return [];
  const out: ParsedUploadTag[] = [];
  const re = new RegExp(UPLOAD_TAG_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    out.push({
      fileId: m[1] ?? "",
      name: (m[2] ?? "").replace(/&quot;/g, '"').replace(/&amp;/g, "&"),
      mimeType: (m[3] ?? "application/octet-stream").replace(/&quot;/g, '"'),
      size: Number(m[4] ?? 0) || 0,
      sandboxPath: m[5] ? m[5].replace(/&quot;/g, '"') : undefined,
    });
  }
  return out;
}

/**
 * Remove every internal upload representation (structured tags AND the legacy
 * `<@… is uploaded …>` tags) from message text. Used by the renderer, the
 * clipboard copy, previews and exports — the tag must NEVER be user-visible.
 */
export function stripUploadTags(content: string | null | undefined): string {
  if (!content) return "";
  return content
    .replace(new RegExp(UPLOAD_TAG_RE.source, "g"), "")
    .replace(new RegExp(LEGACY_TAG_RE.source, "g"), "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when a message carries at least one upload tag (new or legacy). */
export function hasUploadTags(content: string | null | undefined): boolean {
  if (!content) return false;
  return new RegExp(UPLOAD_TAG_RE.source).test(content) || LEGACY_TAG_RE.test(content);
}

// ---------------------------------------------------------------------------
// Registry reads.
// ---------------------------------------------------------------------------

function rowToRecord(row: {
  id: string;
  user_id: string;
  message_id?: string | null;
  conversation_id?: string | null;
  filename: string;
  mime_type: string;
  size: number;
  storage_path: string;
  file_type: string;
  created_at: string;
}): UploadedFileRecord {
  return {
    fileId: row.id,
    userId: row.user_id,
    messageId: row.message_id ?? null,
    conversationId: row.conversation_id ?? null,
    filename: row.filename,
    mimeType: row.mime_type,
    size: row.size,
    storagePath: row.storage_path,
    fileType: row.file_type,
    uploadedAt: row.created_at,
  };
}

/** List ALL uploaded files in the registry (newest first). */
export async function listUploads(userId: string): Promise<UploadedFileRecord[]> {
  try {
    const rows = await db.chat_files.where("user_id").equals(userId).toArray();
    return rows
      .map(rowToRecord)
      .sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1));
  } catch {
    return [];
  }
}

/** Resolve one record by its stable fileId. */
export async function getUpload(fileId: string, userId: string): Promise<UploadedFileRecord | null> {
  const row = await fileService.get(fileId, userId);
  return row ? rowToRecord(row) : null;
}

/** Resolve a record by its (case-insensitive) filename — newest match wins. */
export async function getUploadByName(
  name: string,
  userId: string,
): Promise<UploadedFileRecord | null> {
  const all = await listUploads(userId);
  const needle = name.trim().toLowerCase();
  return all.find((f) => f.filename.toLowerCase() === needle) ?? null;
}

// ---------------------------------------------------------------------------
// Registry reads for the AI (bytes access).
// ---------------------------------------------------------------------------

/** Read the persisted bytes of an upload. Null when missing/unavailable.
 *  SESSION FALLBACK (Critical PRD 2026-12-30 §9 — mobile image
 *  understanding): an upload made while OPFS was unavailable (mobile
 *  webviews / private mode) resolves from the in-memory session store —
 *  the model's file tools, the sandbox mirror and the /api/vision path
 *  keep receiving the REAL image bytes for the session. */
export async function readUploadBytes(record: UploadedFileRecord): Promise<Blob | null> {
  if (!isOPFSAvailable()) return getSessionBlob(record.fileId);
  try {
    return await opfsReadFile(record.storagePath);
  } catch {
    return getSessionBlob(record.fileId);
  }
}

/** Read an upload as UTF-8 text (with a size guard). Null when unavailable. */
export async function readUploadText(
  record: UploadedFileRecord,
  maxBytes = 256 * 1024,
): Promise<{ text: string; truncated: boolean; totalSize: number } | null> {
  const blob = await readUploadBytes(record);
  if (!blob) return null;
  const slice = blob.size > maxBytes ? blob.slice(0, maxBytes) : blob;
  const text = await slice.text();
  return { text, truncated: blob.size > maxBytes, totalSize: blob.size };
}

/** Is this MIME type readable as text (code/config/data)? */
export function isTextLikeMime(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/x-yaml" ||
    mime === "application/yaml" ||
    mime === "application/sql" ||
    mime === "application/csv" ||
    mime === "image/svg+xml" ||
    mime === "application/x-sh" ||
    mime === "application/shell-script"
  );
}

// ---------------------------------------------------------------------------
// Registry writes.
// ---------------------------------------------------------------------------

/**
 * Delete an upload everywhere it lives (registry row + OPFS bytes + the
 * sandbox mirror when a key exists — best-effort). Returns true when the
 * record was found and removed.
 */
export async function deleteUpload(fileId: string, userId: string): Promise<boolean> {
  const record = await getUpload(fileId, userId);
  if (!record) return false;
  // 1. Registry row.
  await fileService.delete(fileId, userId);
  // 2. OPFS bytes (the canonical copy + the workspace/uploads copy).
  try {
    await opfsDeleteFile(record.storagePath);
  } catch {
    /* best-effort */
  }
  if (typeof window !== "undefined") {
    try {
      const { deleteFile: wsDelete } = await import("@/lib/storage/opfs");
      await wsDelete(`users/${userId}/workspace/uploads/${record.filename}`);
    } catch {
      /* best-effort */
    }
    // 3. Sandbox mirror (only when a sandbox key is configured) — the same
    //    chat-aware target the mirror write used, so the copy is removed
    //    from the sandbox it actually lives in (best-effort).
    try {
      const { settingsService } = await import("@/lib/services");
      const apiKey = await settingsService.getDecryptedSandboxKey(userId);
      if (apiKey) {
        const client = await mirrorSandboxClient(apiKey);
        await client.deleteFile(`uploads/${record.filename}`).catch(() => {});
      }
    } catch {
      /* best-effort */
    }
  }
  notifyUploadsChanged();
  return true;
}

// ---------------------------------------------------------------------------
// Sandbox mirror target.
// ---------------------------------------------------------------------------

/**
 * Which sandbox an upload mirrors into (and deletes from): always the
 * user-level shared E2B workspace sandbox — the agent loop runs in the
 * browser and its native file tools read from the E2B sandbox.
 */
async function mirrorSandboxClient(apiKey: string): Promise<E2BClient> {
  return getE2BClient(apiKey, null, "shared");
}

// ---------------------------------------------------------------------------
// Sandbox mirror (binary-safe).
// ---------------------------------------------------------------------------

/**
 * Mirror an upload into the E2B sandbox at `uploads/<filename>` so the AI's
 * native file tools can see it — always the shared workspace sandbox.
 * Binary-safe: the
 * bytes go over as base64 and are decoded server-side. Collision-safe: the
 * local registry fileId is the identity — the mirror is just a convenience
 * copy for the sandbox-native tools.
 *
 * No-op (returns false) when no sandbox key is configured — the canonical
 * registry remains the AI's access path via read_uploaded_file.
 */
/** Session-level mirror-once: re-staging the same file on every send is
 *  wasteful (large files). NOT persisted — after a sandbox replacement the
 *  next send re-stages (the HF snapshot may not have included the file if
 *  the sandbox died before its first checkpoint).
 *
 *  ROTATION-AWARE (2026-12-21 bug-hunt): keying by fileId alone meant a
 *  mid-session sandbox rotation (or dead-sandbox recovery) left the NEW
 *  sandbox WITHOUT the upload while the skip-set still claimed it mirrored
 *  — the runner then read_file'd a missing path ("AI not getting uploaded
 *  files" mid-session). The set is cleared whenever the shared client's
 *  sandbox id changes. */
const mirroredThisSession = new Set<string>();
let lastMirrorSandboxId: string | null = null;

export function resetMirrorSession(): void {
  mirroredThisSession.clear();
  lastMirrorSandboxId = null;
}

/** AI Runner Stability PRD §8.3 — the staged path is COLLISION-SAFE:
 *  uploads/<fileId>/<original-name>. Two uploads with the same filename but
 *  different file ids never overwrite each other, and the <user_uploaded_file
 *  file_id=…> tag in the message maps 1:1 to the sandbox path. */
export function sandboxUploadPath(record: Pick<UploadedFileRecord, "fileId" | "filename">): string {
  const safe = record.filename.replace(/[\u0000-\u001f/\\]+/g, "_").replace(/^\.+/, "_");
  return `uploads/${record.fileId}/${safe || "file"}`;
}

export async function mirrorUploadToSandbox(
  record: UploadedFileRecord,
  apiKey: string,
): Promise<boolean> {
  if (!apiKey) return false;
  if (mirroredThisSession.has(record.fileId)) {
    // Fast path — but ONLY while the shared sandbox is still the one the
    // set was built for (see the rotation note above).
    const client = await mirrorSandboxClient(apiKey);
    const sid = client.currentSandboxId;
    if (!sid || sid === lastMirrorSandboxId) return true;
    mirroredThisSession.clear();
    lastMirrorSandboxId = sid;
  }
  try {
    const blob = await readUploadBytes(record);
    if (!blob) return false;
    const client = await mirrorSandboxClient(apiKey);
    const sid = client.currentSandboxId;
    if (sid && sid !== lastMirrorSandboxId) {
      mirroredThisSession.clear();
      lastMirrorSandboxId = sid;
    }
    // base64 encode without stack-overflow on big files (chunked).
    const buf = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < buf.length; i += CHUNK) {
      binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
    }
    const b64 = btoa(binary);
    const target = sandboxUploadPath(record);
    const res = await client.batchWriteBytes([{ path: target, base64: b64 }]);
    if (res.errors.length > 0) return false;
    // BYTE-COUNT VERIFICATION (PRD §8.5): only report success when the
    // written byte length matches the registry metadata — never tell the
    // AI a file is available when the staging was silently wrong.
    const written = res.results.find((r) => r.path === target)?.bytes;
    if (typeof written === "number" && written !== record.size) {
      console.error(
        `[uploads] staged size mismatch for ${record.filename}: ${written} vs ${record.size}`,
      );
      return false;
    }
    mirroredThisSession.add(record.fileId);
    return true;
  } catch (err) {
    console.warn("[uploads] sandbox mirror failed for", record.filename, err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Change notification (UI sync).
// ---------------------------------------------------------------------------

/**
 * Window event fired whenever the uploads registry changes (file added or
 * deleted). The Files sidebar listens and refreshes its Uploads section, so
 * the folder reflects the persistent registry at all times.
 */
export const UPLOADS_CHANGED_EVENT = "onyx:uploads-changed";

export function notifyUploadsChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(UPLOADS_CHANGED_EVENT));
}

/** Current user id (registry scope) — empty string when signed out. */
export function currentUserId(): string {
  return useAuthStore.getState().user?.id ?? "";
}
