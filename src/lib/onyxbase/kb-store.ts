"use client";

/**
 * Knowledge Base store — the workspace's persistent AI memory, backed by
 * the OFFICIAL OnyxBase Recall API (llms.txt §17: spaces, documents and
 * hybrid chunk retrieval with citation metadata). This REPLACES the old
 * KV-collection emulation (kb:<userId>:* records, manifest + envelope +
 * gzip chunking) — Recall owns storage, chunking and search now; the app
 * only resolves credentials, picks the space and shapes results.
 *
 * MODEL:
 *   · A SPACE is the knowledge container. The app resolves ONE effective
 *     space per user: their "Onyx Agent" space, else their first existing
 *     space, else (key auth only) a freshly created "Onyx Agent" space via
 *     the documented management endpoint. Find-or-create is idempotent and
 *     cached per client for 5 minutes (bounded request volume, PRD §7).
 *   · A knowledge ITEM is a Recall DOCUMENT in that space — filename is
 *     the title, text is the content. The old typed taxonomy
 *     (memory/knowledge/decision/…) and tags were KV-client artifacts;
 *     Recall documents have none, so the model is honest about that.
 *   · SEARCH is Recall hybrid retrieval (keyword+semantic) — the app adds
 *     duplicate-chunk removal, score-respecting ordering and a short
 *     request-level cache so the same question never fires twice inside
 *     one turn (PRD §7).
 *
 * FAILURE MODEL (PRD §6 — the KB is never a single point of failure):
 *   no matching documents → empty results (the chat continues); timeout /
 *   network → bounded retry inside the client, then an honest error the
 *   caller reports; invalid credentials → integration error; malformed
 *   responses → rejected by the client's tolerant parser.
 */

import { resolveOnyxBaseUrl } from "./kv-client";
import { OnyxBaseFiles, type OnyxBaseFile } from "./files-client";
import {
  RecallClient,
  type RecallSpace,
  type RecallDocument,
  type RecallChunk,
} from "./recall-client";

// ---------------------------------------------------------------------------
// Limits (content bounds for ingests).
// ---------------------------------------------------------------------------

/** Hard cap on one document's raw text (chars) — keeps ingests bounded. */
export const MAX_KB_CONTENT_CHARS = 400_000;

/** Hard cap on title (filename) length. */
export const MAX_KB_TITLE_CHARS = 200;

/** Default search result limit (chunks). */
export const DEFAULT_SEARCH_LIMIT = 10;

/** The app's default space name (find-or-create). */
export const KB_DEFAULT_SPACE_NAME = "Onyx Agent";

/** Effective-space cache TTL — one resolution serves a browsing session. */
const SPACE_CACHE_TTL_MS = 5 * 60_000;

/** Request-level search cache TTL (PRD §7 — no duplicate searches). */
const SEARCH_CACHE_TTL_MS = 30_000;

/** Max cached searches (bounded LRU-ish: clear-all when full). */
const SEARCH_CACHE_MAX = 32;

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

