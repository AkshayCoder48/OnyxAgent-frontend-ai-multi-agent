"use client";

/**
 * `file` — universal file preview card (GenUI media PRD §3 "Other files").
 *
 * Type-aware by `detectMediaKind` (extension + optional MIME hint):
 *   - `pdf`      → in-card browser PDF viewer (iframe), with a viewer-unfit
 *                  fallback (some servers send `Content-Disposition:
 *                  attachment` and refuse to render — the iframe shows
 *                  nothing; the load watchdog then swaps to the file card).
 *   - `text` / `json` / `csv` / `markdown` / `html` → same-origin and blob:
 *                  sources are fetched and rendered in a scrollable code
 *                  viewer; cross-origin URLs render in an iframe (the
 *                  browser fetches them; a failed load swaps to the card).
 *   - everything else (zip, docx, exe …) → the download card — never a
 *                  broken preview.
 *
 * Every src passes `normalizeMediaUrl` (media.ts); every path ends in either
 * a working preview or the shared file card with Open / Download actions.
 */

import * as React from "react";
import { GenUIComponentProps, num, str } from "./helpers";
import { detectMediaKind, normalizeMediaUrl } from "@/lib/genui/media";
import {
  MediaErrorCard,
  MediaTitleBar,
  mediaMeta,
  useMediaSrc,
} from "./media-shared";

/** Seconds we wait for an iframe viewer to fire onLoad before assuming the
 *  server refuses to render inline (attachment disposition / auth wall). */
const VIEWER_WATCHDOG_S = 8;

export function FilePreview({ props, streaming }: GenUIComponentProps) {
  const { src } = useMediaSrc(props);
  const title = str(props.title || props.label);
  const kindHint = str(props.kind || props.type || props.mime || props.mimeType);
  const maxHeight = num(props.height, 360);

  const kind = src ? detectMediaKind(src, kindHint) : "unknown";
  const meta = src ? mediaMeta(props, src) : { name: title || "File", size: "" };
  const name = title || meta.name;

  const [inlineText, setInlineText] = React.useState<string | null>(null);
  const [viewerFailed, setViewerFailed] = React.useState(false);
  const [viewerReady, setViewerReady] = React.useState(false);

  // Is the source fetchable same-origin (or a blob:)? Only then can we
  // safely inline text content; cross-origin fetches would fail CORS.
  const fetchable = React.useMemo(() => {
    if (!src) return false;
    if (src.startsWith("blob:") || src.startsWith("/")) return true;
    try {
      return new URL(src, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  }, [src]);

  const textLike =
    kind === "text" || kind === "json" || kind === "csv" || kind === "markdown" || kind === "html";

  // Text-ish + fetchable → fetch and render inline (best fidelity).
  React.useEffect(() => {
    if (!src || !textLike || !fetchable) return;
    let alive = true;
    const ctrl = new AbortController();
    fetch(src, { signal: ctrl.signal })
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.text();
      })
      .then((t) => {
        if (alive) setInlineText(t.length > 200_000 ? t.slice(0, 200_000) + "\n… (truncated)" : t);
      })
      .catch(() => {
        /* the iframe viewer below is the next try; the card is the last */
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [src, textLike, fetchable]);

  // Viewer watchdog: if an iframe viewer never reports load, swap to card.
  React.useEffect(() => {
    if (!src || viewerReady || viewerFailed || inlineText !== null) return;
    if (kind !== "pdf" && !(textLike && !fetchable)) return;
    const t = window.setTimeout(() => setViewerFailed(true), VIEWER_WATCHDOG_S * 1000);
    return () => window.clearTimeout(t);
  }, [src, kind, textLike, fetchable, viewerReady, viewerFailed, inlineText]);

  if (streaming && !src) {
    return <div className="bg-muted/50 h-24 w-full animate-pulse rounded-xl" />;
  }

  if (!src) {
    return (
      <MediaErrorCard
        kind="unknown"
        name={name}
        src={null}
        reason="No file URL was provided in this block."
      />
    );
  }

  const body = (() => {
    // 1. Text fetched same-origin → render inline in a code viewer.
    if (textLike && inlineText !== null) {
      return (
        <pre className="scrollbar-thin bg-muted/40 max-h-96 overflow-auto rounded-lg p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-all">
          {inlineText}
        </pre>
      );
    }

    // 2. PDF, or text-like cross-origin (browser renders it in the frame) —
    //    unless the watchdog already flagged the viewer as unfit.
    if ((kind === "pdf" || (textLike && !fetchable)) && !viewerFailed) {
      return (
        <div className="relative">
          {!viewerReady && <div className="shimmer absolute inset-0 rounded-lg" aria-hidden />}
          <iframe
            src={src}
            title={name}
            onLoad={() => setViewerReady(true)}
            className="w-full rounded-lg border-0 bg-white"
            style={{ height: `${Math.min(Math.max(maxHeight, 200), 720)}px` }}
            loading="lazy"
          />
        </div>
      );
    }

    // 3. Everything else → the download card (never a broken preview).
    return (
      <div className="text-muted-foreground px-1 py-2 text-[11.5px] leading-relaxed">
        {kind === "unknown"
          ? "This format can't be previewed in chat. Use Download to save it, or Open to view it in a browser."
          : "Inline preview isn't available for this file (the server may refuse embedding or require authentication). Use Open or Download instead."}
      </div>
    );
  })();

  return (
    <div className="bg-background my-2 rounded-xl border p-3">
      <MediaTitleBar
        kind={kind}
        name={name}
        size={meta.size || undefined}
        src={src}
      />
      <div className="mt-2.5">{body}</div>
    </div>
  );
}

export default FilePreview;
