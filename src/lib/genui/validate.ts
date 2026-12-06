/**
 * GenUI validation — Zod-like validation without a zod dependency.
 *
 * Walks the node tree and:
 *   - Strips unknown props (each type has an allow-list; unknown keys are dropped)
 *   - Caps depth at 4 (prevents pathologically nested specs from blowing up React)
 *   - Sanitizes URLs in known URL fields (only https://, http://, data:image/)
 *   - Converts unknown types into a fallback `unknown_json` node carrying the
 *     raw payload as `props.__raw` so the renderer can show it in a `<pre>`.
 *
 * All functions are pure and never throw — invalid input degrades to a safe
 * fallback rather than crashing the chat.
 */

import type { GenUINode, GenUISpec } from "./types";

/** Maximum nesting depth for the node tree. */
export const MAX_DEPTH = 4;

/** URL schemes allowed in GenUI specs. `blob:` is included so Onyx-generated
 * files (object URLs) render; the media renderers re-gate everything through
 * lib/genui/media.ts `normalizeMediaUrl` anyway. */
const ALLOWED_URL_SCHEMES = ["https:", "http:", "data:image/", "blob:"];

/** Known URL-bearing prop names per type. Used for URL sanitization.
 * Includes all common aliases the AI might use. */
const URL_PROPS_BY_TYPE: Record<string, string[]> = {
  image: ["src", "url", "href"],
  sources_panel: [],
  card: ["href", "url"],
  agent_card: ["avatar", "avatarUrl", "href", "url"],
  // Media family (GenUI media PRD): one URL gate for the whole family —
  // see lib/genui/media.ts normalizeMediaUrl (also used inside the
  // renderers so an unlisted alias can never smuggle a javascript: URL).
  audio: ["src", "url", "href", "source"],
  video: ["src", "url", "href", "source", "poster", "posterUrl", "thumbnail"],
  file: ["src", "url", "href", "source", "downloadUrl"],
  embed: ["src", "url", "href", "source"],
};

/** Allow-list of string prop names per type. Anything not listed is dropped.
 *
 * These lists include ALL common aliases the AI naturally uses — e.g. `body`
 * AND `description` AND `text` for card content, `src` AND `url` for image
 * source, `variant` AND `tone` AND `color` for callout/badge coloring. This
 * makes the GenUI system forgiving: the AI can use whichever prop name feels
 * natural and the renderer will find it.
 */
