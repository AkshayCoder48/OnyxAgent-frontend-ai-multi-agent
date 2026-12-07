"use client";

import { FileText, Quote } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { format, formatDistanceToNow } from "date-fns";
import { cn } from "@/lib/utils";
import { MAX_KB_CONTENT_CHARS, MAX_KB_TITLE_CHARS } from "@/lib/onyxbase/kb-store";
import type { KBSearchResult } from "@/lib/onyxbase/kb-store";

/**
 * Shared presentational bits for the Knowledge Base tab — document glyphs,
 * citation chips and small formatting helpers. Semantic design tokens only.
 * (The old typed-item taxonomy — memory/knowledge/decision/… badges, tag
 * chips, AI-saved badges — retired with the KV-backed store: Recall
 * documents have no type/tag metadata, so the UI no longer pretends they
 * do. A document is a document; retrieval is hybrid search with REAL
 * citation metadata.)
 */

/** The glyph for a knowledge document — one soft-tinted rounded square. */
export function DocGlyph({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary",
        className,
      )}
    >
      <FileText className="h-[18px] w-[18px]" />
    </span>
  );
}

/** The icon used for a retrieved chunk (search-hit rows). */
export const CHUNK_ICON: LucideIcon = Quote;

/** The retrieval-score chip — Recall's own relevance score, honest and
 *  numeric (0.00–1.00 as the platform reports it). */
export function ScoreBadge({ score, className }: { score: number; className?: string }) {
  const shown = Number.isFinite(score) ? score.toFixed(2) : "—";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-md bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-primary",
        className,
      )}
      title="Recall retrieval score"
    >
      {shown}
    </span>
  );
}

/**
 * A search hit's citation line — filename, heading and page as Recall
 * reported them (the same metadata the model cites in its answer).
 */
export function CitationMeta({ hit, className }: { hit: KBSearchResult; className?: string }) {
  const parts: string[] = [hit.heading ?? null, hit.page != null ? `p.${hit.page}` : null].filter(
    Boolean,
  ) as string[];
  return (
    <span className={cn("text-primary/80 inline-flex min-w-0 items-center gap-1.5", className)}>
      <ScoreBadge score={hit.score} />
      {parts.length > 0 ? (
        <span className="truncate">{parts.join(" · ")}</span>
      ) : (
        <span className="truncate">retrieved chunk</span>
      )}
    </span>
  );
}

/** "2h ago" style relative time; "—" for missing/invalid dates. */
export function timeAgo(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  try {
    return formatDistanceToNow(d, { addSuffix: true });
  } catch {
    return "—";
  }
}

/** Absolute timestamp for detail views ("3 Oct 2026 · 14:05"). */
export function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  try {
    return format(d, "d MMM yyyy · HH:mm");
  } catch {
    return "—";
  }
}

/** Uniform error-message extraction (RecallError / OnyxBaseError et al.). */
export function kbErrorMessage(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  return "Something went wrong";
}

/** Form limits surfaced by the store. */
export const KB_LIMITS = {
  title: MAX_KB_TITLE_CHARS,
  content: MAX_KB_CONTENT_CHARS,
} as const;