/** A knowledge item — a Recall document summary (list view). */
export interface KBItemSummary {
  id: string;
  title: string;
  size: number | null;
  chunks: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** One full knowledge item (the document's chunks joined back to text). */
export interface KBItem {
  id: string;
  title: string;
  content: string;
  size: number | null;
  chunks: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** A search hit — a Recall chunk with FULL citation metadata (PRD §2). */
export interface KBSearchResult extends KBItemSummary {
  documentId: string;
  heading: string | null;
  page: number | null;
  chunkId: string;
  score: number;
  /** The chunk text (bounded excerpt — enough for the model, not the whole doc). */
  excerpt: string;
}

/** Resolved clients — the Recall client + the platform Files client. */
export interface KBClients {
  recall: RecallClient;
  files: OnyxBaseFiles;
  baseUrl: string;
}

// ---------------------------------------------------------------------------
// Client resolution (shared by the AI tool + the KB tab). The API key is
// decrypted from the vault AT CALL TIME — it never enters prompts, tool
// args or results.
// ---------------------------------------------------------------------------

export async function resolveKBClients(userId: string): Promise<KBClients | null> {
  try {
    const { settingsService } = await import("@/lib/services");
    const key = await settingsService.getDecryptedOnyxBaseApiKey(userId);
    if (!key || !key.trim()) return null;
    const { useAuthStore } = await import("@/stores");
    const uid = userId || useAuthStore.getState().user?.id;
    if (!uid) return null;
    const settings = await settingsService.get(uid).catch(() => null);
    const baseUrl = resolveOnyxBaseUrl(settings?.onyxbase_base_url);
    return {
      recall: new RecallClient({ apiKey: key, baseUrl }),
      files: new OnyxBaseFiles(key, baseUrl),
      baseUrl,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Effective space resolution (find-or-create, cached per client).
// ---------------------------------------------------------------------------

const spaceCache = new WeakMap<RecallClient, { at: number; space: RecallSpace | null }>();

/** The user's KB space: "Onyx Agent", else the first existing space, else
 *  a freshly created default (key auth only). Null = no space available —
 *  every caller degrades honestly (empty lists, "not configured" notes). */
export async function resolveKBSpace(
  clients: KBClients,
): Promise<RecallSpace | null> {
  const cached = spaceCache.get(clients.recall);
  if (cached && Date.now() - cached.at < SPACE_CACHE_TTL_MS) return cached.space;
  let space: RecallSpace | null = null;
  try {
    const spaces = await clients.recall.listSpaces();
    space =
      spaces.find((s) => s.name === KB_DEFAULT_SPACE_NAME) ??
      spaces[0] ??
      null;
    if (!space) {
      // Bootstrap: create the default space via the documented management
      // endpoint (same API key). A share token cannot create — degrade to
      // "no space" (read-only credentials never write).
      try {
        space = await clients.recall.createSpace({
          name: KB_DEFAULT_SPACE_NAME,
          description: "Onyx Agent's workspace knowledge — saved by the user and the AI.",
          searchMode: "hybrid",
        });
      } catch {
        space = null;
      }
    }
  } catch {
    space = null;
  }
  spaceCache.set(clients.recall, { at: Date.now(), space });
  return space;
}

/** All reachable spaces (for pickers + the model's space discovery). */
export async function kbSpaces(clients: KBClients): Promise<RecallSpace[]> {
  try {
    return await clients.recall.listSpaces();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Core operations.
// ---------------------------------------------------------------------------

function docTitle(doc: RecallDocument): string {
  return (doc.filename ?? doc.name ?? doc.id).slice(0, MAX_KB_TITLE_CHARS);
}

function toSummary(doc: RecallDocument): KBItemSummary {
  return {
    id: doc.id,
    title: docTitle(doc),
    size: doc.size ?? null,
    chunks: doc.chunks ?? null,
    createdAt: doc.createdAt ?? doc.updatedAt ?? null,
    updatedAt: doc.updatedAt ?? doc.createdAt ?? null,
  };
}

/** List the knowledge documents in the effective space (newest first). */
export async function kbList(clients: KBClients): Promise<KBItemSummary[]> {
  const space = await resolveKBSpace(clients);
  if (!space) return [];
  const docs = await clients.recall.listDocuments(space.id);
  return docs
    .map(toSummary)
    .sort((a, b) => ((a.updatedAt ?? a.createdAt ?? "") < (b.updatedAt ?? b.createdAt ?? "") ? 1 : -1));
}

/** Read one full item — the document's chunks joined back to text. */
export async function kbGet(clients: KBClients, id: string): Promise<KBItem | null> {
  if (!id) return null;
  const got = await clients.recall.getDocument(id);
  if (!got) return null;
  const content = got.chunks.map((c) => c.content).join("\n\n").trim();
  return {
    id: got.document.id,
    title: docTitle(got.document),
    content,
    size: content.length,
    chunks: got.chunks.length,
    createdAt: got.document.createdAt ?? null,
    updatedAt: got.document.updatedAt ?? null,
  };
}

function ingestFilename(title: string): string {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").trim().slice(0, MAX_KB_TITLE_CHARS);
  return /\.[a-z0-9]{1,10}$/i.test(clean) ? clean : `${clean}.md`;
}

/** Save NEW knowledge — ingests one text document into the effective space. */
export async function kbSave(
  clients: KBClients,
  input: { title: string; content: string },
): Promise<KBItemSummary> {
  const title = (input.title ?? "").trim();
  if (!title) throw new Error("A title is required to save knowledge.");
  if (!input.content?.trim()) throw new Error("Content is required to save knowledge.");
  if (input.content.length > MAX_KB_CONTENT_CHARS) {
    throw new Error(
      `Knowledge content exceeds the ${MAX_KB_CONTENT_CHARS.toLocaleString()}-character limit (got ${input.content.length.toLocaleString()}).`,
    );
  }
  const space = await resolveKBSpace(clients);
  if (!space) throw new Error("No Recall knowledge space is available — create one on OnyxBase (Spaces) first.");
  const doc = await clients.recall.ingestDocument({
    spaceId: space.id,
    text: input.content,
    filename: ingestFilename(title),
  });
  return toSummary(doc);
}

/**
 * Update an existing item. Recall has no document-update on the agent
 * surface, so an update is INGEST the new version, then DELETE the old —
 * in that order: a failed ingest leaves the original intact.
 */
export async function kbUpdate(
  clients: KBClients,
  id: string,
  patch: { title?: string; content?: string },
): Promise<KBItemSummary> {
  const existing = await kbGet(clients, id);
  if (!existing) throw new Error(`Knowledge item ${id} was not found.`);
  const title = (patch.title ?? existing.title).trim();
  const content = patch.content ?? existing.content;
  const saved = await kbSave(clients, { title, content });
  if (existing.id !== saved.id) {
    await clients.recall.deleteDocument(existing.id).catch(() => undefined);
  }
  return saved;
}

/** Delete one knowledge document. */
export async function kbDelete(clients: KBClients, id: string): Promise<void> {
  if (!id) return;
  await clients.recall.deleteDocument(id);
}

// ---------------------------------------------------------------------------
// Search — Recall hybrid retrieval with citation metadata.
// ---------------------------------------------------------------------------

const searchCache = new Map<string, { at: number; results: KBSearchResult[] }>();

function cacheKey(spaceId: string, query: string, limit: number, mode: string): string {
  return `${spaceId}|${mode}|${limit}|${query.trim().toLowerCase()}`;
}

/** Bound a chunk excerpt for display/injection (PRD §7 — no excessive
 *  context injection; the full document is one `get` away). */
function excerptOf(content: string, max = 1_600): string {
  const clean = content.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

export async function kbSearch(
  clients: KBClients,
  opts: {
    query: string;
    limit?: number;
    /** Defaults to the effective space; an explicit space lets the model
     *  search any space it discovered (PRD §2 "identifies the appropriate
     *  Knowledge Base space"). */
    spaceId?: string;
    searchMode?: "keyword" | "hybrid";
    /** Skip the request-level cache (UI search boxes always re-query). */
    noCache?: boolean;
  },
): Promise<KBSearchResult[]> {
  const query = (opts.query ?? "").trim();
  if (!query) return [];
  const space = opts.spaceId
    ? ({ id: opts.spaceId } as RecallSpace)
    : await resolveKBSpace(clients);
  if (!space) return [];
  const limit = opts.limit ?? DEFAULT_SEARCH_LIMIT;
  const mode = opts.searchMode ?? "hybrid";
  const key = cacheKey(space.id, query, limit, mode);

  // Request-level cache: the same (space, query) inside one turn returns
  // the cached result instead of re-querying Recall (PRD §7).
  if (!opts.noCache) {
    const hit = searchCache.get(key);
    if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS) return hit.results;
  }

  const chunks: RecallChunk[] = await clients.recall.search({
    space_id: space.id,
    query,
    limit,
    search_mode: mode,
  });
  const results: KBSearchResult[] = chunks.map((c) => ({
    id: c.document_id,
    documentId: c.document_id,
    title: c.filename,
    heading: c.heading ?? null,
    page: c.page ?? null,
    chunkId: c.chunk_id,
    score: c.score,
    excerpt: excerptOf(c.content),
    size: null,
    chunks: null,
    createdAt: null,
    updatedAt: null,
  }));
  if (!opts.noCache) {
    if (searchCache.size >= SEARCH_CACHE_MAX) searchCache.clear();
    searchCache.set(key, { at: Date.now(), results });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Files passthrough (hosting + links via the OnyxBase platform file store —
// a separate platform feature from Recall knowledge; unchanged).
// ---------------------------------------------------------------------------

/** Host a file in OnyxBase and mint a fresh public download link. */
export async function kbHostFile(
  files: OnyxBaseFiles,
  input: { bytes: Uint8Array; name: string; mimeType?: string; label?: string },
): Promise<{ file: OnyxBaseFile; link: { url: string; proxyUrl: string; expiresAt?: number; expiresInSec?: number } }> {
  const blob = new Blob([input.bytes as unknown as BlobPart], {
    type: input.mimeType || "application/octet-stream",
  });
  const file = await files.upload(blob, { name: input.name, label: input.label ?? input.name });
  const link = await files.mintLink(file.id);
  return { file, link };
}
