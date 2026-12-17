"use client";

// Knowledge Base tool — ONE unified tool for the workspace's persistent
// AI memory, backed by the OFFICIAL OnyxBase Recall API (spaces, documents,
// hybrid chunk retrieval with citation metadata — llms.txt §17).
//
// The model never sees separate low-level storage tools: every operation
// (space discovery / search / get / save / update / delete / list / file
// hosting / links) rides this single `knowledge_base` tool with an `action`
// parameter — the same one-tool-per-domain convention as manage_memory etc.
//
// RETRIEVAL WORKFLOW (PRD §2): the model identifies when knowledge
// retrieval is relevant, discovers the space ("list_spaces" — or the
// default effective space when omitted), searches ("search" — hybrid
// retrieval, duplicate chunks removed, scores respected), and cites what
// it used (every hit carries filename, heading, page, document id, chunk
// id and score). Retrieved chunks are injected into the model's context
// BY THIS TOOL RESULT — the answer then uses them.
//
// SECURITY MODEL: the OnyxBase API key is resolved from the encrypted
// vault HERE, at execution time. It is never part of any tool schema,
// argument, prompt, or result.

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import {
  resolveKBClients,
  kbSpaces,
  kbCreateSpace,
  kbSave,
  kbGet,
  kbUpdate,
  kbDelete,
  kbList,
  kbSearch,
  kbHostFile,
  KB_DEFAULT_SPACE_NAME,
  MAX_KB_TITLE_CHARS,
  type KBSearchResult,
  type KBItemSummary,
} from "@/lib/onyxbase/kb-store";

const NOT_CONFIGURED =
  "The Knowledge Base isn't configured yet. Ask the user to add their OnyxBase API key in Settings → API Keys — then workspace knowledge can persist across chats.";

const NO_SPACE =
  'No Recall knowledge space exists yet — CREATE one NOW with the "create_space" action (title + optional space_description), then retry. Never tell the user to create spaces manually on OnyxBase: the knowledge_base tool creates them itself.';

const USAGE_RULES = `Save DELIBERATELY — only information that is important, persistent and likely to be useful later: project decisions, user preferences, architecture knowledge, coding conventions, safe API/config knowledge, research findings, task conclusions, important generated artifacts, or anything the user explicitly asks you to remember. Do NOT save temporary reasoning, ordinary conversation, ephemeral tool output, duplicates, or sensitive secrets. Search the Knowledge Base when prior workspace knowledge could materially improve your response — and CITE what you used (filename and heading) in the answer.`;

const KNOWLEDGE_BASE_DESCRIPTION = `The workspace Knowledge Base — persistent AI memory that survives across chats, sessions and restarts (OnyxBase Recall: spaces, documents, hybrid chunk search). ${USAGE_RULES}

SUB-TOOLS — pass \`action\` plus only the fields that sub-tool needs:

Spaces:
- "list_spaces": discover the knowledge spaces (id + name + document count + which is default). Use FIRST when a question might need a specific space.
- "create_space": create a knowledge space. Requires \`title\` (the space name); optional \`space_description\`. Returns its \`space_id\` — use it on save/search/list to scope to that space. SELF-SERVE RULE: if any action reports "no knowledge space available", call create_space IMMEDIATELY and retry the failed action — the model creates spaces itself; NEVER tell the user to create them manually on OnyxBase.

Knowledge (documents):
- "search": hybrid retrieval over a space. Requires \`query\`; optional \`space_id\` (from list_spaces), \`limit\` (default 10). Returns matching document chunks with citations — filename, heading, page, score, document id, chunk id. Read them and cite the filename in your answer.
- "get": read one full knowledge document by \`id\`.
- "save": persist NEW knowledge as a document. Requires \`title\` + \`content\` (plain text or Markdown; the title becomes the filename); optional \`space_id\` (from list_spaces — defaults to the default space). Very large content is automatically split into sequential part-documents ("title (part 2/3)") so the save always lands.
- "update": modify an existing item. Requires \`id\`; optional \`title\`, \`content\`. (Implemented as ingest-new-then-delete-old — a failed edit never destroys the original.)
- "delete": remove a document permanently. Requires \`id\`.
- "list": list saved knowledge documents (newest first). Optional \`space_id\` to list a specific space.

Hosted files (permanent artifact storage):
- "save_file": HOST a file in the persistent OnyxBase file store and get a public download link. Requires \`name\` + one of: \`sandbox_path\` (PREFERRED — a workspace-sandbox file, streamed at ANY size via chunked upload; videos, archives, datasets all work), \`content\` (file text), \`content_base64\` (small binaries); optional \`mime_type\`, \`label\`. Returns the fileId + a fresh link. Use for important generated artifacts that must outlive the sandbox.
- "get_file": fetch a hosted file's metadata + a fresh download link. Requires \`file_id\`.
- "list_files": list hosted files.
- "delete_file": permanently delete a hosted file. Requires \`file_id\`.`;

