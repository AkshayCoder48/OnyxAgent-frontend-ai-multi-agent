"use client";

/**
 * OnyxBase Recall client — the OFFICIAL Knowledge Base API (llms.txt §17).
 *
 * TWO documented surfaces, both on the user's instance base URL:
 *
 *   · The EXTERNAL AI-AGENT surface (`/api/recall/*`, §17.2) — read-scoped
 *     retrieval for agents. This is the integration's primary contract
 *     (the PRD's five operations):
 *       POST /api/recall/spaces            list reachable spaces
 *       POST /api/recall/search           hybrid/keyword retrieval
 *       GET  /api/recall/documents?space= list documents in a space
 *       POST /api/recall/documents        ingest a text document
 *       DELETE /api/recall/documents?id=  delete a document
 *
 *   · The MANAGEMENT surface (`/api/fusion/recall/*`, §17.1) — same API
 *     key platform-wide, used here ONLY for two documented operations the
 *     agent surface lacks: creating the app's default KB space (bootstrap)
 *     and fetching ONE document with its chunks (`?id=`, the detail view).
 *
 * AUTHENTICATION (documented): `Authorization: Bearer <API_KEY>` — or
 * `X-Share-Token: <READ_ONLY_SHARE_TOKEN>` for read-only retrieval. The
 * key is resolved from the encrypted vault at CALL TIME (never in prompts,
 * tool args or results). Ingest/delete require key auth; the client sends
 * whichever credential it was given.
 *
 * FAILURE MODEL (PRD §6 — Recall is never a single point of failure):
 *   · every request has an AbortController TIMEOUT (search 10s default);
 *   · ONE bounded retry on transient failures (network / 5xx / 429 —
 *     honoring Retry-After up to 5s); 4xx is never retried;
 *   · 401/403 map to an integration error the UI reports honestly;
 *   · malformed responses are REJECTED (invalid retrieval data never
 *     reaches the model).
 */

import { resolveOnyxBaseUrl } from "./kv-client";

// ---------------------------------------------------------------------------
// Types (the documented wire shapes).
// ---------------------------------------------------------------------------

/** A Recall space — the agent-surface projection (read-only fields). */
export interface RecallSpace {
  id: string;
  name: string;
  description?: string | null;
  searchMode?: "keyword" | "hybrid" | string | null;
  /** Document count when the projection includes it. */
  documentCount?: number | null;
  [k: string]: unknown;
}

/** One retrieved document chunk — FULL citation metadata (PRD §2). */
export interface RecallChunk {
  document_id: string;
  filename: string;
  content: string;
  score: number;
  page?: number | null;
  heading?: string | null;
  chunk_id: string;
}

/** A document row in a space listing. */
export interface RecallDocument {
  id: string;
  name?: string | null;
  filename?: string | null;
  size?: number | null;
  chunks?: number | null;
  updatedAt?: string | null;
  createdAt?: string | null;
  [k: string]: unknown;
}

export interface RecallSearchInput {
  space_id: string;
  query: string;
  limit?: number;
  search_mode?: "keyword" | "hybrid";
}

/** Client configuration — one of the two documented auth modes. */
export interface RecallClientOptions {
  apiKey?: string;
  shareToken?: string;
  baseUrl?: string;
  /** Per-request timeout ms (default 10_000; bounded, never infinite). */
  timeoutMs?: number;
}