const ALLOWED_PROPS_BY_TYPE: Record<string, string[]> = {
  header: ["title", "subtitle", "eyebrow", "level", "text"],
  image: ["src", "url", "alt", "caption", "credit", "href", "width", "height", "meta", "source"],
  image_grid: ["columns", "gap", "count", "images", "items", "children"],
  comparison_table: ["title", "features", "options", "headers", "rows", "columns"],
  code_block: ["language", "code", "filename", "title", "showLineNumbers", "lang"],
  sources_panel: ["title", "sources", "items"],
  card: ["title", "body", "description", "text", "badge", "href", "icon", "url", "children", "footer", "accent", "label"],
  card_grid: ["columns", "gap", "count", "cards", "items", "children"],
  stat: ["label", "value", "delta", "deltaLabel", "trend", "unit"],
  stats_row: ["gap", "columns", "items", "stats", "children"],
  callout: ["variant", "tone", "type", "color", "title", "body", "text", "description", "content"],
  list: ["ordered", "items", "title", "variant"],
  checklist: ["title", "items", "label"],
  timeline: ["title", "events", "items"],
  stepper: ["title", "current", "step", "steps", "activeStep", "active"],
  divider: ["label", "text"],
  columns: ["count", "gap", "columns", "items", "children"],
  tabs: ["title", "tabs", "labels", "items", "content", "children"],
  accordion: ["title", "items", "sections", "content"],
  text_block: ["content", "text", "body", "variant", "title", "type"],
  quote: ["text", "author", "role", "source", "citation"],
  key_value: ["title", "pairs", "rows", "items", "entries"],
  badge: ["text", "label", "variant", "color", "tone"],
  progress: ["label", "value", "max", "variant", "color", "current", "total"],
  sparkline: ["data", "label", "color", "values", "points", "title"],
  suggestion_chips: ["title", "chips", "items", "suggestions"],
  agent_card: ["name", "role", "description", "prompt", "task", "avatar", "avatarUrl", "href", "url", "status", "state", "model", "tasks_done", "accuracy", "tools"],
  terminal_card: ["title", "lines", "prompt", "commands", "output"],
  weather_card: ["location", "city", "temperature", "temp", "unit", "condition", "icon", "high", "low", "humidity", "wind"],
  stock_ticker: ["symbol", "name", "price", "currency", "change", "changePercent", "changePct", "spark", "sparkline", "trend", "change_percent"],
  // Custom component types — allow arbitrary HTML/JSX content. `js` and
  // `css` are SEPARATE script/style payloads the model often emits instead
  // of inlining them into `html` — the renderers assemble them into the
  // iframe document (script wrapped in try/catch so errors surface in-card
  // instead of silently killing the widget).
  custom_html: ["html", "title", "height", "width", "sandbox", "js", "javascript", "script", "css", "style"],
  custom_card: ["title", "html", "body", "description", "icon", "height", "content", "js", "javascript", "script", "css", "style"],
  // Root wrapper — the AI sometimes emits {"type":"root","children":[...]}.
  // Treated as a passthrough: no props, just renders children.
  root: [],
  // ── Media family (GenUI media PRD) ──────────────────────────────────────
  // audio: an <audio> player card. `src` is validated (URL_PROPS_BY_TYPE);
  // mime/size are hints for display; controls are always on.
  audio: ["src", "url", "href", "source", "title", "name", "label", "mime", "mimeType", "mime_type", "size", "bytes", "autoplay", "loop", "description"],
  // video: a <video> player card (native controls: play/pause, seek,
  // volume, fullscreen). `poster` is the poster/thumbnail image URL.
  video: ["src", "url", "href", "source", "title", "name", "label", "poster", "posterUrl", "thumbnail", "thumb", "mime", "mimeType", "mime_type", "size", "bytes", "width", "height", "autoplay", "loop", "muted", "description"],
  // file: universal file preview — PDF renders in a viewer, text/csv/json/md
  // render inline, everything else renders a download card. Never a broken
  // preview for an unsupported format.
  file: ["src", "url", "href", "source", "downloadUrl", "title", "name", "filename", "label", "mime", "mimeType", "mime_type", "size", "bytes", "kind", "type", "description"],
  // embed: external website embedding (iframe) — only for sites that permit
  // it; blocked sites fall back to an "Open externally" card.
  embed: ["src", "url", "href", "source", "title", "name", "label", "height", "width", "allowFullscreen", "fullscreen"],
  unknown_json: ["__raw", "__type"],
};

/**
 * Sanitize a URL: return it unchanged if it uses an allowed scheme, else null.
 * Relative URLs (starting with `/` or `#`) are also allowed — they're same-origin.
 */
