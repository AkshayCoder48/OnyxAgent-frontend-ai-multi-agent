"use client";

/**
 * Uploaded-file tools — the AI's structured access path to the canonical
 * uploads registry (File Persistence PRD §10–§13).
 *
 * Uploading a file NEVER injects its content into the model context. The
 * message carries a hidden `<user_uploaded_file file_id="…" name="…" />` tag
 * and these tools let the model DISCOVER and READ the referenced file on
 * demand through the persistent registry (Dexie record + OPFS bytes):
 *
 *   list_uploaded_files  → the full registry (id, name, mime, size, date)
 *   read_uploaded_file   → contents by name OR file_id (text-like files are
 *                          returned as text; binaries return metadata +
 *                          base64 preview with an explicit size guard)
 *
 * This works in EVERY mode — with or without an E2B sandbox key — so the AI
 * can always see the user's uploads (the sandbox mirror at `uploads/` is a
 * best-effort convenience for the sandbox-native file tools, not the source
 * of truth).
 */

import { registerTool } from "./registry";
import {
  getUpload,
  getUploadByName,
  listUploads,
  readUploadBytes,
  readUploadText,
  isTextLikeMime,
  type UploadedFileRecord,
} from "@/lib/uploads/registry";
import type { ToolContext } from "./registry";

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function recordSummary(f: UploadedFileRecord) {
  return {
    file_id: f.fileId,
    name: f.filename,
    mime_type: f.mimeType,
    size: f.size,
    size_human: humanSize(f.size),
    uploaded_at: f.uploadedAt,
    conversation_id: f.conversationId,
  };
}

// ---------------------------------------------------------------------------
// Tool: list_uploaded_files.
// ---------------------------------------------------------------------------