/** Structured Recall failure — `code` is the documented platform error. */
export class RecallError extends Error {
  code: string;
  status?: number;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "RecallError";
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Client.
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 10_000;
/** One bounded retry (transient network / 5xx / 429 only — never 4xx). */
const RETRIES = 1;

export class RecallClient {
  private readonly apiKey?: string;
  private readonly shareToken?: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(opts: RecallClientOptions) {
    this.apiKey = opts.apiKey?.trim() || undefined;
    this.shareToken = opts.shareToken?.trim() || undefined;
    if (!this.apiKey && !this.shareToken) {
      throw new RecallError("NOT_CONFIGURED", "A Recall credential (API key or share token) is required.");
    }
    this.baseUrl = resolveOnyxBaseUrl(opts.baseUrl).replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Effective instance base URL (for dashboard links in the UI). */
  get url(): string {
    return this.baseUrl;
  }

  // ── transport ─────────────────────────────────────────────────────────

  private async request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    init?: { body?: unknown; query?: Record<string, string | undefined>; timeoutMs?: number },
  ): Promise<unknown> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(init?.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.shareToken) headers["X-Share-Token"] = this.shareToken;

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), init?.timeoutMs ?? this.timeoutMs);
      try {
        const resp = await fetch(url.toString(), {
          method,
          headers,
          body: init?.body === undefined ? undefined : JSON.stringify(init.body),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!resp.ok) {
          const err = await this.toRecallError(resp);
          // Transient (5xx / 429) → one bounded retry, honoring Retry-After.
          const retryable = resp.status >= 500 || resp.status === 429;
          if (retryable && attempt < RETRIES) {
            const ra = Number.parseInt(resp.headers.get("Retry-After") ?? "", 10);
            const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 5_000) : 600;
            await new Promise((r) => setTimeout(r, waitMs));
            lastError = err;
            continue;
          }
          throw err;
        }
        const text = await resp.text();
        if (!text) return null;
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new RecallError("MALFORMED_RESPONSE", `Recall returned a non-JSON body for ${method} ${path}.`);
        }
      } catch (e) {
        clearTimeout(timer);
        if (e instanceof RecallError) throw e;
        // Abort / network failure → one bounded retry.
        if (attempt < RETRIES) {
          lastError = e;
          await new Promise((r) => setTimeout(r, 600));
          continue;
        }
        throw new RecallError(
          e instanceof DOMException && e.name === "AbortError" ? "TIMEOUT" : "NETWORK",
          e instanceof Error ? e.message : String(e),
        );
      }
    }
    throw lastError instanceof Error ? lastError : new RecallError("UNKNOWN", "unreachable");
  }

  /** Map a documented platform error response onto RecallError. */
  private async toRecallError(resp: Response): Promise<RecallError> {
    let code = "";
    let message = "";
    try {
      const body = (await resp.json()) as { error?: string; code?: string; message?: string };
      code = String(body.code ?? body.error ?? "");
      message = String(body.message ?? body.error ?? "");
    } catch {
      /* non-JSON error body */
    }
    const byStatus: Record<number, string> = {
      401: "key_expired",
      403: "insufficient_scope",
      404: "not_found",
      429: "rate_limited",
    };
    const resolvedCode = code || byStatus[resp.status] || "http_error";
    const resolvedMessage =
      message ||
      {
        401: "The OnyxBase API key is invalid or expired — re-add it in Settings → API Keys.",
        403: "This credential is not allowed to perform that Recall operation.",
        404: "The Recall space or document was not found.",
        429: "Recall rate limit reached — retrying is bounded; try again shortly.",
      }[resp.status] ||
      `Recall request failed (HTTP ${resp.status}).`;
    return new RecallError(resolvedCode, resolvedMessage, resp.status);
  }

  // ── agent surface (the PRD's five operations) ─────────────────────────

  /** POST /api/recall/spaces — list reachable spaces (read-only projection). */
  async listSpaces(): Promise<RecallSpace[]> {
    const raw = await this.request("POST", "/api/recall/spaces");
    const list = extractArray(raw, ["spaces", "results", "items", "data"]);
    return list.map(parseSpace).filter((s): s is RecallSpace => s !== null);
  }

  /**
   * POST /api/recall/search — hybrid (preferred) or keyword retrieval.
   * Returns matching document chunks with FULL citation metadata, sorted by
   * score desc, with EXACT duplicate chunks (same chunk_id or identical
   * content) removed.
   */
  async search(input: RecallSearchInput): Promise<RecallChunk[]> {
    const query = (input.query ?? "").trim();
    if (!query) return [];
    const raw = await this.request("POST", "/api/recall/search", {
      body: {
        space_id: input.space_id,
        query,
        limit: clampInt(input.limit, 1, 50, 10),
        search_mode: input.search_mode ?? "hybrid",
      },
    });
    const list = extractArray(raw, ["results", "chunks", "items", "data"]);
    const seenIds = new Set<string>();
    const seenContent = new Set<string>();
    const chunks: RecallChunk[] = [];
    for (const item of list) {
      const chunk = parseChunk(item);
      if (!chunk || !chunk.content.trim()) continue;
      if (chunk.chunk_id && seenIds.has(chunk.chunk_id)) continue;
      if (seenContent.has(chunk.content)) continue;
      if (chunk.chunk_id) seenIds.add(chunk.chunk_id);
      seenContent.add(chunk.content);
      chunks.push(chunk);
    }
    chunks.sort((a, b) => b.score - a.score);
    return chunks;
  }

  /** GET /api/recall/documents?space=ID — list a space's documents. */
  async listDocuments(spaceId: string): Promise<RecallDocument[]> {
    const raw = await this.request("GET", "/api/recall/documents", { query: { space: spaceId } });
    const list = extractArray(raw, ["documents", "results", "items", "data"]);
    return list
      .map((item): RecallDocument | null => {
        if (!item || typeof item !== "object") return null;
        const doc = item as Record<string, unknown>;
        const id = str(doc.id ?? doc.document_id ?? doc.doc_id);
        if (!id) return null;
        return {
          id,
          name: str(doc.name) ?? null,
          filename: str(doc.filename) ?? null,
          size: num(doc.size),
          chunks: num(doc.chunks ?? doc.chunk_count),
          updatedAt: str(doc.updated_at ?? doc.updatedAt) ?? null,
          createdAt: str(doc.created_at ?? doc.createdAt) ?? null,
          ...doc,
        };
      })
      .filter((d): d is RecallDocument => d !== null);
  }

  /** POST /api/recall/documents — ingest a text document (key auth required). */
  async ingestDocument(input: {
    spaceId: string;
    text: string;
    filename?: string;
  }): Promise<RecallDocument> {
    if (!input.text.trim()) {
      throw new RecallError("SERIALIZATION_FAILED", "Document text is required to ingest into Recall.");
    }
    const raw = await this.request("POST", "/api/recall/documents", {
      body: {
        spaceId: input.spaceId,
        filename: (input.filename ?? "").trim() || undefined,
        text: input.text,
      },
    });
    const parsed = parseDocumentObject(raw);
    if (!parsed) {
      throw new RecallError("MALFORMED_RESPONSE", "Recall's ingest response did not identify the new document.");
    }
    return parsed;
  }

  /** DELETE /api/recall/documents?id=ID — delete a document (key auth). */
  async deleteDocument(id: string): Promise<void> {
    await this.request("DELETE", "/api/recall/documents", { query: { id } });
  }

  // ── management surface (documented, same key) — bootstrap + detail ────

  /**
   * POST /api/fusion/recall/spaces — create a space. Used ONLY to bootstrap
   * the app's default KB space on first use (find-or-create is idempotent at
   * the caller). Search mode "hybrid" per the PRD's retrieval preference.
   */
  async createSpace(input: {
    name: string;
    description?: string;
    searchMode?: "keyword" | "hybrid";
    retrievalLimit?: number;
  }): Promise<RecallSpace | null> {
    const raw = await this.request("POST", "/api/fusion/recall/spaces", {
      body: {
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        searchMode: input.searchMode ?? "hybrid",
        ...(input.retrievalLimit ? { retrievalLimit: input.retrievalLimit } : {}),
      },
    });
    const space = parseSpace(raw);
    if (!space) {
      throw new RecallError("MALFORMED_RESPONSE", "Recall's create-space response did not identify the new space.");
    }
    return space;
  }

  /**
   * GET /api/fusion/recall/documents?id= — ONE document with its chunks
   * (the documented detail view; the agent surface only lists metadata).
   */
  async getDocument(id: string): Promise<{ document: RecallDocument; chunks: RecallChunk[] } | null> {
    const raw = await this.request("GET", "/api/fusion/recall/documents", { query: { id } });
    const doc = parseDocumentObject(raw);
    if (!doc) return null;
    const chunkList = extractArray(raw, ["chunks"]);
    const chunks = chunkList
      .map(parseChunk)
      .filter((c): c is RecallChunk => c !== null)
      .sort((a, b) => (a.chunk_id < b.chunk_id ? -1 : 1));
    return { document: doc, chunks };
  }
}

