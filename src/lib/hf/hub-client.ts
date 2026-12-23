"use client";

/**
 * Hugging Face Hub REST client (browser-side).
 *
 * The durable filesystem persistence backend (Workspace Persistence PRD §5):
 * workspace snapshots live as content-addressed blobs + per-snapshot
 * manifests + an active-pointer record inside ONE private dataset repo in
 * the user's own Hugging Face account (BYOK token from the encrypted vault).
 *
 * SECURITY MODEL (same rules as the OnyxBase KV client):
 *   - The token is resolved at execution time from the vault, used in the
 *     `Authorization: Bearer` header, and NEVER written to localStorage,
 *     never sent through the E2B sandbox, the LLM surface, or logs.
 *   - Hugging Face serves permissive CORS on its API + resolve endpoints
 *     (the official huggingface.js library works in browsers against the
 *     same endpoints), so calls go browser-direct — no proxy hop.
 *
 * Endpoints used (verified against the Hub REST API):
 *   GET  /api/whoami-v2                       → account identity ("Test connection")
 *   GET  /api/datasets/{repo}                 → repo exists? (404 = missing)
 *   POST /api/repos/create                    → create the private dataset
 *   POST /api/datasets/{repo}/commit/main     → NDJSON multi-file commit
 *   GET  /datasets/{repo}/resolve/main/{path} → file content (CDN-backed)
 *   HEAD /datasets/{repo}/resolve/main/{path} → existence check
 */

export const HF_API_BASE = "https://huggingface.co";

/** Per-request hard timeout. A stalled connection must FAIL into the retry
 *  path — never hang a push worker forever (same lesson as the OnyxBase
 *  2026-09-11 incident). */
const REQUEST_TIMEOUT_MS = 60_000;
/** Commits move real payload — give them a longer timeout. */
const COMMIT_TIMEOUT_MS = 300_000;
/** Bounded retries: one retry pass for transient (429/5xx/network) states. */
const MAX_ATTEMPTS = 3;

export class HfHubError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "HfHubError";
    this.status = status;
  }
}

/**
 * STRUCTURED COMMIT/PREUPLOAD FAILURE (PRD "Fix Hugging Face Snapshot Push
 * Failures", 2026-12-23): the Hub's ACTUAL error payload, parsed — never a
 * speculative paraphrase. The push result (and through it the AI) receives
 * status + body + code + the rejected object, so a 400 is diagnosed from
 * data, not vibes.
 */
export class HfCommitError extends HfHubError {
  /** The Hub's `error` field (or the first parseable message in the body). */
  hubError?: string;
  /** The Hub's `errorType` / `type` field, when present. */
  errorType?: string;
  /** The path the Hub named as rejected (parsed from Entry '…' messages). */
  rejectedPath?: string;
  /** Which upload stage failed. */
  stage: "preupload" | "commit";
  /** Raw response body, truncated (evidence — "uploadStage" context). */
  rawBody?: string;
  constructor(message: string, status: number | undefined, detail: {
    hubError?: string;
    errorType?: string;
    rejectedPath?: string;
    stage: "preupload" | "commit";
    rawBody?: string;
  }) {
    super(message, status);
    this.name = "HfCommitError";
    this.stage = detail.stage;
    this.hubError = detail.hubError;
    this.errorType = detail.errorType;
    this.rejectedPath = detail.rejectedPath;
    this.rawBody = detail.rawBody;
  }
}

/** Parse a Hub error response body into structured fields. Tolerates JSON,
 * NDJSON error lines, and plain text — every field is best-effort. */