interface KBOpResult {
  ok?: boolean;
  error?: string;
  message?: string;
  [k: string]: unknown;
}

/** Human citation line for a search hit (the model's citation surface). */
function citationLine(r: KBSearchResult): string {
  const where = [r.heading, r.page != null ? `p.${r.page}` : null].filter(Boolean).join(", ");
  const meta = [
    `score ${Number.isFinite(r.score) ? r.score.toFixed(2) : "n/a"}`,
    `doc ${r.documentId || r.id}`,
    r.chunkId ? `chunk ${r.chunkId}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return `“${r.title}”${where ? ` (${where})` : ""} — ${meta}\n${r.excerpt}`;
}

function summaryLine(s: KBItemSummary): string {
  const bits = [
    s.size != null ? `${s.size.toLocaleString()} chars` : null,
    s.chunks != null ? `${s.chunks} chunks` : null,
    s.updatedAt ? `updated ${s.updatedAt}` : null,
  ].filter(Boolean);
  return `${s.id} · “${s.title}”${bits.length ? ` · ${bits.join(" · ")}` : ""}`;
}

registerTool(
  "knowledge_base",
  KNOWLEDGE_BASE_DESCRIPTION,
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "list_spaces",
          "create_space",
          "search",
          "get",
          "save",
          "update",
          "delete",
          "list",
          "save_file",
          "get_file",
          "list_files",
          "delete_file",
        ],
        description: "Which Knowledge Base operation to perform.",
      },
      query: { type: "string", description: "Search keywords or the question (action 'search')." },
      space_id: {
        type: "string",
        description: "Knowledge space (from 'list_spaces'): scopes 'search', 'save' and 'list'; omit for the default space.",
      },
      space_description: {
        type: "string",
        description: "Description for a new space (action 'create_space').",
      },
      id: { type: "string", description: "Knowledge document id (actions 'get', 'update', 'delete')." },
      title: {
        type: "string",
        description: `Item title (becomes the document filename), max ${MAX_KB_TITLE_CHARS} chars (actions 'save', 'update').`,
      },
      content: {
        type: "string",
        description: "Knowledge text to persist ('save', 'update'), or the file TEXT for 'save_file'.",
      },
      content_base64: {
        type: "string",
        description: "Base64 file bytes for 'save_file' (binary files).",
      },
      sandbox_path: {
        type: "string",
        description:
          "Workspace-sandbox file path for 'save_file' — streams ANY file size (videos, archives, datasets) from the sandbox into the OnyxBase file store via chunked upload. Preferred over content_base64 for anything large.",
      },
      limit: { type: "number", description: "Max chunks returned ('search', default 10)." },
      name: { type: "string", description: "File name for 'save_file'." },
      mime_type: { type: "string", description: "Optional MIME type for 'save_file'." },
      label: { type: "string", description: "Optional human label for 'save_file'." },
      file_id: { type: "string", description: "Hosted file id (actions 'get_file', 'delete_file')." },
    },
    required: ["action"],
    additionalProperties: false,
  },
  async (args, ctx): Promise<KBOpResult> => {
    const action = String(args.action ?? "");

    // ---- resolve the clients (execution-time key decryption) ----
    const clients = await resolveKBClients(ctx.userId);
    if (!clients) {
      return { error: "NOT_CONFIGURED", message: NOT_CONFIGURED };
    }

    try {
      // ---- action: list_spaces (space discovery — PRD §2 step 3) ----
      if (action === "list_spaces") {
        const spaces = await kbSpaces(clients);
        if (spaces.length === 0) return { action, count: 0, spaces: [], note: NO_SPACE };
        // Compute the effective space from the list we ALREADY have — a
        // second resolution here would be another listSpaces round-trip
        // (resolveKBClients builds a fresh client per tool call).
        const effective =
          spaces.find((s) => s.name === KB_DEFAULT_SPACE_NAME) ?? spaces[0] ?? null;
        return {
          action,
          count: spaces.length,
          default_space_id: effective?.id,
          spaces: spaces.map(
            (s) =>
              `${s.id} · “${s.name}”${s.documentCount != null ? ` · ${s.documentCount} documents` : ""}${
                effective?.id === s.id ? " · (default)" : ""
              }`,
          ),
        };
      }

      // ---- action: create_space (organize knowledge by project/topic) ----
      if (action === "create_space") {
        if (!args.title) return { error: "title (the space name) is required for action 'create_space'" };
        const space = await kbCreateSpace(clients, {
          name: String(args.title),
          ...(args.space_description ? { description: String(args.space_description) } : {}),
        });
        return {
          action: "create_space",
          space_id: space.id,
          message: `Created knowledge space “${space.name}”. Pass space_id "${space.id}" on save/search/list to work inside it.`,
        };
      }

      // ---- action: search (hybrid retrieval with citations) ----
      if (action === "search") {
        if (!args.query) return { error: "query is required for action 'search'" };
        const spaceId =
          typeof args.space_id === "string" && args.space_id.trim()
            ? args.space_id.trim()
            : undefined;
        const results = await kbSearch(clients, {
          query: String(args.query),
          limit: (args.limit as number | undefined) ?? undefined,
          spaceId,
        });
        if (results.length === 0) {
          return {
            action: "search",
            query: args.query,
            count: 0,
            results: [],
            note: "No matching knowledge found — continue without workspace context.",
          };
        }
        return {
          action: "search",
          query: args.query,
          space_id: spaceId,
          count: results.length,
          results: results.map(citationLine),
          note: "Cite the filename (and heading) when you use retrieved knowledge in the answer.",
        };
      }

      // ---- action: get ----
      if (action === "get") {
        if (!args.id) return { error: "id is required for action 'get'" };
        const item = await kbGet(clients, String(args.id));
        if (!item) return { error: `Knowledge item ${args.id} was not found` };
        return {
          action: "get",
          item: {
            id: item.id,
            title: item.title,
            content: item.content,
            chunks: item.chunks,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          },
        };
      }

      // ---- action: save (ingest into Recall) ----
      if (action === "save") {
        if (!args.title || !args.content) {
          return { error: "title and content are required for action 'save'" };
        }
        const saveSpaceId =
          typeof args.space_id === "string" && args.space_id.trim()
            ? args.space_id.trim()
            : undefined;
        const item = await kbSave(clients, {
          title: String(args.title),
          content: String(args.content),
          ...(saveSpaceId ? { spaceId: saveSpaceId } : {}),
        });
        return {
          action: "save",
          id: item.id,
          message: `Saved “${item.title}” to the workspace Knowledge Base — it persists across chats.`,
        };
      }

      // ---- action: update (ingest new + delete old) ----
      if (action === "update") {
        if (!args.id) return { error: "id is required for action 'update'" };
        const item = await kbUpdate(clients, String(args.id), {
          title: args.title !== undefined ? String(args.title) : undefined,
          content: args.content !== undefined ? String(args.content) : undefined,
        });
        return {
          action: "update",
          id: item.id,
          message: `Updated “${item.title}” in the Knowledge Base.`,
        };
      }

      // ---- action: delete ----
      if (action === "delete") {
        if (!args.id) return { error: "id is required for action 'delete'" };
        await kbDelete(clients, String(args.id));
        return { action: "delete", id: String(args.id), message: "Deleted from the Knowledge Base." };
      }

      // ---- action: list ----
      if (action === "list") {
        const listSpaceId =
          typeof args.space_id === "string" && args.space_id.trim()
            ? args.space_id.trim()
            : undefined;
        const items = await kbList(clients, {
          ...(listSpaceId ? { spaceId: listSpaceId } : {}),
        });
        return {
          action: "list",
          count: items.length,
          items: items.map(summaryLine),
          note:
            items.length === 0
              ? "The Knowledge Base is empty for this workspace."
              : undefined,
        };
      }

      // ---- action: save_file (host + link) ----
      if (action === "save_file") {
        if (!args.name) return { error: "name is required for action 'save_file'" };
        let bytes: Uint8Array;
        if (args.sandbox_path) {
          // ANY-SIZE path (the 413 fix): stream the file from the workspace
          // sandbox as raw BYTES (downloadBlob — no base64, no JSON, no
          // tool-arg size ceiling), then chunk-upload it to OnyxBase.
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "No sandbox is connected for this chat — use content/content_base64 instead." };
          try {
            const path = String(args.sandbox_path).replace(/^\/+/, "").replace(/\.\./g, "");
            const blob = await sbx.client.downloadBlob(path, false);
            const buf = await blob.arrayBuffer();
            if (buf.byteLength === 0) {
              return { error: `File not found (or empty) in the sandbox: ${path}` };
            }
            bytes = new Uint8Array(buf);
          } catch (err) {
            return {
              error: `Reading ${String(args.sandbox_path)} from the sandbox failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        } else if (args.content_base64) {
          try {
            const bin = atob(String(args.content_base64));
            bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          } catch {
            return { error: "content_base64 is not valid base64" };
          }
        } else if (args.content) {
          bytes = new TextEncoder().encode(String(args.content));
        } else {
          return { error: "sandbox_path (any size), content (text), or content_base64 (binary) is required for action 'save_file'" };
        }
        const { file, link } = await kbHostFile(clients.files, {
          bytes,
          name: String(args.name),
          mimeType: args.mime_type ? String(args.mime_type) : undefined,
          label: args.label ? String(args.label) : undefined,
        });
        return {
          action: "save_file",
          file_id: file.id,
          file_id_public: file.fileId,
          name: file.name ?? String(args.name),
          size: file.size,
          url: link.proxyUrl || link.url,
          url_expires_in_sec: link.expiresInSec,
          message: `Hosted “${file.name ?? args.name}” in the OnyxBase file store. The link is fresh for ~55 minutes — call get_file with file_id to mint a new one anytime.`,
        };
      }

      // ---- action: get_file ----
      if (action === "get_file") {
        if (!args.file_id) return { error: "file_id is required for action 'get_file'" };
        const fileId = String(args.file_id);
        const meta = await clients.files.getMeta(fileId);
        if (!meta) return { error: `File ${fileId} was not found` };
        const link = await clients.files.mintLink(meta.id);
        return {
          action: "get_file",
          file: {
            id: meta.id,
            fileId: meta.fileId,
            name: meta.name,
            label: meta.label,
            size: meta.size,
            type: meta.type,
            uploadedAt: meta.uploadedAt ?? meta.createdAt,
          },
          url: link.proxyUrl || link.url,
          url_expires_in_sec: link.expiresInSec,
        };
      }

      // ---- action: list_files ----
      if (action === "list_files") {
        const listing = await clients.files.list();
        return {
          action: "list_files",
          count: listing.files.length,
          files: listing.files.map(
            (f) =>
              `${f.id} · "${f.name ?? f.label ?? f.fileId ?? f.id}"${f.size ? ` (${f.size} bytes)` : ""}${f.fileId ? ` /f/${f.fileId}` : ""}`,
          ),
          note: listing.files.length === 0 ? "No files are hosted yet." : undefined,
        };
      }

      // ---- action: delete_file ----
      if (action === "delete_file") {
        if (!args.file_id) return { error: "file_id is required for action 'delete_file'" };
        await clients.files.deleteFile(String(args.file_id));
        return { action: "delete_file", file_id: String(args.file_id), message: "Hosted file deleted." };
      }

      return { error: `Unknown action: ${action}` };
    } catch (e) {
      // RecallError / OnyxBaseError → structured error; anything else → honest message.
      // NEVER corrupt the chat: the failure is a tool result the model can
      // report and continue from (PRD §6).
      const message = e instanceof Error ? e.message : String(e);
      return { error: "KB_OPERATION_FAILED", message };
    }
  },
  false,
  "knowledge",
);
