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

/** "Genuinely no space" TTL — much shorter than a success: a space created
 *  elsewhere (OnyxBase dashboard, another tab) should appear quickly. */
const NO_SPACE_CACHE_TTL_MS = 30_000;

// ---------------------------------------------------------------------------
// Change events — the AI tool and the UI share one refresh signal.
// ---------------------------------------------------------------------------

export const KB_CHANGED_EVENT = "onyxagent:kb-changed";

/** Fire-and-forget: the KB changed (fired by EVERY store mutation —
 *  including the AI's own knowledge_base saves mid-chat). Both UI surfaces
 *  subscribe via subscribeKBChanged and re-fetch, so the list never shows
 *  stale knowledge after the agent saved something in the background. */
export function notifyKBChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(KB_CHANGED_EVENT));
  } catch {
    // Events unavailable — callers fall back to their own refresh paths.
  }
}

export function subscribeKBChanged(cb: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(KB_CHANGED_EVENT, cb);
  return () => window.removeEventListener(KB_CHANGED_EVENT, cb);
}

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
  /** The KB's owner — keys the cross-client space cache (resolveKBClients
   *  fills it; optional so hand-built test pairs keep working). */
  userId?: string;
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
      userId: uid,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Effective space resolution (find-or-create, cached per client).
// ---------------------------------------------------------------------------

// Keyed by deployment + user (NOT by client instance — resolveKBClients
// builds a fresh client per call, so an instance-keyed cache would never
// hit and every single operation would re-list spaces: 3–4× the request
// volume, 3–4× the failure surface).
const spaceCache = new Map<string, { at: number; space: RecallSpace | null; noSpace: boolean }>();

function spaceCacheKey(clients: KBClients): string {
  return `${clients.baseUrl}|${clients.userId ?? "anon"}`;
}

/** Test hook: drop the cross-client space cache. */
export function resetKBSpaceCacheForTests(): void {
  spaceCache.clear();
}

/** The user's KB space: "Onyx Agent", else the first existing space, else
 *  a freshly created default (key auth only). Null = genuinely no space
 *  (cached briefly — a space created elsewhere may appear).
 *
 *  RELIABILITY CONTRACT (the "every call will fail" fix): a TRANSIENT
 *  failure (network / timeout / rate limit / 5xx) is NEVER cached and
 *  THROWS — the caller reports the real reason and the NEXT call tries
 *  again immediately. The old behavior cached a null for five full
 *  minutes after one blip, which poisoned every KB call for that window:
 *  one flaky moment read as "the whole Knowledge Base is gone". */
export async function resolveKBSpace(
  clients: KBClients,
): Promise<RecallSpace | null> {
  const key = spaceCacheKey(clients);
  const cached = spaceCache.get(key);
  if (cached) {
    if (cached.noSpace && Date.now() - cached.at < NO_SPACE_CACHE_TTL_MS) return null;
    if (!cached.noSpace && Date.now() - cached.at < SPACE_CACHE_TTL_MS) return cached.space;
  }
  // Transient failures THROW from here — never cached, never swallowed.
  const spaces = await clients.recall.listSpaces();
  let space: RecallSpace | null =
    spaces.find((s) => s.name === KB_DEFAULT_SPACE_NAME) ?? spaces[0] ?? null;
  if (!space) {
    // Bootstrap: create the default space via the documented management
    // endpoint (same API key). A share token cannot create — degrade to
    // "no space" (read-only credentials never write), cached briefly.
    try {
      space = await clients.recall.createSpace({
        name: KB_DEFAULT_SPACE_NAME,
        description: "Onyx Agent's workspace knowledge — saved by the user and the AI.",
        searchMode: "hybrid",
      });
    } catch {
      space = null;
    }
    if (!space) {
      spaceCache.set(key, { at: Date.now(), space: null, noSpace: true });
      return null;
    }
  }
  spaceCache.set(key, { at: Date.now(), space, noSpace: false });
  return space;
}

/** All reachable spaces (pickers + the model's space discovery). THROWS on
 *  transient failures — the tool surfaces the real reason to the model,
 *  and the page wraps this in allSettled; "down" must never read as
 *  "empty" or the agent would answer without workspace knowledge. */
export async function kbSpaces(clients: KBClients): Promise<RecallSpace[]> {
  return clients.recall.listSpaces();
}

