/**
 * SVG markup sanitizer — powers the custom streaming cursor (user
 * directive 2026-12-20: "add settings to choose … custom svg cursor").
 *
 * The user pastes ARBITRARY SVG markup in Settings → Appearance, and that
 * markup is later injected at the streaming text tail via
 * `dangerouslySetInnerHTML`. Untrusted markup must never reach the DOM
 * raw: `sanitizeSvgMarkup` REBUILDS the tree with a strict allowlist —
 * only known shape/gradient/animation elements survive, and every
 * attribute that could execute something (on*, href with a non-local
 * target, style with url() payloads) is dropped.
 *
 * Returns the serialized clean `<svg>…</svg>` markup, or null when the
 * input is not a parseable SVG (wrong root, empty, oversized). Callers
 * render nothing on null.
 */

/** Hard cap on accepted markup — a cursor is small; huge payloads are junk. */
const MAX_INPUT_LENGTH = 20_000;
/** Hard cap on nodes kept — pathological nesting is junk, not art. */
const MAX_NODES = 500;

/**
 * Allowed elements (all LOWERCASE — the lookup lowercases the tag name;
 * camelCase SVG names like linearGradient must be listed lowercased or
 * they never match). Shapes, structure, gradients, and SMIL animation —
 * everything else (script, foreignObject, image, use, text with external
 * fonts, …) is stripped together with its subtree.
 */
const ALLOWED_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "title",
  "desc",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "lineargradient",
  "radialgradient",
  "stop",
  "animate",
  "animatetransform",
]);

/**
 * Attributes that may carry a payload: anything starting with `on` (event
 * handlers), `href`/`xlink:href` pointing outside the fragment (e.g.
 * `javascript:` URLs), and `style` (url() exfiltration vectors). Local
 * fragment references (`#gradient`) are fine.
 */
function isAllowedAttribute(name: string, value: string): boolean {
  const n = name.toLowerCase();
  if (n.startsWith("on")) return false;
  if (n === "href" || n === "xlink:href") return value.trim().startsWith("#");
  if (n === "style") {
    // Allow innocuous declarations only — no url(...), no expression(),
    // no behavior/-moz-binding (legacy script vectors).
    return !/url\(|expression\(|behavior\s*:|binding\s*:/i.test(value);
  }
  return true;
}

/** Recursively clone a node keeping only allowlisted elements/attributes. */
function cleanNode(
  node: Element,
  out: { count: number },
): Element | null {
  if (out.count > MAX_NODES) return null;
  // Allowlist lookup on the LOWERCASED tag (case-insensitive), but create
  // the clean element with the ORIGINAL tagName — SVG is case-sensitive
  // and camelCase names (linearGradient, animateTransform) must survive.
  const tag = node.tagName.toLowerCase();
  if (!ALLOWED_TAGS.has(tag)) return null;
  out.count++;
  const clean = node.ownerDocument.createElementNS(
    "http://www.w3.org/2000/svg",
    node.tagName,
  );
  for (const attr of Array.from(node.attributes)) {
    if (isAllowedAttribute(attr.name, attr.value)) {
      clean.setAttribute(attr.name, attr.value);
    }
  }
  for (const child of Array.from(node.children)) {
    const cleaned = cleanNode(child, out);
    if (cleaned) clean.appendChild(cleaned);
  }
  return clean;
}

/**
 * Sanitize raw SVG markup. Returns safe serialized markup, or null when
 * the input is missing / too large / not an <svg> document / too many
 * nodes.
 */
export function sanitizeSvgMarkup(raw: string): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  if (raw.length > MAX_INPUT_LENGTH) return null;

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(raw, "image/svg+xml");
  } catch {
    return null;
  }
  // A parse failure yields a <parsererror> document — reject it.
  if (doc.querySelector("parsererror")) return null;

  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") return null;

  const cleaned = cleanNode(root, { count: 0 });
  if (!cleaned) return null;

  const serialized = new XMLSerializer().serializeToString(cleaned);
  return serialized.trim() || null;
}
