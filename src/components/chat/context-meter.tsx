"use client";

/**
 * CONTEXT METER — the composer's context-usage bar (user-directed context
 * management, replacing silent auto compaction):
 *
 *   ┌──────────────────────────────────────────────┐
 *   │ ▓▓▓▓▓▓▓▓▓▓▓░░░░░░░░░  42% · 128K    [Compress]│
 *   └──────────────────────────────────────────────┘
 *
 *  · Shows the projected context usage of the NEXT request as a percentage
 *    of the SELECTED model's context window — the same math the runtime
 *    uses (manageContext, manual mode), so the bar can never disagree with
 *    what is actually sent.
 *  · Color escalates healthy → monitor → prepare → compact → emergency.
 *  · The manual Compress button rewrites the conversation (oldest messages
 *    folded into a digest note) and sends the compacted context to the AI.
 *  · At 100% the composer blocks sending and Compress becomes the primary
 *    action; when the fixed system+tools weight ALONE overflows the model's
 *    window the meter says a bigger model is needed (compressing cannot
 *    fix that).
 */
import { memo, useCallback, useState } from "react";
import { Loader2, Minimize2 } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chat-store";
import type { ContextProjection } from "@/lib/chat/context-usage";
import { compactConversation } from "@/lib/chat/manual-compaction";

const STATUS_STYLES: Record<ContextProjection["status"], { bar: string; label: string }> = {
  healthy: { bar: "bg-emerald-500/80", label: "text-muted-foreground" },
  monitor: { bar: "bg-sky-500/85", label: "text-muted-foreground" },
  prepare: { bar: "bg-amber-500/90", label: "text-amber-600 dark:text-amber-400" },
  compact: { bar: "bg-orange-500/90", label: "text-orange-600 dark:text-orange-400" },
  emergency: { bar: "bg-red-500/90", label: "text-red-600 dark:text-red-400" },
};

interface ContextMeterProps {
  /** The projection (computed once by ChatUI, shared with the send block). */
  usage: ContextProjection;
  /** Measured system+tools weight used in the projection (persists the
   *  same number through the compaction planner). */
  fixedTokens: number;
  /** Active conversation id (null = new chat — meter still projects). */
  conversationId: string | null;
  /** The composer's send path — the compaction notice rides on it. */
  sendMessage: (content: string) => void;
  /** Refuse to compact while a turn is streaming (mid-run rewrites corrupt
   *  the in-flight request). */
  disabled?: boolean;
}

export const ContextMeter = memo(function ContextMeter({
  usage,
  fixedTokens,
  conversationId,
  sendMessage,
  disabled = false,
}: ContextMeterProps) {
  const [busy, setBusy] = useState(false);

  const model = useChatStore((s) => s.selectedModel) ?? "";
  const showCompress = usage.ratio >= 0.6 || usage.full;
  const style = STATUS_STYLES[usage.status] ?? STATUS_STYLES.healthy;

  const onCompress = useCallback(async () => {
    if (busy || disabled || !conversationId) return;
    if (!model) {
      toast.info("Select a model first — its context window sets the compression target.");
      return;
    }
    setBusy(true);
    try {
      const result = await compactConversation({
        conversationId,
        model,
        fixedTokens,
        messages: useChatStore.getState().messages,
        sendMessage,
      });
      if (result.ok) {
        toast.success(
          `Context compacted — ${result.dropped} earlier message${result.dropped !== 1 ? "s" : ""} summarized ` +
            `(${Math.round(result.percentBefore)}% → ${Math.round(result.percentAfter)}% of the model's window).`,
        );
      } else if (result.nothingToCompact) {
        toast.info(
          `Nothing to compress — the recent messages are the only context (${Math.round(result.percentAfter)}% of the window).`,
        );
      } else {
        toast.error(`Compression failed: ${result.error ?? "unknown error"}`);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, disabled, conversationId, model, fixedTokens, sendMessage]);

  // Nothing to show on a brand-new chat with no model picked yet (the
  // default estimate would be pure noise).
  if (!model && !usage.historyTokens) return null;

  return (
    <div
      data-testid="context-meter"
      className="flex h-[22px] items-center gap-2"
      role="status"
      aria-label={`Context usage ${usage.percent}% of the selected model's context window`}
    >
      {/* The bar */}
      <div
        className="relative h-1.5 min-w-[64px] max-w-[180px] flex-1 overflow-hidden rounded-full bg-foreground/10"
        title={`Context: ${usage.percent}% of the selected model's context window (${usage.modelLabel})`}
      >
        <div
          className={cn("absolute inset-y-0 left-0 rounded-full transition-all duration-500", style.bar)}
          style={{ width: `${Math.min(usage.percent, 100)}%` }}
        />
      </div>
      {/* The label */}
      <span
        className={cn(
          "shrink-0 select-none text-[10px] font-medium tabular-nums",
          style.label,
        )}
        title={`Input budget: ~${usage.inputBudget.toLocaleString()} tokens of a ${usage.modelLabel} window (system+tools ≈ ${usage.fixedTokens.toLocaleString()}, history ≈ ${usage.historyTokens.toLocaleString()})`}
      >
        {usage.full ? "Context full" : `${usage.percent}%`}
        <span className="text-muted-foreground/60"> · {usage.modelLabel}</span>
      </span>
      {/* The blocked / unfixable note */}
      {usage.full && (
        <span className="text-[10px] font-medium text-red-600 dark:text-red-400" role="alert">
          {usage.unfixable ? "model window too small — pick a larger-context model" : "compress to continue"}
        </span>
      )}
      {/* The manual Compress button */}
      {showCompress && (
        <button
          type="button"
          onClick={onCompress}
          disabled={busy || disabled}
          className={cn(
            "ml-auto inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-[3px] text-[10px] font-medium transition-colors",
            usage.full
              ? "border-primary/50 bg-primary/15 text-primary hover:bg-primary/25"
              : "border-foreground/15 text-foreground/65 hover:bg-foreground/5 hover:text-foreground",
            (busy || disabled) && "pointer-events-none opacity-50",
          )}
          title="Compress the conversation for the selected model's context limit: older messages are summarized into a note and sent to the AI"
          aria-label="Compress conversation context"
        >
          {busy ? (
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
          ) : (
            <Minimize2 className="h-3 w-3" aria-hidden />
          )}
          Compress
        </button>
      )}
    </div>
  );
});
