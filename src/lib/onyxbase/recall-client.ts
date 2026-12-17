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

import { RatePacer, resolveOnyxBaseUrl } from "./kv-client";
import {
  classifyHttpStatus,
  classifyThrown,
  parseRetryAfterMs,
  withRetry,
  type RetryErrorKind,
} from "@/lib/utils/retry";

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
  text?: string | null;
  spaceId?: string | null;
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
  /** Retry-sleep override — the test hook for the 5-retry policy's waits. */
  retrySleep?: (ms: number) => Promise<void>;
}

/** Structured Recall failure — `code` is the documented platform error. */
export class RecallError extends Error {
  code: string;
  status?: number;
  /** The provider's Retry-After window in ms (rate limits), when sent. */
  retryAfterMs?: number | null;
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

// ── Adaptive pacing (the anti-429-storm layer) ─────────────────────────────
// OnyxBase throttles with 429 "rate limit exceeded" storms when a page fires
// bursts (chat tool + panel + page + spaces + documents in quick
// succession) — the same live behavior the KV client documented on
// 2026-09-11/12 (see kv-client.ts). Every RecallClient sharing a base URL
// shares ONE token-bucket pacer, so the WHOLE app stays inside a polite
// budget: proactive 360/min (burst 6), halving on every 429 and honoring
// the server's Retry-After, recovering after a run of clean responses.
const pacersByBase = new Map<string, RatePacer>();

function pacerFor(baseUrl: string): RatePacer {
  let p = pacersByBase.get(baseUrl);
  if (!p) {
    p = new RatePacer();
    if (pacersByBase.size > 16) pacersByBase.clear();
    pacersByBase.set(baseUrl, p);
  }
  return p;
}

/** Test hook: drop the shared pacers (isolation between test cases). */
export function resetRecallPacersForTests(): void {
  pacersByBase.clear();
}

export class RecallClient {
  private readonly apiKey?: string;
  private readonly shareToken?: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly retrySleep?: (ms: number) => Promise<void>;