export function sanitizeUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  // Relative URLs are safe.
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (ALLOWED_URL_SCHEMES.includes(parsed.protocol)) {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

/** Strip a props object to only the allow-listed keys for the given type. */
function filterProps(
  type: string,
  props: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!props) return undefined;
  const allowed = ALLOWED_PROPS_BY_TYPE[type];
  if (!allowed) {
    // Unknown type — keep nothing (caller wraps in fallback).
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in props) {
      out[key] = props[key];
    }
  }
  // Sanitize URL props.
  const urlProps = URL_PROPS_BY_TYPE[type] ?? [];
  for (const key of urlProps) {
    if (key in out) {
      const safe = sanitizeUrl(out[key]);
      if (safe === null) {
        delete out[key];
      } else {
        out[key] = safe;
      }
    }
  }
  // Return undefined if empty (keeps the node shape tidy).
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate a single node. Strips unknown props, caps depth, sanitizes URLs.
 * Unknown types become a fallback `unknown_json` node carrying the raw spec.
 *
 * `depth` is the current nesting depth (root = 0). Nodes deeper than
 * `MAX_DEPTH` are dropped.
 *
 * STREAMING KEY STABILITY (PRD §14 — GenUI flicker fix): when the AI emits
 * no node `id`, the fallback id is derived from the node's POSITION PATH
 * (depth + sibling index + type), NOT from Math.random(). The streaming
 * pipeline re-parses the partial JSON on every 30ms flush; with random
 * fallback ids every re-parse produced brand-new keys, unmounting and
 * remounting the ENTIRE GenUI tree (and reloading every `custom_html`
 * iframe) dozens of times per second — the "app disappears and reappears"
 * flicker. Position-path ids are stable across re-parses of growing JSON
 * (nodes are appended, existing paths don't move), so React reconciles the
 * same component instances instead of remounting them.
 */
export function validateNode(
  node: GenUINode,
  depth: number = 0,
  index: number = 0,
): GenUINode | null {
  if (!node || typeof node !== "object") return null;
  if (depth > MAX_DEPTH) return null;

  const type = typeof node.type === "string" ? node.type : "unknown";
  const id =
    typeof node.id === "string" && node.id.length > 0
      ? node.id
      : `genui-${depth}-${index}-${type}`;

  // Unknown type → fallback node carrying raw JSON.
  if (!ALLOWED_PROPS_BY_TYPE[type]) {
    const raw = {
      type,
      props: node.props ?? {},
      children: node.children ?? [],
    };
    return {
      id,
      type: "unknown_json",
      props: {
        __type: type,
        __raw: JSON.stringify(raw, null, 2),
      },
      meta: node.meta,
    };
  }

  // Collect props from BOTH `node.props` (proper format) AND top-level keys
  // (flat format the AI naturally emits: {"type":"header","title":"..."}).
  // This is critical — without it, all props are lost when the AI uses flat
  // format, and the renderer receives empty props → nothing renders.
  const RESERVED_KEYS = new Set(["type", "id", "children", "meta", "props"]);
  const flatProps: Record<string, unknown> = {};
  for (const key of Object.keys(node)) {
    if (!RESERVED_KEYS.has(key)) {
      flatProps[key] = (node as unknown as Record<string, unknown>)[key];
    }
  }
  const nestedProps =
    node.props && typeof node.props === "object"
      ? (node.props as Record<string, unknown>)
      : {};
  const mergedProps = { ...flatProps, ...nestedProps };

  const props = filterProps(type, mergedProps);

  // Recursively validate children. The sibling index keeps fallback ids
  // stable across re-parses while the JSON grows (see the doc comment).
  let children: GenUINode[] | undefined;
  if (Array.isArray(node.children) && node.children.length > 0) {
    const validated = node.children
      .map((c, i) => validateNode(c, depth + 1, i))
      .filter((c): c is GenUINode => c !== null);
    if (validated.length > 0) children = validated;
  }

  return {
    id,
    type,
    props,
    children,
    meta: node.meta,
  };
}

/** Validate all nodes in a spec.
 *
 * SPECIAL HANDLING: If a node has type "root", it's a wrapper the AI
 * sometimes emits around the entire spec. We FLATTEN it — replace the
 * root node with its validated children. This ensures root never reaches
 * the renderer (where it would need a Root component).
 */
export function validateSpec(spec: GenUISpec | null): GenUISpec {
  if (!spec || !Array.isArray(spec.nodes)) return { nodes: [] };
  const out: GenUINode[] = [];
  for (const node of spec.nodes) {
    // If the node is a root wrapper, flatten its children
    if (node && typeof node === "object" && node.type === "root") {
      const rootChildren = Array.isArray(node.children) ? node.children : [];
      const validated = rootChildren
        .map((c, i) => validateNode(c, 0, i))
        .filter((c): c is GenUINode => c !== null);
      out.push(...validated);
    } else {
      const validated = validateNode(node, 0, out.length);
      if (validated) out.push(validated);
    }
  }
  return { nodes: out };
}
