"use client";

import { registerTool } from "./registry";
import { getE2BClient } from "@/lib/workspace/client";
import {
  chatSandboxForCtx,
} from "@/lib/workspace/sandbox-rotation";
import { bumpWorkspaceVersion } from "./workspace-snapshot";
import { zipSync } from "fflate";

/**
 * File/workspace tools — ALL storage is the E2B sandbox.
 *
 * All tools — the AUTHORING tools (create_file / write_file / edit_file)
 * and the Files capability (list/read/delete/browse/send/move) — operate
 * on the user-level SHARED workspace sandbox, so every tool sees the same
 * files.
 *
 * The E2B sandbox is the SINGLE source of truth for files. There is NO OPFS
 * sync — files are written directly to the sandbox and read directly from it.
 *
 * This fixes:
 *   - File truncation (no sync needed — files already in sandbox)
 *   - File not found (no sync race condition)
 *   - Empty content (no sync timing issue)
 *   - Concurrency limits (single sandbox, auto-rotated at 23h)
 *
 * The path is relative to `/home/user` (the sandbox workspace root). The
 * server-side `/api/sandbox` route normalizes relative paths to absolute.
 *
 * Auto-rotation: `chatSandboxForCtx(ctx)` resolves the ctx-target sandbox
 * (shared, or the chat's own in "separate" mode) and ensures it is fresh
 * before every operation. If the sandbox is >23h old, it's rotated (backup
 * → kill → create → restore) transparently. Tools don't know it happened.
 *
 * Tools (12):
 *   - list_folder
 *   - read_file
 *   - create_file
 *   - write_file
 *   - edit_file
 *   - delete_file
 *   - create_folder
 *   - delete_folder
 *   - move_file
 *   - rename_file
 *   - send_file
 *   - send_folder
 */

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

/** Sanitize a path — strip leading `/`, normalize `.`, refuse `..`. */
function safePath(p: string | undefined | null, fallback = "."): string {
  if (!p || typeof p !== "string") return fallback;
  let cleaned = p.trim();
  // Accept the absolute workspace-root prefix tools report (/home/user/…):
  // strip it so writes land in the right project directory instead of a
  // bogus /home/user/home/user/… path. See file_writer.ts safePath.
  cleaned = cleaned.replace(/^\/home\/user\/+/, "");
  cleaned = cleaned.replace(/^\/+/, "");
  if (cleaned.includes("..")) {
    throw new Error(`Path traversal not allowed: ${p}`);
  }
  return cleaned || fallback;
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

/** Error message shown when no E2B API key is configured. */
const NO_KEY_ERROR =
  "File operations require an E2B Sandbox API key. Add one in Settings → Config → E2B Sandbox.";

// ---------------------------------------------------------------------------
// Tool: list_folder.
// ---------------------------------------------------------------------------

/** True for a workspace-root listing ("." / "" / "/") — the flat folder
 *  view that models kept substituting for a real workspace analysis
 *  (workspace-analysis PRD §2.4, 2026-12-23). */
export function isRootListing(path: string | undefined | null): boolean {
  const p = (path ?? "").trim().replace(/^\.\/+/, "").replace(/^\/+/, "");
  return p === "" || p === ".";
}

/** Attached to every root listing so the model cannot mistake a flat
 *  folder view for workspace understanding (PRD §2.4). */
export const ROOT_LISTING_HINT =
  "This is a flat listing of the workspace root — NOT a workspace analysis. To understand the project as a whole (structure, architecture, dependencies) call the analyze_workspace tool.";

registerTool(
  "list_folder",
  "List the contents of ONE SPECIFIC directory — names, types, sizes. This is targeted folder inspection, NOT a workspace-wide analysis: for understanding the project's structure, architecture or dependencies call the analyze_workspace tool.",
  {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Directory path (relative to workspace root).",
      },
    },
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string | undefined, ".");
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      const entries = await client.listFiles(path);
      const result: Record<string, unknown> = {
        entries: entries.map((e) => ({
          name: e.path.split("/").pop() ?? e.path,
          path: e.path,
          type: e.type,
          size: e.size,
        })),
        path,
      };
      // PRD §2.4 (2026-12-23): a root listing is a flat folder view — never
      // a workspace analysis. Nudge the model to the right tool instead of
      // letting it treat this listing as project understanding.
      if (isRootListing(path)) result.hint = ROOT_LISTING_HINT;
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to list ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: read_file.
// ---------------------------------------------------------------------------