  constructor(opts: RecallClientOptions) {
    this.apiKey = opts.apiKey?.trim() || undefined;
    this.shareToken = opts.shareToken?.trim() || undefined;
    if (!this.apiKey && !this.shareToken) {
      throw new RecallError("NOT_CONFIGURED", "A Recall credential (API key or share token) is required.");
    }
    this.baseUrl = resolveOnyxBaseUrl(opts.baseUrl).replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retrySleep = opts.retrySleep;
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

    // THE CLASSIFIED 5-RETRY POLICY (user directive: retry 5 times, detect
    // the error type): transient failures (network / timeout / 429 / 5xx)
    // retry up to 5 times with backoff + jitter, honoring the provider's
    // Retry-After; structural 4xx (auth / not found / bad request) fails
    // on the FIRST attempt — five retries on an invalid key would only
    // waste the user's time. The classifier feeds on the RecallError's
    // status/code; every wait is bounded (15s/attempt, 45s total).
    try {
      return await withRetry(
        async () => {
          // Paced BEFORE the fetch — the shared token bucket keeps every
          // Recall call of this page inside a sustainable rate, so 429
          // storms never start.
          await pacerFor(this.baseUrl).acquire();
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
            // Feed the shared pacer: clean responses slowly recover the
            // rate; a 429 halves it and honors the server's window BEFORE
            // the retry ladder decides anything. Retry-After: 0 means
            // "throttled but retry NOW" — no freeze in that case (the
            // server's explicit instruction wins over our default 2s).
            if (resp.ok) {
              pacerFor(this.baseUrl).noteSuccess();
            } else if (resp.status === 429) {
              const raMs = parseRetryAfterMs(resp.headers.get("Retry-After"));
              if (raMs == null || raMs > 0) {
                pacerFor(this.baseUrl).noteThrottled(raMs != null ? raMs / 1000 : undefined);
              }
            }
            if (!resp.ok) {
              const err = await this.toRecallError(resp);
              if (err.status != null && (err.status >= 500 || err.status === 429)) {
                // Transient — carry the provider's Retry-After so the
                // retry ladder honors the REAL window.
                err.retryAfterMs = parseRetryAfterMs(resp.headers.get("Retry-After"));
                throw err;
              }
              throw err; // 4xx — classified structural, never retried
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
            if (e instanceof DOMException && e.name === "AbortError") {
              // This client has NO external signal — an AbortError here is
              // always OUR timeout (translated so the classifier sees
              // "timeout", never a user "aborted").
              throw new RecallError(
                "TIMEOUT",
                `Recall request timed out after ${init?.timeoutMs ?? this.timeoutMs}ms (${method} ${path}).`,
              );
            }
            throw e;
          }
        },
        {
          retries: 5,
          maxTotalDelayMs: 45_000,
          retryAfterMsFrom: (e) => (e instanceof RecallError ? e.retryAfterMs ?? null : null),
          classify: (e): RetryErrorKind => {
            if (e instanceof RecallError) {
              if (e.status != null) return classifyHttpStatus(e.status, e.message);
              if (e.code === "TIMEOUT") return "timeout";
              if (e.code === "NETWORK") return "network";
            }
            return classifyThrown(e);
          },
          ...(this.retrySleep ? { sleep: this.retrySleep } : {}),
        },
      );
    } catch (e) {
      // Preserve the client's error contract: the last failure surfaces as
      // a RecallError (code + status), whatever withRetry rethrew.
      if (e instanceof RecallError) throw e;
      throw new RecallError(
        e instanceof DOMException && e.name === "AbortError" ? "TIMEOUT" : "NETWORK",
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  /** Map a documented platform error response onto RecallError. */
  private async toRecallError(resp: Response): Promise<RecallError> {
    let code = "";
    let message = "";
    try {
      const body = (await resp.json()) as Record<string, unknown>;
      const extractText = (v: unknown): string => {
        if (typeof v === "string") return v.trim();
        if (v && typeof v === "object") {
          const rec = v as Record<string, unknown>;
          if (typeof rec.message === "string") return rec.message.trim();
          if (typeof rec.error === "string") return rec.error.trim();
          if (typeof rec.code === "string") return rec.code.trim();
        }
        return "";
      };
      const extractCode = (v: unknown): string => {
        if (typeof v === "string") return v.trim();
        if (v && typeof v === "object" && typeof (v as Record<string, unknown>).code === "string") {
          return String((v as Record<string, unknown>).code).trim();
        }
        return "";
      };
      code = extractCode(body.code) || extractCode(body.error);
      message = extractText(body.message) || extractText(body.detail) || extractText(body.error);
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

  /** GET /api/recall/spaces — list reachable spaces (read-only projection).
   *  Falls back to management GET or legacy POST on 404/405.
   *  Envelope-wrapped payloads are unwrapped first (see unwrapPayload). */
  async listSpaces(): Promise<RecallSpace[]> {
    let raw: unknown;
    try {
      raw = await this.request("GET", "/api/recall/spaces");
    } catch (e) {
      if (e instanceof RecallError && (e.status === 404 || e.status === 405)) {
        try {
          raw = await this.request("GET", "/api/fusion/recall/spaces");
        } catch {
          raw = await this.request("POST", "/api/recall/spaces");
        }
      } else {
        throw e;
      }
    }
    const list = extractArray(unwrapPayload(raw), ["spaces", "results", "items", "data"]);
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
    const list = extractArray(unwrapPayload(raw), ["results", "chunks", "items", "data"]);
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
    let raw: unknown;
    try {
      raw = await this.request("GET", "/api/recall/documents", { query: { space: spaceId } });
    } catch (e) {
      if (e instanceof RecallError && (e.status === 400 || e.status === 404 || e.status === 422)) {
        try {
          raw = await this.request("GET", "/api/recall/documents", { query: { space_id: spaceId } });
        } catch {
          raw = await this.request("GET", "/api/fusion/recall/documents", { query: { spaceId } });
        }
      } else {
        throw e;
      }
    }
    const list = extractArray(unwrapPayload(raw), ["documents", "results", "items", "data"]);
    return list
      .map((item): RecallDocument | null => {
        if (!item || typeof item !== "object") return null;
        const doc = item as Record<string, unknown>;
        const id = str(doc.id ?? doc.document_id ?? doc.doc_id ?? doc.documentId ?? doc.docId);
        if (!id) return null;
        return {
          id,
          name: str(doc.name) ?? null,
          filename: str(doc.filename) ?? null,
          size: num(doc.size ?? doc.bytes),
          chunks: num(doc.chunks ?? doc.chunkCount ?? doc.chunk_count),
          text: str(doc.text ?? doc.content) ?? null,
          spaceId: str(doc.space_id ?? doc.spaceId) ?? null,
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
        // BOTH documented spellings of the space reference — the search
        // surface speaks snake_case (space_id), some ingest examples use
        // camelCase (spaceId); sending both means a naming mismatch can
        // never 400 a save.
        spaceId: input.spaceId,
        space_id: input.spaceId,
        filename: (input.filename ?? "").trim() || undefined,
        text: input.text,
      },
      // Ingest is the heavy Recall call — server-side chunking/embedding
      // of a potentially large document on a possibly-cold Vercel
      // instance. The generic 10s default produced false "always
      // failing" saves; give this path a real budget.
      timeoutMs: 60_000,
    });
    const unwrapped = unwrapPayload(raw);
    const parsed = parseDocumentObject(unwrapped);
    if (parsed) return parsed;

    // Async/ack-only ingest envelope (HTTP 200/201 with {success: true} / no id):
    // query the space's documents so a persisted doc never surfaces as a false failure.
    const rawObj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const ackOnly = rawObj && rawObj.success !== false && rawObj.ok !== false && !rawObj.error;
    if (ackOnly) {
      try {
        const docs = await this.listDocuments(input.spaceId);
        const targetName = (input.filename ?? "").trim().toLowerCase();
        const match = targetName
          ? docs.find((d) => (d.filename ?? d.name ?? "").trim().toLowerCase() === targetName)
          : docs[0];
        if (match) return match;
      } catch {
        /* fall through */
      }
      // The server ACCEPTED the document (2xx ack, no error) but neither
      // the response nor the list surface identifies it. Reporting this
      // as a failure was the "KB save always fails" bug — the document
      // IS saved. Return a synthetic record (empty id — the caller's
      // summary stays honest: saved, id unverified) instead of throwing.
      const fallbackName = (input.filename ?? "").trim() || "knowledge";
      return {
        id: "",
        name: fallbackName,
        filename: fallbackName,
        size: input.text.length,
        chunks: 0,
        text: null,
        spaceId: input.spaceId,
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        unverifiedId: true,
      } as RecallDocument;
    }
    throw new RecallError("MALFORMED_RESPONSE", "Recall's ingest response did not identify the new document.");
  }

  /** DELETE /api/recall/documents?id=ID — delete a document (key auth). */
  async deleteDocument(id: string): Promise<void> {
    await this.request("DELETE", "/api/recall/documents", { query: { id } });
  }

  // ── management surface (documented, same key) — bootstrap + detail ────

  /**
   * Create a space — TWO documented surfaces, tried in order (the
   * 2026-12-08 live incident: on a fresh account the bootstrap create
   * failed on the fusion surface alone and every save died with "no
   * space available"; the agent surface is documented to create too):
   *   1. AGENT surface     POST /api/recall/spaces {name, description?}
   *   2. MANAGEMENT        POST /api/fusion/recall/spaces
   *      {name, description?, searchMode, retrievalLimit?}
   * Responses are parsed tolerantly (bare space, {space: …}, an
   * envelope, or a list answer containing a space with our name).
   */
  async createSpace(input: {
    name: string;
    description?: string;
    searchMode?: "keyword" | "hybrid";
    retrievalLimit?: number;
  }): Promise<RecallSpace | null> {
    // 1. Agent surface (documented "GET|POST /api/recall/spaces — list /
    //    create knowledge spaces"). A structural failure here falls
    //    through to the management surface before this create gives up.
    try {
      const raw = await this.request("POST", "/api/recall/spaces", {
        body: {
          name: input.name,
          ...(input.description ? { description: input.description } : {}),
        },
      });
      const space = parseCreatedSpace(raw, input.name);
      if (space) return space;
    } catch {
      // The management surface gets its chance — a create must exhaust
      // every documented route before reporting "no space available".
    }
    // 2. Management surface (create with options).
    const raw = await this.request("POST", "/api/fusion/recall/spaces", {
      body: {
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        searchMode: input.searchMode ?? "hybrid",
        ...(input.retrievalLimit ? { retrievalLimit: input.retrievalLimit } : {}),
      },
    });
    const space = parseCreatedSpace(raw, input.name);
    if (!space) {
      throw new RecallError(
        "MALFORMED_RESPONSE",
        "Recall's create-space response did not identify the new space (tried both the agent and the management surface).",
      );
    }
    return space;
  }

  /**
   * GET /api/fusion/recall/documents?id= — ONE document with its chunks
   * (falls back to /api/recall/documents?id= on 404/405).
   */
  async getDocument(id: string): Promise<{ document: RecallDocument; chunks: RecallChunk[] } | null> {
    let raw: unknown;
    try {
      raw = await this.request("GET", "/api/fusion/recall/documents", { query: { id } });
    } catch (e) {
      if (e instanceof RecallError && (e.status === 404 || e.status === 405)) {
        raw = await this.request("GET", "/api/recall/documents", { query: { id } });
      } else {
        throw e;
      }
    }
    const un = unwrapPayload(raw);
    const doc = parseDocumentObject(un);
    if (!doc) return null;
    let chunkList = extractArray(un, ["chunks", "results", "items"]);
    if (chunkList.length === 0 && un && typeof un === "object") {
      const nestedDoc = (un as Record<string, unknown>).document ?? (un as Record<string, unknown>).doc;
      if (nestedDoc && typeof nestedDoc === "object") {
        chunkList = extractArray(nestedDoc, ["chunks", "results", "items"]);
      }
    }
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

/** Peel wrapper envelopes some OnyxBase deployments put around recall
 *  payloads ({success: true, data: X} / {ok: true, result: X}). An ERROR
 *  body ({success: false | ok: false | error present}) is returned
 *  untouched so the caller classifies it. Without this, an
 *  envelope-wrapped space list parsed as EMPTY — the account looked like
 *  it had no spaces and every save died with "no space available"
 *  (2026-12-08 live incident). */
function unwrapPayload(raw: unknown): unknown {
  let cur: unknown = raw;
  for (let depth = 0; depth < 3; depth++) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return cur;
    const o = cur as Record<string, unknown>;
    if (
      o.success === false ||
      o.ok === false ||
      (o.error !== undefined && o.error !== null && o.error !== false && o.error !== "")
    ) {
      return cur;
    }
    const inner = o.data ?? o.result;
    const isImplicitWrapper =
      !("id" in o) &&
      !("spaces" in o) &&
      !("results" in o) &&
      !("documents" in o) &&
      !("chunks" in o) &&
      inner !== undefined &&
      typeof inner === "object" &&
      inner !== null;
    if (((o.success === true || o.ok === true) && inner !== undefined) || isImplicitWrapper) {
      cur = inner;
      continue;
    }
    return cur;
  }
  return cur;
}

/** Create-space response parsing — tolerant of every plausible shape: the
 *  bare space, {space: …}, an envelope-wrapped space, or a LIST answer
 *  (some deployments answer a create with the space list — pick the one
 *  carrying our name, which also heals a raced duplicate create). */
function parseCreatedSpace(raw: unknown, name: string): RecallSpace | null {
  const un = unwrapPayload(raw);
  const direct = parseSpace(un);
  if (direct) return direct;
  if (un && typeof un === "object" && !Array.isArray(un)) {
    const o = un as Record<string, unknown>;
    const wrapped = parseSpace(o.space ?? o.created ?? o.newSpace);
    if (wrapped) return wrapped;
    for (const key of ["spaces", "results", "items"]) {
      if (Array.isArray(o[key])) {
        for (const item of o[key] as unknown[]) {
          const s = parseSpace(item);
          if (s && s.name.toLowerCase() === name.toLowerCase()) return s;
        }
      }
    }
  }
  return null;
}

function parseChunk(raw: unknown): RecallChunk | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const content =
    typeof o.content === "string"
      ? o.content
      : typeof o.text === "string"
        ? o.text
        : typeof o.chunk_text === "string"
          ? o.chunk_text
          : typeof o.body === "string"
            ? o.body
            : typeof o.preview === "string"
              ? o.preview
              : "";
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
  const r = raw as Record<string, unknown>;
  const doc = r.document ?? r.doc ?? r.created ?? r.ingested ?? r.file ?? raw;
  if (!doc || typeof doc !== "object") return null;
  const o = doc as Record<string, unknown>;
  const id = str(o.id ?? o.document_id ?? o.doc_id ?? o.documentId ?? o.docId);
  if (!id) return null;
  return {
    id,
    name: str(o.name) ?? null,
    filename: str(o.filename) ?? str(o.name),
    size: num(o.size ?? o.bytes),
    chunks: num(o.chunks ?? o.chunkCount ?? o.chunk_count),
    text: str(o.text ?? o.content) ?? null,
    spaceId: str(o.space_id ?? o.spaceId) ?? null,
    updatedAt: str(o.updated_at ?? o.updatedAt) ?? null,
    createdAt: str(o.created_at ?? o.createdAt) ?? null,
  };
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : dflt;
  return Math.min(max, Math.max(min, n));
}
