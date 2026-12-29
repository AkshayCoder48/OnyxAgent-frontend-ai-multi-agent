"use client";

import React from "react";
import { AlertTriangle, Check, Loader2 } from "lucide-react";
import type { CompactionPartData } from "@/types/chat";
import { cn } from "@/lib/utils";

/**
 * CompactionCard — the dedicated activity entry for ONE automatic context
 * compaction cycle (PRD "Automatic Context Compaction at 128K Tokens" §4).
 *
 * It renders inside the activity timeline at its chronological position
 * (the same design system as the tool rows — icon + label row, no foreign
 * chrome) and PERSISTS with the assistant row's parts, so the entry stays
 * visible after the agent resumes and after refreshes.
 *
 *   RUNNING   ◈ Context limit reached — compacting conversation context (128,420 tokens)
 *   COMPLETED ◈ Context compacted — 128,420 → 18,420 tokens · Agent resumed
 *   ERROR     ◈ Context compaction failed — the context is preserved
 *
 * Every number shown comes from the backend events (real measurements —
 * never invented, never a fake timer). On narrow viewports the label wraps
 * (never truncated) so the before/after token counts stay readable.
 */

/** "128,420" — thousands separators, exact counts (no "128K" rounding on
 *  the before/after numbers; the PRD's example shows full counts). */
function formatTokens(n: number | undefined): string | null {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  return n.toLocaleString("en-US");
}

export function CompactionCard({ data }: { data: CompactionPartData }) {
  const running = data.status === "running";
  const failed = data.status === "error";
  const before = formatTokens(data.tokensBefore);
  const after = formatTokens(data.tokensAfter);

  const label = running
    ? `Context limit reached — compacting conversation context${before ? ` (${before} tokens)` : ""}`
    : failed
      ? "Context compaction failed — the conversation context is preserved"
      : before && after
        ? `Context compacted — ${before} → ${after} tokens`
        : "Context compacted";

  return (
    <div
      data-slot="context-compaction"
      className="step-card-in flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-1 py-1 text-left"
      role="status"
      aria-live="polite"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {/* The dedicated compaction glyph (◈-style status icon). */}
        {running ? (
          <Loader2
            className="text-muted-foreground h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
            aria-hidden
          />
        ) : failed ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
        ) : (
          <Check
            className="h-3.5 w-3.5 shrink-0 text-emerald-500 dark:text-emerald-400"
            aria-hidden
          />
        )}
        <span
          className={cn(
            "min-w-0 text-sm font-medium break-words",
            failed ? "text-amber-600 dark:text-amber-400" : "text-foreground/75",
          )}
        >
          {label}
        </span>
      </div>
      {/* Meta row — the model that performed the compaction (the turn's
          selected model — PRD §4B) and the resumed marker (§4C "Agent
          resumed successfully"); wraps under the label on phones. */}
      {data.model && (
        <span className="min-w-0 shrink-0 truncate font-mono text-[10.5px] text-foreground/45">
          {data.model}
        </span>
      )}
      {!running && !failed && (
        <span className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground/60">
          Agent resumed
        </span>
      )}
      {failed && data.error && (
        <span
          className="w-full text-xs break-words text-amber-600/90 dark:text-amber-400/90"
          title={data.error}
        >
          {data.error}
        </span>
      )}
    </div>
  );
}