export function parseHfErrorBody(
  body: string,
  status?: number,
): { hubError?: string; errorType?: string; rejectedPath?: string; rawBody?: string } {
  const truncated = body.length > 2048 ? `${body.slice(0, 2048)}…` : body;
  const out: { hubError?: string; errorType?: string; rejectedPath?: string; rawBody?: string } = {
    rawBody: truncated || undefined,
  };
  if (!body) return out;
  // Try JSON first — {"error": "…", "errorType": "…"}
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string") out.hubError = parsed.error;
      const et = parsed.errorType ?? parsed.type;
      if (typeof et === "string") out.errorType = et;
      if (typeof parsed.path === "string") out.rejectedPath = parsed.path;
    }
  } catch {
    // NDJSON error line? Take the first parseable line.
    for (const line of body.split("\n").slice(0, 8)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const parsed = JSON.parse(t) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          const err = parsed.error ?? (parsed as { message?: unknown }).message;
          if (typeof err === "string" && !out.hubError) out.hubError = err;
          const et = parsed.errorType ?? parsed.type;
          if (typeof et === "string" && !out.errorType) out.errorType = et;
        }
      } catch {
        /* not JSON — keep scanning */
      }
    }
  }
  // Path extraction from common Hub message shapes ("Entry 'blobs/37/…' …").
  if (!out.rejectedPath) {
    const m = /Entry\s+'([^']+)'/i.exec(out.hubError ?? body);
    if (m?.[1]) out.rejectedPath = m[1];
  }
  return out;
}

/** Human-readable one-liner with ALL parsed structure (PRD §5 — the agent
 * sees the actual response data, never a flattened guess). */
export function describeHfCommitError(err: HfCommitError): string {
  const parts: string[] = [`HTTP ${err.status ?? "?"} ${err.stage} failure`];
  if (err.errorType) parts.push(`errorType=${err.errorType}`);
  if (err.rejectedPath) parts.push(`rejected=${err.rejectedPath}`);
  if (err.hubError) parts.push(`hub message: ${err.hubError.slice(0, 300)}`);
  if (!err.hubError && err.rawBody) parts.push(`raw body: ${err.rawBody.slice(0, 200)}`);
  return parts.join(" · ");
}

export type HfCommitEncoding = "base64" | "utf-8";

/** One record in a commit: an inline file (git path), OR an LFS/XET
 * reference for a blob that was uploaded out-of-band (or already exists
 * remotely) — the Hub's `lfsFile` entry shape (path + oid + size).
 * (PRD-B §3/§4: binary blobs committed through the mechanism the Hub
 * itself selected for that path.) */
export type HfCommitRecord =
  | { kind?: "file"; path: string; content: string; encoding: HfCommitEncoding }
  | { kind: "lfsFile"; path: string; oid: string; size: number; algo?: "sha256" };

/** One row of the preupload probe's answer: the Hub's chosen mechanism for
 *  that path. Fields are best-effort (the Hub may add/remove some). */
export interface PreuploadResult {
  path: string;
  /** "regular" = inline git-path content · "lfs" = the LFS/XET bridge. */
  uploadMode?: "regular" | "lfs" | "xet" | string;
  /** The content hash the Hub expects (sha256 of the bytes). */
  oid?: string;
  size?: number;
  /** Presigned upload URL for LFS-mode files that need out-of-band upload. */
  presignedUploadUrl?: string;
  /** How to send bytes to the presigned URL ("PUT" | "POST"). */
  presignedUploadMode?: string;
  [k: string]: unknown;
}

export interface HfCommitResult {
  /** The commit OID returned by the Hub (proof of durable storage). */
  oid: string;
}

export interface HfWhoami {
  name: string;
  type: string;
  [k: string]: unknown;
}

export interface HfRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class HfHubClient {
  private readonly token: string;
  readonly repoId: string;

  constructor(token: string, repoId: string) {
    this.token = token;
    this.repoId = repoId;
  }