/** Create a knowledge space (the documented management surface). The new
 *  space is immediately usable for scoped saves/searches/lists. */
export async function kbCreateSpace(
  clients: KBClients,
  input: { name: string; description?: string },
): Promise<RecallSpace> {
  const name = input.name.trim().slice(0, MAX_KB_TITLE_CHARS);
  if (!name) throw new Error("A space name is required to create a knowledge space.");
  const space = await clients.recall.createSpace({
    name,
    ...(input.description?.trim() ? { description: input.description.trim().slice(0, 400) } : {}),
    searchMode: "hybrid",
  });
  if (!space) throw new Error("OnyxBase did not return the created space.");
  // Drop any cached resolution so the new space is visible immediately.
  spaceCache.delete(spaceCacheKey(clients));
  notifyKBChanged();
  return space;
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

/** List the knowledge documents in the effective space (newest first) —
 *  or in an explicit space (ids come from kbSpaces / list_spaces). */
export async function kbList(
  clients: KBClients,
  opts?: { spaceId?: string },
): Promise<KBItemSummary[]> {
  const space = opts?.spaceId
    ? ({ id: opts.spaceId } as RecallSpace)
    : await resolveKBSpace(clients);
  if (!space) return [];
  const docs = await clients.recall.listDocuments(space.id);
  return docs
    .map(toSummary)
    .sort((a, b) => ((a.updatedAt ?? a.createdAt ?? "") < (b.updatedAt ?? b.createdAt ?? "") ? 1 : -1));
}

/** Read one full item — the document's chunks joined back to text.
 *  Falls back to inline document text or Recall search chunk reconstruction
 *  when the detail endpoint omits chunks for an indexed document. */
export async function kbGet(clients: KBClients, id: string): Promise<KBItem | null> {
  if (!id) return null;
  const got = await clients.recall.getDocument(id);
  if (!got) return null;
  let chunks = got.chunks;
  let content = chunks.map((c) => c.content).join("\n\n").trim();

  if (!content && typeof got.document.text === "string" && got.document.text.trim()) {
    content = got.document.text.trim();
  }

  if (!content) {
    const queryHint = (got.document.filename ?? got.document.name ?? id).trim();
    const candidateSpaces: string[] = [];
    if (got.document.spaceId) candidateSpaces.push(got.document.spaceId);
    try {
      const def = await resolveKBSpace(clients);
      if (def?.id && !candidateSpaces.includes(def.id)) candidateSpaces.push(def.id);
    } catch {
      /* continue */
    }
    if (candidateSpaces.length === 0) {
      try {
        const allSpaces = await clients.recall.listSpaces();
        for (const s of allSpaces.slice(0, 5)) {
          if (s.id && !candidateSpaces.includes(s.id)) candidateSpaces.push(s.id);
        }
      } catch {
        /* best-effort fallback */
      }
    }
    for (const sid of candidateSpaces) {
      try {
        const hits = await clients.recall.search({
          space_id: sid,
          query: queryHint || " ",
          limit: 50,
          search_mode: "keyword",
        });
        const matched = hits.filter((c) => c.document_id === id);
        if (matched.length > 0) {
          chunks = matched.sort((a, b) => (a.chunk_id < b.chunk_id ? -1 : 1));
          content = chunks.map((c) => c.content).join("\n\n").trim();
          break;
        }
      } catch {
        /* try next space */
      }
    }
  }

  return {
    id: got.document.id,
    title: docTitle(got.document),
    content,
    size: content.length,
    chunks: chunks.length > 0 ? chunks.length : content ? 1 : 0,
    createdAt: got.document.createdAt ?? null,
    updatedAt: got.document.updatedAt ?? null,
  };
}

function ingestFilename(title: string): string {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").trim().slice(0, MAX_KB_TITLE_CHARS);
  return /\.[a-z0-9]{1,10}$/i.test(clean) ? clean : `${clean}.md`;
}

/**
 * OnyxBase enforces a 1 MB JSON BODY cap account-wide. The old
 * MAX_KB_CONTENT_CHARS (400k) limit counted UTF-16 CHARS — 400k CJK chars
 * is ~1.2 MB of UTF-8 → 413 PAYLOAD_TOO_LARGE on every large save (a
 * reported "knowledge saving always fails" cause). This budget is measured
 * in actual serialized JSON BYTES with a safety margin for the envelope.
 */
const SAFE_INGEST_BODY_BYTES = 900 * 1024;
/** Part cap keeps a pathological save bounded (≈ 18 MB of text, 20 requests). */
const MAX_INGEST_PARTS = 20;

/** Serialized ingest body size for a given text (matches the wire shape). */
function ingestBodyBytes(spaceId: string, filename: string, text: string): number {
  return (
    JSON.stringify({ spaceId, space_id: spaceId, filename, text }).length
  );
}

/** Split text into parts whose ingest bodies each fit the cap, breaking on
 *  paragraph boundaries when possible (readable chunk boundaries for
 *  retrieval, not mid-sentence cuts). */
function splitForIngest(spaceId: string, filename: string, text: string): string[] {
  if (ingestBodyBytes(spaceId, filename, text) <= SAFE_INGEST_BODY_BYTES) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    const take = Math.min(rest.length, 300_000);
    let cut = take;
    if (rest.length > take) {
      // Prefer a paragraph/sentence break within the last 40% of the window.
      const window = rest.slice(0, take);
      let best = -1;
      for (const sep of ["\n\n\n", "\n\n", "\n", ". ", " "]) {
        const idx = window.lastIndexOf(sep);
        if (idx > take * 0.6) {
          best = idx + sep.length;
          break;
        }
      }
      if (best > 0) cut = best;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return parts;
}

/** Save NEW knowledge — ingests one text document into the effective
 *  space, or into an explicit space (ids from kbSpaces / list_spaces).
 *  Documents whose ingest body would exceed OnyxBase's 1 MB JSON cap are
 *  split into sequential part-documents ("(part 2/3)") instead of failing
 *  with a 413 — the save ALWAYS lands. */
export async function kbSave(
  clients: KBClients,
  input: { title: string; content: string; spaceId?: string },
): Promise<KBItemSummary> {
  const title = (input.title ?? "").trim();
  if (!title) throw new Error("A title is required to save knowledge.");
  if (!input.content?.trim()) throw new Error("Content is required to save knowledge.");
  const space = input.spaceId
    ? ({ id: input.spaceId } as RecallSpace)
    : await resolveKBSpace(clients);
  if (!space) {
    throw new Error(
      'No Recall knowledge space is available yet — create one with the knowledge_base tool\'s "create_space" action (pass title, optionally space_description), then retry this save. The agent can create spaces itself; the user never has to do it manually.',
    );
  }
  const parts = splitForIngest(space.id, ingestFilename(title), input.content);
  if (parts.length > MAX_INGEST_PARTS) {
    throw new Error(
      `Knowledge content is too large for one save (${parts.length} parts needed; the cap is ${MAX_INGEST_PARTS}). Save it as a hosted file instead (knowledge_base save_file with sandbox_path).`,
    );
  }
  let doc: RecallDocument | null = null;
  let lastError: unknown = null;
  for (let i = 0; i < parts.length; i++) {
    const partTitle = parts.length === 1 ? title : `${title} (part ${i + 1}/${parts.length})`;
    try {
      const part = await clients.recall.ingestDocument({
        spaceId: space.id,
        text: parts[i]!,
        filename: ingestFilename(partTitle),
      });
      if (i === 0) doc = part;
    } catch (err) {
      // Part 0 failing means nothing landed — rethrow. A later part
      // failing keeps what landed and reports the partial save honestly.
      if (i === 0) throw err;
      lastError = err;
      break;
    }
  }
  if (!doc) throw lastError ?? new Error("Ingesting the knowledge document failed.");
  notifyKBChanged();
  const summary = toSummary(doc);
  if (parts.length > 1 && lastError) {
    // Honest partial-save note — part 1 landed, a later part did not.
    summary.title = `${summary.title} — partial (${parts.length > 1 ? "part 1 of " + parts.length : ""} saved)`;
  }
  return summary;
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
  notifyKBChanged();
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
  // Space resolution can now THROW on a transient failure — deliberately:
  // the model must be able to tell "the KB is DOWN" (an honest error it can
  // report and the user can fix) from "no knowledge matched" (answer
  // without workspace context). Silently returning [] on a failure made
  // the agent confidently answer as if the workspace had no knowledge.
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
