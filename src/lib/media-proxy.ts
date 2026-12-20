// ============================================================================
// Client-side media-proxy URL helper.
//
// Remote http(s) images in tool results (image/video search thumbnails,
// markdown images) route through /api/media-proxy so the browser only ever
// loads them SAME-ORIGIN — fixing the three silent killers of search
// thumbnails: CSP `img-src https:` (http:// results), hotlink protection
// (Referer-based 403s), and mixed-content blocking on https deployments.
// See src/app/api/media-proxy/route.ts for the server side.
// ============================================================================

/** True when the src never needs the relay (same-origin / inline payloads). */
function isDirectLoadable(src: string): boolean {
  if (src.startsWith("data:")) return true;
  if (src.startsWith("blob:")) return true;
  if (src.startsWith("/")) return true; // same-origin path (incl. /api/*)
  return false;
}

/**
 * Rewrite a remote image URL to the same-origin media proxy.
 * - data:/blob:/same-origin sources pass through untouched.
 * - Anything http(s) is relayed: `/api/media-proxy?url=<enc>`.
 * - Empty/invalid input returns null (callers render the placeholder).
 */
export function proxiedImageUrl(
  src: string | null | undefined,
  opts?: { referrer?: string },
): string | null {
  if (!src || typeof src !== "string") return null;
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (isDirectLoadable(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    const params = new URLSearchParams({ url: trimmed });
    if (opts?.referrer) params.set("ref", opts.referrer);
    return `/api/media-proxy?${params.toString()}`;
  }
  // Not http(s) and not directly loadable — hand it back for direct <img>
  // rendering; if it still fails the onError fallback handles it.
  return trimmed;
}