  /** Canonical resolve URL for a repo path (used for downloads/HEADs). */
  resolveUrl(path: string): string {
    return `${HF_API_BASE}/datasets/${this.repoId}/resolve/main/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
  }

  // ── Low-level request helper ─────────────────────────────────────────

  private async request(
    method: "GET" | "POST" | "HEAD",
    url: string,
    body: string | null,
    opts: HfRequestOptions & { accept?: string },
  ): Promise<Response> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
      const onOuterAbort = () => ctrl.abort();
      opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
      try {
        const res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            ...(body !== null ? { "Content-Type": "application/x-ndjson" } : {}),
            ...(opts.accept ? { Accept: opts.accept } : {}),
          },
          body: body ?? undefined,
          signal: ctrl.signal,
        });
        if (res.status === 401 || res.status === 403) {
          throw new HfHubError(
            "Hugging Face rejected the token (401/403). Re-save a write-enabled token in Settings → API Keys.",
            res.status,
          );
        }
        // Retry ONLY on 429/5xx — a 4xx (except 401/403 above) is a real
        // error that will not heal with retries.
        if ((res.status === 429 || res.status >= 500) && attempt < MAX_ATTEMPTS - 1) {
          const ra = Number(res.headers.get("retry-after"));
          const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : (attempt + 1) * 1500;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        return res;
      } catch (e) {
        lastErr = e;
        // Abort from the CALLER (user stop) must not be retried.
        if (opts.signal?.aborted) throw e;
        if (e instanceof HfHubError) throw e;
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, (attempt + 1) * 1500));
          continue;
        }
      } finally {
        clearTimeout(timeout);
        opts.signal?.removeEventListener("abort", onOuterAbort);
      }
    }
    throw new HfHubError(
      lastErr instanceof Error ? `Hugging Face request failed: ${lastErr.message}` : "Hugging Face request failed",
    );
  }

  // ── Account / repo management ─────────────────────────────────────────

  async whoami(opts?: HfRequestOptions): Promise<HfWhoami> {
    const res = await this.request("GET", `${HF_API_BASE}/api/whoami-v2`, null, opts ?? {});
    if (!res.ok) throw new HfHubError(`whoami failed (${res.status})`, res.status);
    const data = (await res.json()) as HfWhoami;
    if (!data?.name) throw new HfHubError("whoami returned no account name — token invalid?");
    return data;
  }

  async repoExists(opts?: HfRequestOptions): Promise<boolean> {
    const res = await this.request("GET", `${HF_API_BASE}/api/datasets/${this.repoId}`, null, opts ?? {});
    if (res.ok) return true;
    if (res.status === 404) return false;
    throw new HfHubError(`Could not check repo ${this.repoId} (${res.status})`, res.status);
  }

  /** Create the private dataset repo when it does not exist yet.
   *  `name` = repo name WITHOUT the namespace (e.g. "onyxagent-workspace");
   *  the namespace is always the token owner's username. Returns the full
   *  repo id. Idempotent: an existing repo (409) is success. */
  async ensureRepo(name: string, opts?: HfRequestOptions): Promise<string> {
    if (await this.repoExists(opts)) return this.repoId;
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${HF_API_BASE}/api/repos/create`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ type: "dataset", name, private: true }),
        signal: opts?.signal ?? ctrl.signal,
      });
      if (res.ok) return this.repoId;
      if (res.status === 409) return this.repoId; // already exists
      const text = await res.text().catch(() => "");
      throw new HfHubError(
        `Could not create dataset repo ${this.repoId} (${res.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
        res.status,
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  // ── Commits ──────────────────────────────────────────────────────────

  /**
   * MECHANISM DETECTION (PRD-B §4): the Hub's own preupload probe. For a
   * list of {path, size, sample} it answers per file with the upload mode
   * the Hub will accept — "regular" (inline NDJSON commit content) or
   * "lfs" (the large-file / binary bridge, including XET-backed repos).
   * We do NOT set supportsXetUploadMode (the XET chunk protocol is not
   * implemented browser-side); XET repos answer "lfs" + a sha256 oid we
   * can satisfy by referencing an existing remote object (or uploading to
   * a presigned URL when the Hub provides one).
   */
  async preupload(
    files: Array<{ path: string; size: number; sample: string }>,
    opts?: HfRequestOptions,
  ): Promise<Array<PreuploadResult>> {
    const out: PreuploadResult[] = [];
    // 500 files per probe (API cap is 1000 — stay well under).
    for (let i = 0; i < files.length; i += 500) {
      const batch = files.slice(i, i + 500);
      const res = await this.request(
        "POST",
        `${HF_API_BASE}/api/datasets/${this.repoId}/preupload/main`,
        JSON.stringify({ files: batch }),
        { timeoutMs: REQUEST_TIMEOUT_MS, signal: opts?.signal },
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const parsed = parseHfErrorBody(text, res.status);
        throw new HfCommitError(
          `Preupload probe failed (${res.status})${parsed.hubError ? `: ${parsed.hubError.slice(0, 200)}` : ""}`,
          res.status,
          { ...parsed, stage: "preupload" },
        );
      }
      const rows = (await res.json().catch(() => [])) as PreuploadResult[];
      if (Array.isArray(rows)) out.push(...rows);
    }
    return out;
  }

  /**
   * Multi-file commit via the Hub NDJSON API. The Hub processes the whole
   * commit atomically: either every record lands or none do — this is what
   * makes the final (manifest + pointer + checkpoints) commit an atomic
   * snapshot activation. `lfsFile` records reference blobs the Hub told us
   * (via preupload) belong on the LFS/XET path — committed by oid+size.
   * A non-OK response throws HfCommitError carrying the STRUCTURED body
   * (status, error, errorType, rejected path) so failures are diagnosed
   * from the actual response, never guessed.
   */
  async commit(
    files: HfCommitRecord[],
    opts: { summary: string; description?: string } & HfRequestOptions,
  ): Promise<HfCommitResult> {
    const lines: string[] = [
      JSON.stringify({
        key: "header",
        value: { summary: opts.summary, ...(opts.description ? { description: opts.description } : {}) },
      }),
    ];
    for (const f of files) {
      if (f.kind === "lfsFile") {
        lines.push(
          JSON.stringify({
            key: "lfsFile",
            value: { path: f.path, oid: f.oid, algo: f.algo ?? "sha256", size: f.size },
          }),
        );
      } else {
        lines.push(
          JSON.stringify({
            key: "file",
            value: { path: f.path, content: f.content, encoding: f.encoding },
          }),
        );
      }
    }
    const res = await this.request(
      "POST",
      `${HF_API_BASE}/api/datasets/${this.repoId}/commit/main`,
      lines.join("\n"),
      { timeoutMs: COMMIT_TIMEOUT_MS, signal: opts.signal },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const parsed = parseHfErrorBody(text, res.status);
      const hint =
        res.status === 400
          ? " A 400 means the Hub rejected the commit payload itself (bad reference, size over the git-path limit, or an LFS/XET-path conflict for a listed path) — the parsed fields above name the actual cause."
          : "";
      throw new HfCommitError(
        `Commit failed (HTTP ${res.status})${parsed.hubError ? `: ${parsed.hubError.slice(0, 300)}` : parsed.rawBody ? `: ${parsed.rawBody.slice(0, 200)}` : ""}${hint}`,
        res.status,
        { ...parsed, stage: "commit" },
      );
    }
    const data = (await res.json().catch(() => ({}))) as { oid?: string };
    return { oid: data.oid ?? "" };
  }

  /** Delete repo paths in one commit (snapshot removal / GC). */
  async deletePaths(paths: string[], opts: { summary: string } & HfRequestOptions): Promise<HfCommitResult> {
    const lines: string[] = [
      JSON.stringify({ key: "header", value: { summary: opts.summary } }),
      ...paths.map((p) => JSON.stringify({ key: "deleted", value: { path: p } })),
    ];
    const res = await this.request(
      "POST",
      `${HF_API_BASE}/api/datasets/${this.repoId}/commit/main`,
      lines.join("\n"),
      { timeoutMs: COMMIT_TIMEOUT_MS, signal: opts.signal },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new HfHubError(`Delete commit failed (${res.status})${text ? `: ${text.slice(0, 200)}` : ""}`, res.status);
    }
    const data = (await res.json().catch(() => ({}))) as { oid?: string };
    return { oid: data.oid ?? "" };
  }

  // ── Reads ─────────────────────────────────────────────────────────────

  /** Fetch + parse a JSON record; null when it does not exist yet (404). */
  async getJson<T>(path: string, opts?: HfRequestOptions): Promise<T | null> {
    const res = await this.request("GET", this.resolveUrl(path), null, opts ?? {});
    if (res.status === 404) return null;
    if (!res.ok) throw new HfHubError(`Could not read ${path} (${res.status})`, res.status);
    try {
      return (await res.json()) as T;
    } catch {
      throw new HfHubError(`Corrupt JSON at ${path}`);
    }
  }

  /** Fetch raw bytes; null when the path does not exist (404). */
  async getBytes(path: string, opts?: HfRequestOptions): Promise<Uint8Array | null> {
    const res = await this.request("GET", this.resolveUrl(path), null, opts ?? {});
    if (res.status === 404) return null;
    if (!res.ok) throw new HfHubError(`Could not download ${path} (${res.status})`, res.status);
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  /** Existence check without downloading content (blob verification). */
  async exists(path: string, opts?: HfRequestOptions): Promise<boolean> {
    const res = await this.request("HEAD", this.resolveUrl(path), null, opts ?? {});
    if (res.ok) return true;
    if (res.status === 404) return false;
    throw new HfHubError(`HEAD ${path} failed (${res.status})`, res.status);
  }

  // ── Tree listing ─────────────────────────────────────────────────────

  /**
   * List repo paths under a prefix (the Hub tree API). Cursor-paginated
   * via the Link header; `recursive` walks subtrees in one call. Used by
   * the v2-layout reader to enumerate `workspaces/<key>/snapshots/*`
   * without downloading any blobs.
   */
  async listTree(
    prefix: string,
    opts?: HfRequestOptions & { recursive?: boolean },
  ): Promise<HfTreeEntry[]> {
    const out: HfTreeEntry[] = [];
    let url: string | null = `${HF_API_BASE}/api/datasets/${this.repoId}/tree/main/${prefix
      .split("/")
      .map(encodeURIComponent)
      .join("/")}${opts?.recursive ? "?recursive=true" : ""}`;
    // Follow cursor pages (Link: <url>; rel="next") — bounded at 50 pages
    // (50,000 entries) as a runaway guard. The bound is logged LOUDLY when
    // it truncates: a silently-truncated listing makes push verification
    // see blobs as "missing" and fail the push (2026-12-21 bug-hunt).
    let truncated = false;
    for (let page = 0; url && page < 50; page++) {
      const res = await this.request("GET", url, null, opts ?? {});
      if (res.status === 404) return out; // prefix absent — empty, not an error
      if (!res.ok) throw new HfHubError(`Tree listing failed (${res.status})`, res.status);
      const entries = (await res.json().catch(() => [])) as HfTreeEntry[];
      if (!Array.isArray(entries)) break;
      out.push(...entries);
      const link = res.headers.get("link") ?? res.headers.get("Link");
      url = parseNextLink(link);
      if (url && page === 49) truncated = true;
    }
    if (truncated) {
      console.warn(
        `[hf] listTree('${prefix}') truncated at the 50-page runaway guard — listings beyond ~50k entries are INCOMPLETE; push verification may see blobs as missing.`,
      );
    }
    return out;
  }
}

export interface HfTreeEntry {
  type: "file" | "directory";
  path: string;
  size?: number;
  oid?: string;
  lfs?: { oid?: string; size?: number };
}

/** Extract the rel="next" cursor URL from a Link header, if present. */
function parseNextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part.trim());
    if (m?.[1]) return m[1];
  }
  return null;
}

/** Default dataset repo name (without namespace) for workspace snapshots. */
export const HF_DEFAULT_REPO_NAME = "onyxagent-workspace";

/**
 * LEGACY repo name — the deployed OnyxAgent engine (workspace-backup.ts,
 * "blobs-v2" layout) writes its snapshots to `<user>/onyx-agent-workspaces`
 * (plural). resolution probes it first so a returning user's EXISTING
 * snapshots show up instead of a fresh empty repo (user report 2026-12-19:
 * "showing 0 snapshot even i have 6 snapshot").
 */
export const HF_LEGACY_REPO_NAME = "onyx-agent-workspaces";