// ---------------------------------------------------------------------------
// Tolerant response parsing (never trust a field to exist — malformed data
// is rejected, per the PRD's "reject invalid retrieval data" rule).
// ---------------------------------------------------------------------------

function extractArray(raw: unknown, keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
  }
  return [];
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function parseSpace(raw: unknown): RecallSpace | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = str(o.id ?? o.space_id ?? o.spaceId);
  const name = str(o.name ?? o.title);
  if (!id || !name) return null;
  return {
    id,
    name,
    description: str(o.description),
    searchMode: str(o.searchMode ?? o.search_mode ?? o.mode),
    documentCount: num(o.documentCount ?? o.document_count ?? o.documents ?? o.count),
  };
}

function parseChunk(raw: unknown): RecallChunk | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const content = typeof o.content === "string" ? o.content : "";
  if (!content) return null;
  const score = num(o.score);
  return {
    document_id: str(o.document_id ?? o.documentId ?? o.doc_id) ?? "",
    filename: str(o.filename ?? o.file ?? o.name) ?? "document",
    content,
    score: score ?? 0,
    page: num(o.page),
    heading: str(o.heading),
    chunk_id: str(o.chunk_id ?? o.chunkId ?? o.id) ?? "",
  };
}

function parseDocumentObject(raw: unknown): RecallDocument | null {
  if (!raw || typeof raw !== "object") return null;
  const doc =
    ("document" in raw && (raw as Record<string, unknown>).document) || raw;
  if (!doc || typeof doc !== "object") return null;
  const o = doc as Record<string, unknown>;
  const id = str(o.id ?? o.document_id ?? o.doc_id);
  if (!id) return null;
  return {
    id,
    name: str(o.name) ?? null,
    filename: str(o.filename) ?? str(o.name),
    size: num(o.size),
    chunks: num(o.chunks ?? o.chunk_count),
    updatedAt: str(o.updated_at ?? o.updatedAt) ?? null,
    createdAt: str(o.created_at ?? o.createdAt) ?? null,
  };
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : dflt;
  return Math.min(max, Math.max(min, n));
}
