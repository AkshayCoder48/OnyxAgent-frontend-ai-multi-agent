"use client";

/**
 * Shared chrome for the GenUI media family (audio / video / file / embed).
 *
 * One shared shell (PRD §8 — a unified rendering layer, not four divergent
 * card styles): title bar with a kind icon, filename, size chip, and
 * Open / Download actions. Every media renderer composes these pieces so
 * the family looks and behaves identically, and every src flows through
 * `normalizeMediaUrl` (media.ts) — one URL gate for the whole family.
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import {
  formatBytes,
  normalizeMediaUrl,
  prettyFileName,
} from "@/lib/genui/media";

/** Small inline kind glyph (no icon dependency — works everywhere). */
export function KindGlyph({ kind }: { kind: string }) {
  const label: Record<string, string> = {
    audio: "♪",
    video: "▶",
    pdf: "PDF",
    text: "TXT",
    json: "{ }",
    csv: "CSV",
    markdown: "MD",
    html: "</>",
    image: "▣",
    unknown: "FILE",
  };
  return (
    <span
      aria-hidden
      className="bg-primary/10 text-primary inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-lg px-1.5 text-[10px] font-bold tracking-wide"
    >
      {label[kind] ?? "FILE"}
    </span>
  );
}

/** The title bar: glyph + name + optional size chip + actions. */
export function MediaTitleBar({
  kind,
  name,
  size,
  src,
  extra,
}: {
  kind: string;
  name?: string;
  size?: string;
  src?: string | null;
  extra?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <KindGlyph kind={kind} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold">{name}</div>
        {size ? (
          <div className="text-muted-foreground text-[11px]">{size}</div>
        ) : null}
      </div>
      {extra}
      {src ? (
        <div className="flex shrink-0 items-center gap-1">
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:bg-muted text-muted-foreground hover:text-foreground rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
          >
            Open
          </a>
          <a
            href={src}
            download={name || undefined}
            className="hover:bg-muted text-muted-foreground hover:text-foreground rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
          >
            Download
          </a>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The failure fallback every media renderer converges on: a compact card
 * explaining what could not render (blocked scheme, broken/expired URL,
 * unsupported codec) with an Open attempt + the raw reason. NEVER a broken
 * player icon floating in the chat.
 */
export function MediaErrorCard({
  kind,
  name,
  src,
  reason,
}: {
  kind: string;
  name?: string;
  src?: string | null;
  reason: string;
}) {
  return (
    <div className="bg-background my-2 rounded-xl border p-3">
      <MediaTitleBar
        kind={kind}
        name={name || "Media"}
        src={src || undefined}
      />
      <div className="text-destructive/90 mt-2 text-[11px] leading-relaxed">
        {reason}
      </div>
    </div>
  );
}

/** Derive display name + size from props (name/filename/size/bytes). */
export function mediaMeta(
  props: Record<string, unknown>,
  src: string,
): { name: string; size: string } {
  const rawName =
    (typeof props.name === "string" && props.name) ||
    (typeof props.filename === "string" && props.filename) ||
    (typeof props.title === "string" && props.title) ||
    "";
  return {
    name: rawName || prettyFileName(src),
    size: formatBytes(props.size ?? props.bytes),
  };
}

/** Resolved media src — the ONE gate every media renderer must pass through
 * (`src` wins over `href` when both are present; both are scheme-checked). */
export function useMediaSrc(
  props: Record<string, unknown>,
): { src: string | null; href: string | null } {
  return React.useMemo(() => {
    const src = normalizeMediaUrl(
      props.src ?? props.url ?? props.href ?? props.source ?? props.downloadUrl,
    );
    const href = normalizeMediaUrl(props.href ?? props.url ?? props.src);
    return { src, href: href ?? null };
  }, [props]);
}