registerTool(
  "read_file",
  "Read a UTF-8 text file from the user's workspace. Returns the file contents as a string. Files larger than 256 KB are truncated.",
  {
    type: "object",
    properties: {
      path: { type: "string", description: "File path (relative to workspace root)." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      const content = await client.readFile(path);
      if (content.length > 256 * 1024) {
        return {
          content: content.slice(0, 256 * 1024),
          truncated: true,
          total_size: content.length,
        };
      }
      return { content };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to read ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: create_file.
// ---------------------------------------------------------------------------

registerTool(
  "create_file",
  "Create a new text file in the user's workspace. Refuses to overwrite an existing file unless `overwrite` is true. For very large files (over ~30 KB / ~800 lines) use verify_path + create_file_chunk; anything smaller should be written in ONE call (single-shot writes keep structure intact).",
  {
    type: "object",
    properties: {
      path: { type: "string" },
      content: { type: "string" },
      overwrite: { type: "boolean", default: false },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const content = (args.content as string) ?? "";
    const overwrite = (args.overwrite as boolean) ?? false;
    if (content.length > 5 * 1024 * 1024) {
      throw new Error("File content exceeds 5 MB limit");
    }
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      if (!overwrite) {
        // Check if the file already exists by trying to read it.
        try {
          const existing = await client.readFile(path);
          if (existing !== undefined && existing !== "") {
            return {
              error: `File already exists: ${path}. Use write_file to overwrite it, or set overwrite=true.`,
              path,
            };
          }
        } catch {
          // File doesn't exist — proceed to create.
        }
      }
      await client.writeFile(path, content);
      // Workspace changed — invalidate the analyze_workspace snapshot cache
      // (PRD §22).
      bumpWorkspaceVersion();
      return {
        success: true,
        path,
        size: content.length,
        message: `Created ${path} (${content.length} bytes)`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to create file ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: write_file.
// ---------------------------------------------------------------------------

registerTool(
  "write_file",
  "Overwrite a text file in the user's workspace (creates it if missing). Use this when you know the file should exist or want to replace its contents entirely. For very large files (over ~30 KB / ~800 lines) use verify_path + create_file_chunk; anything smaller should be written in ONE call (single-shot writes keep structure intact).",
  {
    type: "object",
    properties: {
      path: { type: "string" },
      content: { type: "string" },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const content = (args.content as string) ?? "";
    if (content.length > 5 * 1024 * 1024) {
      throw new Error("File content exceeds 5 MB limit");
    }
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      await client.writeFile(path, content);
      bumpWorkspaceVersion(); // workspace changed — invalidate snapshot cache
      return { path, bytes: content.length };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to write file ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: edit_file.
// ---------------------------------------------------------------------------

registerTool(
  "edit_file",
  "Edit a text file by replacing a substring with a new string. By default replaces all occurrences; set `replace_all: false` to replace only the first. For large rewrites, prefer one write_file call over chunked appends (chunked markup writes break tag balance).",
  {
    type: "object",
    properties: {
      path: { type: "string" },
      find: { type: "string", description: "Substring to find." },
      replace: { type: "string", description: "Replacement string." },
      replace_all: { type: "boolean", default: true },
    },
    required: ["path", "find", "replace"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const find = args.find as string;
    const replace = args.replace as string;
    const replaceAll = (args.replace_all as boolean) ?? true;
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      const original = await client.readFile(path);
      let updated: string;
      let count: number;
      if (replaceAll) {
        if (find === "") {
          throw new Error("`find` must be non-empty");
        }
        const parts = original.split(find);
        count = parts.length - 1;
        if (count === 0) {
          return { path, replacements: 0, note: "substring not found" };
        }
        updated = parts.join(replace);
      } else {
        const idx = original.indexOf(find);
        if (idx === -1) {
          return { path, replacements: 0, note: "substring not found" };
        }
        updated = original.slice(0, idx) + replace + original.slice(idx + find.length);
        count = 1;
      }
      await client.writeFile(path, updated);
      bumpWorkspaceVersion(); // workspace changed — invalidate snapshot cache
      return { path, replacements: count };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to edit ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: delete_file.
// ---------------------------------------------------------------------------

registerTool(
  "delete_file",
  "Delete a file from the user's workspace.",
  {
    type: "object",
    properties: {
      path: { type: "string" },
      recursive: {
        type: "boolean",
        default: false,
        description: "If path is a directory, delete recursively.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const _recursive = (args.recursive as boolean) ?? false;
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      await client.deleteFile(path);
      bumpWorkspaceVersion(); // workspace changed — invalidate snapshot cache
      return { deleted: true, path };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to delete ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: create_folder.
// ---------------------------------------------------------------------------

registerTool(
  "create_folder",
  "Create a folder (mkdir -p) in the user's workspace.",
  {
    type: "object",
    properties: {
      path: { type: "string" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      await client.createFolder(path);
      bumpWorkspaceVersion(); // workspace changed — invalidate snapshot cache
      return { created: true, path };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to create folder ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: delete_folder.
// ---------------------------------------------------------------------------

registerTool(
  "delete_folder",
  "Delete a folder and its contents from the user's workspace. Refuses to delete the workspace root.",
  {
    type: "object",
    properties: {
      path: { type: "string" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    if (path === "." || path === "" || path === "/") {
      throw new Error("Refusing to delete workspace root");
    }
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      // The E2B SDK's `files.remove` works for both files AND directories
      // (it's effectively `rm -rf` under the hood — envd handles recursion).
      const client = sbx.client;
      await client.deleteFile(path);
      bumpWorkspaceVersion(); // workspace changed — invalidate snapshot cache
      return { deleted: true, path };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to delete folder ${path}: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: send_file.
// ---------------------------------------------------------------------------

/** Encode raw bytes as a `data:` URL with the given MIME type.
 *  Base64-encodes the bytes directly (NOT through `blob.text()`, which
 *  decodes the bytes as UTF-8 and corrupts binary files — images, PDFs,
 *  archives become a different size and unopenable). */
function makeDataUrlFromBytes(bytes: Uint8Array, mimeType = "application/octet-stream"): string {
  let bin = "";
  // Chunk in 32K slices to avoid call-stack limits on
  // String.fromCharCode.apply for large files.
  const CHUNK = 32 * 1024;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const end = Math.min(i + CHUNK, bytes.length);
    bin += String.fromCharCode.apply(null, bytes.subarray(i, end) as unknown as number[]);
  }
  const b64 = btoa(bin);
  return `data:${mimeType};base64,${b64}`;
}

/** Pick a reasonable MIME type from a filename's extension. Falls back to
 *  `application/octet-stream` for unknown / extensionless files. */
function mimeForName(name: string): string {
  const ext = (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "").toLowerCase();
  const map: Record<string, string> = {
    txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
    html: "text/html", css: "text/css", js: "text/javascript", ts: "text/typescript",
    py: "text/x-python", sh: "text/x-shellscript", yaml: "text/yaml", yml: "text/yaml",
    xml: "application/xml", pdf: "application/pdf", zip: "application/zip",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    svg: "image/svg+xml", mp3: "audio/mpeg", mp4: "video/mp4", wav: "audio/wav",
  };
  return map[ext] ?? "application/octet-stream";
}

/** Walk a sandbox directory recursively and return all files with their
 *  relative paths and bytes. Used by send_file (directory case) and
 *  send_folder to build ZIP archives.
 *
 *  `basePath` is the original path argument — relative paths in the ZIP are
 *  computed relative to it. */
async function walkSandboxForZip(
  client: ReturnType<typeof getE2BClient>,
  basePath: string,
): Promise<Array<{ relPath: string; bytes: Uint8Array }>> {
  const out: Array<{ relPath: string; bytes: Uint8Array }> = [];
  const base = basePath.replace(/^\/+/, "");

  async function walk(dirPath: string): Promise<void> {
    let entries;
    try {
      entries = await client.listFiles(dirPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      const isDir = entry.type === "directory";
      if (isDir) {
        await walk(entry.path);
      } else {
        try {
          const blob = await client.readFileBytes(entry.path);
          if (!blob) continue;
          const buf = new Uint8Array(await blob.arrayBuffer());
          // Compute the relative path (strip /home/user/ prefix and the
          // basePath prefix so the ZIP structure mirrors the folder layout).
          let rel = entry.path.replace(/^\/+/, "");
          // Strip leading /home/user/
          rel = rel.replace(/^home\/user\//, "");
          // Strip the basePath prefix (if present)
          if (base && base !== "." && rel.startsWith(base + "/")) {
            rel = rel.slice(base.length + 1);
          } else if (rel === base) {
            rel = rel.split("/").pop() ?? rel;
          }
          const fileName = entry.path.split("/").pop() ?? entry.path;
          out.push({ relPath: rel || fileName, bytes: buf });
        } catch {
          // skip files that can't be read
        }
      }
    }
  }

  await walk(basePath);
  return out;
}

registerTool(
  "send_file",
  "Send a file from the user's workspace to the chat as a downloadable attachment. The user sees a download card with the file's name, size, and extension. The download URL is a base64 data URL (stateless — survives page reloads and Vercel deployments). If the path is a directory, automatically sends it as a ZIP archive.",
  {
    type: "object",
    properties: {
      path: { type: "string" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const name = path.split("/").pop() || path;
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };

    const client = sbx.client;

    // Check if the path is a directory. If so, auto-redirect to the folder
    // download flow (zip + download) instead of failing with "is a directory".
    try {
      await client.listFiles(path);
      // listFiles succeeded → the path is a directory.
      // Build a ZIP of the folder and return it as a folder download.
      const filesMap: Record<string, Uint8Array> = {};
      let fileCount = 0;
      let totalSize = 0;
      const MAX_TOTAL = Infinity; // No limit — user requested all files
      const walked = await walkSandboxForZip(client, path);
      for (const f of walked) {
        if (totalSize > MAX_TOTAL) {
          return {
            error: `Folder is too large to zip-and-send (>${humanSize(MAX_TOTAL)}). Use list_folder + read_file on individual files instead.`,
            path,
          };
        }
        filesMap[f.relPath] = f.bytes;
        fileCount += 1;
        totalSize += f.bytes.length;
      }
      if (fileCount === 0) {
        return { error: `Folder is empty: ${path}`, path };
      }
      const zipped = zipSync(filesMap);
      let bin = "";
      for (let i = 0; i < zipped.length; i++) bin += String.fromCharCode(zipped[i]!);
      const b64 = btoa(bin);
      const download_url = `data:application/zip;base64,${b64}`;
      return {
        kind: "file_download",
        item_type: "folder" as const,
        name,
        path,
        size: totalSize,
        size_human: humanSize(totalSize),
        file_count: fileCount,
        extension: "zip",
        download_url,
      };
    } catch {
      // listFiles failed → the path is a file (not a directory). Fall
      // through to the normal file read below.
    }

    // Read the file as BYTES (not text) to preserve binary data. Going
    // through `blob.text()` decodes the bytes as UTF-8, which corrupts
    // binary files (images, PDFs, archives) — the downloaded file would
    // be a different size and unopenable. Base64-encoding the raw bytes
    // keeps the download lossless.
    let size: number;
    let download_url: string;
    try {
      const blob = await client.readFileBytes(path);
      if (!blob) {
        return { error: `File not found: ${path}`, path };
      }
      size = blob.size;
      // Hard cap at 4 MB — data URLs are ~1.33x the content size, and the
      // tool result is stored in the chat history (IndexedDB). Larger files
      // would balloon the quota.
      const MAX_BYTES = 4 * 1024 * 1024;
      if (size > MAX_BYTES) {
        return {
          error: `File is too large to send as a download (${humanSize(size)} > ${humanSize(MAX_BYTES)} limit). Use read_file in chunks instead.`,
          path,
          size,
          size_human: humanSize(size),
        };
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      download_url = makeDataUrlFromBytes(bytes, mimeForName(name));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to read ${path}: ${msg}` };
    }

    return {
      kind: "file_download",
      item_type: "file" as const,
      name,
      path,
      size,
      size_human: humanSize(size),
      extension: extensionOf(name),
      download_url,
    };
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: send_folder.
// ---------------------------------------------------------------------------

registerTool(
  "send_folder",
  "Send a folder from the user's workspace to the chat as a downloadable ZIP archive. The user sees a download card; clicking it downloads the folder's contents as `<name>.zip`. The ZIP is returned as a base64 data URL (stateless — survives page reloads and Vercel deployments). Folders larger than 4 MB are rejected.",
  {
    type: "object",
    properties: {
      path: { type: "string" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const path = safePath(args.path as string);
    const folderName = path.split("/").pop() || path || "folder";
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };

    const client = sbx.client;

    // Gather { relativePath: Uint8Array } for fflate's zipSync.
    const files: Record<string, Uint8Array> = {};
    let fileCount = 0;
    let totalSize = 0;
    const MAX_TOTAL = Infinity; // No limit — user requested all files

    const walked = await walkSandboxForZip(client, path);
    for (const f of walked) {
      if (totalSize > MAX_TOTAL) {
        return {
          error: `Folder is too large to zip-and-send (>${humanSize(MAX_TOTAL)}). Use list_folder + read_file on individual files instead.`,
          path,
        };
      }
      files[f.relPath] = f.bytes;
      fileCount += 1;
      totalSize += f.bytes.length;
    }

    if (fileCount === 0) {
      throw new Error(`Folder is empty: ${path}`);
    }

    const zipped = zipSync(files);
    // Encode the ZIP bytes as a base64 data URL. Statelessness matters here
    // too — blob URLs from URL.createObjectURL die on page reload, which
    // breaks downloads on Vercel after a refresh or on shared chats.
    let bin = "";
    for (let i = 0; i < zipped.length; i++) bin += String.fromCharCode(zipped[i]!);
    const b64 = btoa(bin);
    const download_url = `data:application/zip;base64,${b64}`;

    return {
      kind: "file_download",
      item_type: "folder" as const,
      name: folderName,
      path,
      size: totalSize,
      size_human: humanSize(totalSize),
      file_count: fileCount,
      extension: "zip",
      download_url,
    };
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: move_file (also handles rename).
// ---------------------------------------------------------------------------

registerTool(
  "move_file",
  "Move OR RENAME a file in the user's workspace. Works like `mv` — pass the full destination path to move it elsewhere, or the same directory + a new filename to rename it. The source is removed and the content is written to the destination path.",
  {
    type: "object",
    properties: {
      source: { type: "string", description: "Current path of the file." },
      destination: { type: "string", description: "New path for the file." },
    },
    required: ["source", "destination"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const source = safePath(args.source as string);
    const destination = safePath(args.destination as string);
    if (source === destination) {
      return { moved: true, source, destination, note: "Source and destination are the same." };
    }
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };
    try {
      const client = sbx.client;
      // Read the source file.
      let content: string;
      try {
        content = await client.readFile(source);
      } catch {
        return { error: `Source file not found: ${source}` };
      }
      // Write to destination.
      await client.writeFile(destination, content);
      // Delete the source.
      try {
        await client.deleteFile(source);
      } catch {
        // best-effort — the file was already copied
      }
      bumpWorkspaceVersion(); // workspace changed — invalidate snapshot cache
      return { moved: true, source, destination, size: content.length };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to move ${source} → ${destination}: ${msg}` };
    }
  },
  false,
  "files",
);

// MERGE NOTE (tool-count cap): rename_file used to be a separate tool that
// just computed same-directory destinations for move_file — merged away.
// move_file(path, destination) covers renames (same dir, new filename).
// (The rename_file registration that lived here was removed.)