registerTool(
  "list_uploaded_files",
  "List every file the user has uploaded (the persistent uploads registry). Each entry has a stable file_id, name, mime type and size. Use read_uploaded_file to read one by file_id or name. This works even without a sandbox.",
  {
    type: "object",
    properties: {
      filter: {
        type: "string",
        description: "Optional case-insensitive substring to filter file names by.",
      },
    },
    additionalProperties: false,
  },
  async (args, ctx: ToolContext) => {
    const userId = ctx.userId;
    if (!userId) return { error: "No authenticated user." };
    try {
      let files = await listUploads(userId);
      const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
      if (filter) {
        files = files.filter((f) => f.filename.toLowerCase().includes(filter));
      }
      return {
        count: files.length,
        files: files.map(recordSummary),
        hint:
          files.length > 0
            ? "Read one with read_uploaded_file (name or file_id)."
            : undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to list uploaded files: ${msg}` };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: read_uploaded_file.
// ---------------------------------------------------------------------------

registerTool(
  "read_uploaded_file",
  "Read a file the user uploaded, by name or file_id, from the persistent uploads registry. Text-like files (txt, md, json, xml, csv, source code, config…) return their UTF-8 contents (truncated at 256 KB with a `truncated` flag). Binary files (images, zips, pdf, docx, xlsx…) return METADATA and the exact sandbox path plus format-specific instructions — binary content is NEVER returned as base64 text (it would waste the whole context window). Use the suggested tool on the sandbox path instead. The file keeps its stable file_id across refreshes.",
  {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "File name as shown in the upload tag (e.g. example.xml).",
      },
      file_id: {
        type: "string",
        description: "Stable file id from the upload tag (preferred — exact match).",
      },
    },
    additionalProperties: false,
  },
  async (args, ctx: ToolContext) => {
    const userId = ctx.userId;
    if (!userId) return { error: "No authenticated user." };
    const fileId = typeof args.file_id === "string" ? args.file_id.trim() : "";
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!fileId && !name) {
      return { error: "Provide `name` or `file_id`." };
    }
    try {
      let record: UploadedFileRecord | null = null;
      if (fileId) record = await getUpload(fileId, userId);
      if (!record && name) record = await getUploadByName(name, userId);
      if (!record) {
        return {
          error: `Uploaded file not found: ${fileId || name}. Call list_uploaded_files to see the registry.`,
        };
      }

      // Text-like files → full contents (with the size guard).
      if (isTextLikeMime(record.mimeType)) {
        const res = await readUploadText(record, 256 * 1024);
        if (!res) {
          return {
            error: `The uploaded file "${record.filename}" is registered but its stored bytes could not be read (it may have been deleted from this device).`,
            file: recordSummary(record),
          };
        }
        return {
          file: recordSummary(record),
          content: res.text,
          truncated: res.truncated,
          total_size: res.totalSize,
        };
      }

      // Binary files → METADATA + the filesystem path + format-specific
      // instructions. NEVER the bytes/base64: dumping a 64 KB base64
      // preview into model context burned tens of thousands of tokens and
      // the model then tried to WRITE it back out (the "AI writes full
      // base64" failure). The file is a real filesystem object in the
      // sandbox — access it with the real tools instead.
      const blob = await readUploadBytes(record);
      if (!blob) {
        return {
          error: `The uploaded file "${record.filename}" is registered but its stored bytes could not be read (it may have been deleted from this device).`,
          file: recordSummary(record),
        };
      }
      const mime = record.mimeType.toLowerCase();
      const sandboxPath = `uploads/${record.filename}`;
      const instructions: string[] = [];
      if (mime.startsWith("image/")) {
        instructions.push(
          `Image — use inspect_image or preview_image on "${sandboxPath}" (or the image id) to analyze it visually.`,
        );
      } else if (
        mime.includes("zip") ||
        mime.includes("tar") ||
        mime.includes("compressed") ||
        /\.(zip|tar|gz|tgz|rar|7z)$/i.test(record.filename)
      ) {
        instructions.push(
          `Archive — use run_terminal in the sandbox, e.g. unzip -l "${sandboxPath}" to list, or unzip -o "${sandboxPath}" -d <dir> to extract, then read the extracted files.`,
        );
      } else if (mime.includes("pdf")) {
        instructions.push(
          `PDF — extract text in the sandbox, e.g. run_terminal: pdftotext "${sandboxPath}" - | head -200 (or python with pypdf) — then read only the pages/sections you need.`,
        );
      } else if (
        mime.includes("word") ||
        mime.includes("document") ||
        /\.(docx?|odt)$/i.test(record.filename)
      ) {
        instructions.push(
          `Word document — extract text in the sandbox, e.g. run_terminal: python -c \"from docx import Document; print('\\n'.join(p.text for p in Document('${sandboxPath}').paragraphs[:200]))\" (pip install python-docx first if needed).`,
        );
      } else if (
        mime.includes("sheet") ||
        mime.includes("excel") ||
        /\.(xlsx?|ods|csv)$/i.test(record.filename)
      ) {
        instructions.push(
          `Spreadsheet — inspect it in the sandbox, e.g. run_terminal: python -c \"import openpyxl; wb=openpyxl.load_workbook('${sandboxPath}'); print(wb.sheetnames); ws=wb.active; [print(r) for r in list(ws.iter_rows(values_only=True))[:50]]\" (pip install openpyxl first if needed) — read only the sheet/range you need.`,
        );
      } else {
        instructions.push(
          `Binary — operate on it through the sandbox filesystem path "${sandboxPath}" (read_file_section, run_terminal, …).`,
        );
      }
      return {
        file: recordSummary(record),
        binary: true,
        sandbox_path: sandboxPath,
        note:
          "Binary content is intentionally NOT returned in this result — reading it as base64 would flood the context. Use the sandbox path above with the real file tools; the full file is mirrored there when a sandbox key is configured (verify with list_folder, fall back to list_uploaded_files + ask the user if it is missing).",
        how_to_read: instructions,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to read uploaded file: ${msg}` };
    }
  },
  false,
  "files",
);
