"use client";

/**
 * `embed` — external website embedding (GenUI PRD §2).
 *
 * Renders a real website inside the GenUI layout via an iframe, with:
 *   - configurable height (default 420) / width ("100%") and an optional
 *     fullscreen grant;
 *   - a loading shimmer until the frame reports onLoad;
 *   - a load watchdog: when the frame never fires onLoad (typical for sites
 *     that refuse framing) OR the site sends `X-Frame-Options: DENY` /
 *     CSP `frame-ancestors` (rendered as a blank/refused frame), the
 *     watchdog swaps to the blocked fallback card with an "Open externally"
 *     button.
 *
 * NO bypass attempts (PRD §9: "Do not attempt to bypass external websites'
 * embedding security restrictions") — if a site refuses framing we say so
 * plainly and hand the user a real link. Sites that ALLOW framing render in
 * place.
 *
 * Props:
 *   - src | url | href | source (URL, required) — must be http(s)
 *   - title | name | label — header label
 *   - height (number, default 420), width (string, default "100%")
 *   - allowFullscreen | fullscreen — grant the fullscreen permission
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { GenUIComponentProps, bool, num, str } from "./helpers";
import { prettyFileName } from "@/lib/genui/media";

/** Seconds to wait for the frame's first load event before offering the
 *  Open-externally fallback. Generous for slow sites; a refused frame
 *  typically fires nothing at all. */
const EMBED_WATCHDOG_S = 8;

export function EmbedBlock({ props, streaming }: GenUIComponentProps) {
  const raw = props.src ?? props.url ?? props.href ?? props.source;
  const title = str(props.title || props.label || props.name);
  const height = Math.min(Math.max(num(props.height, 420), 160), 1200);
  const width = str(props.width, "100%");
  const fullscreen = bool(props.allowFullscreen ?? props.fullscreen);

  // Only http(s) URLs may be embedded — validated here (media.ts gate).
  let src: string | null = null;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const u = new URL(raw.trim());
      if (u.protocol === "http:" || u.protocol === "https:") src = u.toString();
    } catch {
      src = null;
    }
  }

  const [loaded, setLoaded] = React.useState(false);
  const [blocked, setBlocked] = React.useState(false);
  const [checking, setChecking] = React.useState(false);

  // Pre-check framing headers via /api/frame-check so sites with X-Frame-Options
  // or restrictive CSP frame-ancestors surface the clean fallback immediately
  // instead of showing a broken browser error frame (PRD Part C §18).
  React.useEffect(() => {
    if (!src) return;
    let alive = true;
    const ctrl = new AbortController();
    setLoaded(false);
    setBlocked(false);
    setChecking(true);
    fetch(`/api/frame-check?url=${encodeURIComponent(src)}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { ok?: boolean; frameable?: boolean } | null) => {
        if (!alive) return;
        if (data && data.ok === true && data.frameable === false) {
          setBlocked(true);
        }
      })
      .catch(() => {
        /* fallback to iframe + watchdog if frame-check is unavailable */
      })
      .finally(() => {
        if (alive) setChecking(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [src]);

  React.useEffect(() => {
    if (!src || loaded || blocked || checking) return;
    const t = window.setTimeout(() => setBlocked(true), EMBED_WATCHDOG_S * 1000);
    return () => window.clearTimeout(t);
  }, [src, loaded, blocked, checking]);

  if (streaming && !src) {
    return <div className="bg-muted/50 w-full animate-pulse rounded-xl" style={{ height }} />;
  }

  if (!src) {
    return (
      <div className="bg-background my-2 rounded-xl border p-3">
        <div className="text-[13px] font-semibold">Website embed</div>
        <div className="text-destructive/90 mt-2 text-[11px] leading-relaxed">
          No valid http(s) embed URL was provided in this block.
        </div>
      </div>
    );
  }

  const label = title || prettyFileName(src);

  return (
    <div className="bg-background my-2 rounded-xl border p-3">
      <div className="mb-2 flex min-w-0 items-center gap-2">
        <span
          aria-hidden
          className="bg-primary/10 text-primary inline-flex h-7 min-w-7 items-center justify-center rounded-lg px-1.5 text-[10px] font-bold"
        >
          EMBED
        </span>
        <div className="text-muted-foreground min-w-0 flex-1 truncate text-[11px]" title={src}>
          {label}
        </div>
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          className="hover:bg-muted text-muted-foreground hover:text-foreground shrink-0 rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
        >
          Open externally
        </a>
      </div>

      <div className="relative w-full overflow-hidden rounded-lg border">
        {blocked ? (
          <div
            className="flex w-full flex-col items-center justify-center gap-2 bg-muted/30 px-4 text-center"
            style={{ height }}
          >
            <div className="text-[13px] font-semibold">This website cannot be embedded.</div>
            <div className="text-muted-foreground max-w-md text-[11.5px] leading-relaxed">
              {prettyFileName(src)} refuses to be displayed inside another page (a security
              header most large sites send). Onyx will not bypass that — open it in a new tab
              instead.
            </div>
            <a
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              className="bg-primary text-primary-foreground mt-1 rounded-lg px-3 py-1.5 text-[12px] font-medium"
            >
              Open externally ↗
            </a>
          </div>
        ) : (
          <>
            {!loaded && <div className="shimmer absolute inset-0" aria-hidden />}
            <iframe
              src={src}
              title={label}
              onLoad={() => setLoaded(true)}
              allow={fullscreen ? "fullscreen" : undefined}
              className={cn(
                "w-full border-0 bg-white transition-opacity duration-300",
                loaded ? "opacity-100" : "opacity-0",
              )}
              style={{ height, width }}
              loading="lazy"
              referrerPolicy="no-referrer-when-downgrade"
            />
          </>
        )}
      </div>
    </div>
  );
}

export default EmbedBlock;
