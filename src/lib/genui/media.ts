/**
 * GenUI shared media utilities — URL safety + media-kind detection.
 *
 * One place for every media-bearing renderer (image / audio / video / file /
 * embed) so the whole family behaves identically:
 *   - `normalizeMediaUrl` — the single URL gate (PRD §9 security): only
 *     http(s), same-origin relative paths and blob: URLs pass. javascript:,
 *     vbscript:, data: (outside data:image/) and every other scheme are
 *     rejected BEFORE they reach a DOM attribute.
 *   - `detectMediaKind` — extension + optional MIME hint → a media kind the
 *     renderers switch on. Never throws on junk input.
 *
 * Pure functions — safe for unit tests and server-side import.
 */

/** Media kinds the unified media layer knows how to render. */
export type MediaKind =
  | "image"
  | "audio"
  | "video"
  | "pdf"
  | "text"
  | "json"
  | "csv"
  | "markdown"
  | "html"
  | "unknown";

/** URL schemes a media src may use. Everything else is unsafe (or
 *  scheme-relative smuggling). data: is restricted to data:image/ (an SVG or
 *  PNG inline is fine; data:text/html would execute script). */
const SAFE_MEDIA_PROTOCOLS = new Set(["http:", "https:", "blob:"]);

/**
 * The single URL gate for all media renderers. Returns the cleaned URL or
 * `null` when the URL is missing, unparsable or uses a disallowed scheme.
 * Relative same-origin URLs (`/files/...`, `#`) are allowed.
 */
export function normalizeMediaUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return trimmed;
  if (/^data:image\//i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_MEDIA_PROTOCOLS.has(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Extension → kind lookup (lowercased, no dot). */
const EXT_KIND: Record<string, MediaKind> = {
  // images
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
  svg: "image",
  avif: "image",
  bmp: "image",
  ico: "image",
  // audio
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  oga: "audio",
  m4a: "audio",
  aac: "audio",
  flac: "audio",
  opus: "audio",
  // video
  mp4: "video",
  m4v: "video",
  webm: "video",
  mov: "video",
  ogv: "video",
  // documents
  pdf: "pdf",
  txt: "text",
  log: "text",
  text: "text",
  json: "json",
  jsonl: "json",
  ndjson: "json",
  csv: "csv",
  tsv: "csv",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  html: "html",
  htm: "html",
};

/** MIME → kind (used when the model provides an explicit content type —
 *  more reliable than the extension when the URL has none). */
const MIME_KIND: Record<string, MediaKind> = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "image/svg+xml": "image",
  "image/avif": "image",
  "image/bmp": "image",
  "image/x-icon": "image",
  "audio/mpeg": "audio",
  "audio/mp3": "audio",
  "audio/wav": "audio",
  "audio/x-wav": "audio",
  "audio/wave": "audio",
  "audio/ogg": "audio",
  "audio/vorbis": "audio",
  "audio/mp4": "audio",
  "audio/x-m4a": "audio",
  "audio/aac": "audio",
  "audio/flac": "audio",
  "audio/opus": "audio",
  "video/mp4": "video",
  "video/webm": "video",
  "video/ogg": "video",
  "video/quicktime": "video",
  "video/x-matroska": "video",
  "application/pdf": "pdf",
  "text/plain": "text",
  "application/json": "json",
  "text/csv": "csv",
  "text/markdown": "markdown",
  "text/html": "html",
};

/**
 * Detect the media kind of a URL. The MIME hint (when the AI provided one,
 * e.g. from an upload's content type) wins; otherwise the file extension
 * decides; otherwise `unknown` (renderers fall back to a download card).
 */
export function detectMediaKind(
  url: string,
  mimeHint?: unknown,
): MediaKind {
  const mime =
    typeof mimeHint === "string" ? mimeHint.trim().toLowerCase() : "";
  if (mime && MIME_KIND[mime]) return MIME_KIND[mime]!;
  // Strip any query/fragment before reading the extension so
  // "song.mp3?token=abc" still resolves to audio.
  let path = url;
  try {
    path = new URL(url, "https://x.invalid").pathname;
  } catch {
    /* keep the raw string */
  }
  const dot = path.lastIndexOf(".");
  if (dot === -1) return "unknown";
  const ext = path.slice(dot + 1).toLowerCase();
  return EXT_KIND[ext] ?? "unknown";
}

/**
 * A display filename for a URL — the last path segment (query/fragment
 * stripped), decoded; falls back to the full URL when there is no segment.
 */
export function prettyFileName(url: string): string {
  try {
    const u = new URL(url, "https://x.invalid");
    const last = u.pathname.split("/").filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
  } catch {
    /* fall through */
  }
  return url.split("?")[0]!.split("#")[0]!.split("/").pop() || url;
}

/** Human byte size ("1.4 MB"); empty string when unknown. */
export function formatBytes(bytes: unknown): string {
  const n =
    typeof bytes === "number"
      ? bytes
      : typeof bytes === "string" && /^\d+$/.test(bytes)
        ? Number(bytes)
        : NaN;
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
