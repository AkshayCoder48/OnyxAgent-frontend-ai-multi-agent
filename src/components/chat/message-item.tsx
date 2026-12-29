"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { stripFunctionCallTags } from "@/lib/text-sanitizer";
import { RatingValue, type ChatMessage, type ChatMessageFile, type ToolCall } from "@/types";
import { ToolCallCard } from "./tool-call-card";
import { ActivityToolFlow } from "./activity-tool-flow";
import { ModernToolFlow } from "./modern/modern-tool-flow";
import { buildFlowItems, formatWorkDuration, type FlowItem } from "./activity-bar";
import { ToolRunTimeline } from "./tool-run-timeline";
import { ThinkingBar } from "./thinking-bar";
import { WorkedProcess } from "./worked-process";
import { buildFlowSegments } from "@/lib/chat/tool-run-utils";
import { deriveTaskActivity } from "@/lib/chat/task-activity";
import { sanitizeFinalResponse } from "@/lib/agent/response-quality";
import { useToolDisplayStore } from "@/stores/tool-display-store";
// AUTOMATIC CONTEXT COMPACTION (PRD 128K compaction §4): the dedicated
// activity card rendered at the compaction part's chronological position.
import { CompactionCard } from "./compaction-card";
import { deriveAgentPhase } from "@/lib/agent/timeline";
import { useTypewriter, ANSWER_LETTER_PACING } from "@/components/assistant-ui/elements/letter-stream";
import { RESEARCH_TOOL_NAMES } from "./research-panel";
import { MarkdownContent } from "./markdown-content";
import { useFilePreviewStore } from "@/stores";
import { useSourcesPanelStore } from "@/stores/sources-panel-store";
import { Copy, Check, CornerDownLeft, Pencil, Quote, Trash2 } from "lucide-react";
import { getFileUrl, loadFileUrls } from "@/lib/file-api";
import { extractSources } from "@/lib/chat-sources";
import type { SourceItem } from "@/lib/chat-sources";
import { statusCaptionFor } from "@/hooks/use-status-caption";
import { FileCard, FileCardImage } from "./file-card";
// CitationsFooter removed (user PRD 2026-12-20 §3) — no source quotation
// under answers; the website results rectangle on the web_search tool row
// presents the sources instead.
import { FilesFooter, deriveStreamingTree } from "./streaming-file-tree";
import {
  ghostButtonClass,
  iconSwapClass,
  iconSwapInClass,
  MessageActions,
  ThinkingIndicator,
  type Reaction,
} from "@/components/assistant-ui/elements";
import { ResearchPanel } from "./research-panel";
import { GenUICreationGate } from "@/components/genui/GenUICreationGate";
import { ViewCodeButton } from "@/components/genui/ViewCodeButton";
const GenUIEditor = React.lazy(() => import("@/components/genui/GenUIEditor"));
import { useGenUIFromText } from "@/hooks/useGenUIStream";
import { extractGenUINodes } from "@/lib/genui/stream-parser";
import type { GenUINode } from "@/lib/genui/types";
import { useChatStore } from "@/stores/chat-store";
import { useAuthStore, useQuoteStore } from "@/stores";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { stripUploadTags } from "@/lib/uploads/registry";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

/**
 * Extract + validate GenUI nodes from a message's full text (content + parts).
 * Returns null if no `<<<genui>>>` sentinel is present. Used to populate
 * `message.genui` for persistence when streaming completes.
 *
 * COMPLETE-MODE: uses the shared parser with complete=true, so a block whose
 * closing marker was written incorrectly (`<<<genui>>>` instead of
 * `<<</genui>>>`) still parses — the raw JSON never leaks into the chat
 * after a refresh.
 */
function extractGenUIFromMessage(message: ChatMessage): GenUINode[] | null {
  const text = message.content ||
    (Array.isArray(message.parts)
      ? message.parts
          .filter((p) => p.type === "text" && p.content)
          .map((p) => p.content ?? "")
          .join("\n\n")
      : "");
  if (!text || !text.includes("<<<genui>>>")) return null;
  return extractGenUINodes(text);
}

/**
 * AgentStatusLine — THE one in-place execution status for a STREAMING
 * assistant message WITHOUT a host panel (pure-text classic flow and the
 * legacy fallback). Exactly one instance per message, rendered at the END
 * of the parts flow; it never stacks with itself across transitions — the
 * label updates in place:
 *
 *   Thinking  — the model is generating (opening text or the answer).
 *   Writing   — the answer text is actively streaming at the tail.
 *
 * ZERO-GENERATION WINDOW (user directive 2026-11-23: "remove the dot
 * thinking … when ai haven't generated anything"): while the turn streams
 * but not one part exists yet, this renders NOTHING (deriveAgentPhase
 * returns null) — the status UI appears only with the first generated
 * content.
 *
 * CAPTION GENERATION (user directive: "re add it into that circle (caption)
 * just like thinking"): the pulsing-dot circle's label is a GENERATED
 * caption derived from the turn's live parts — the circle NEVER disappears
 * and its caption narrates the real activity (Working / Writing / …).
 * 2026-12-20 (user directive): the pill STAYS VISIBLE while the AI thinks
 * for the first time — the open thinking bar's own "Thinking…" label
 * narrates the reasoning below, and this pill says "Working…" above it
 * (never a second "Thinking" — that was the "double thinking bar" bug).
 * Settled messages render nothing.
 */
function AgentStatusLine({ message }: { message: ChatMessage }) {
  const phase = deriveAgentPhase(message);
  if (!phase) return null;
  const caption = statusCaptionFor(message) ?? (phase === "working" ? "Working…" : "Thinking…");
  return (
    <div
      className="flex min-h-8 items-center gap-2.5 px-1"
      role="status"
      aria-live="polite"
    >
      <ThinkingIndicator label={caption} showOrb={false} className="min-w-0" />
    </div>
  );
}

/**
 * TaskSummaryLine is RETIRED (user directive 2026-12-19) — the concise
 * "Worked Xm Xs · N actions" summary is now the WorkedProcess disclosure
 * header: ONE collapsible row per process run that expands back to the
 * full chronological process (thinking bars + tool timelines).
 */

function TextBubble({
  text,
  showCursor,
  isUser,
  onCiteClick,
  sources,
  genuiNodes,
  isStreaming,
  identityKey,
  message,
}: {
  text: string;
  showCursor: boolean;
  isUser: boolean;
  onCiteClick?: (index: number) => void;
  /** Beta V1.2: sources for the citation chips' tooltips. */
  sources?: readonly SourceItem[];
  /** Persisted GenUI nodes (set when streaming completes). When present AND
   *  the text no longer contains sentinels, these are used to render the
   *  GenUI block. During streaming, the live-parsed spec takes precedence. */
  genuiNodes?: GenUINode[];
  /** True while the message is actively streaming. Drives the GenUI creation
   *  gate ("Creating …" line → cross-fade into the rendered block). */
  isStreaming?: boolean;
  /** Stable identity of this text stream (message/part id) — lets the
   *  typewriter resume instead of replaying after a mid-stream remount
   *  (reconnect / route change, OnyxAgent stream spec §24). */
  identityKey?: string;
  /** The owning message (assistant turns) — powers the GenUI View Code
   *  editor: source extraction, per-block edit persistence. User turns
   *  and legacy callers may omit it (no editor affordance then). */
  message?: ChatMessage;
}) {
  // WORD-FADE STREAM (user spec: "every word will stream and fade
  // synchronously"): while this bubble streams, the text is buffered and
  // revealed WORD BY WORD — each word fading in over the fade duration,
  // the next word revealed the moment the previous fade completes, a
  // seamless cascade whose pace ADAPTS to the AI's streaming speed (a slow
  // stream gets the full luxurious fade, a fast stream shortens it so the
  // cascade never lags the live buffer). Settled/hydrated messages are a
  // pure pass-through (no timers, full text immediately — spec §23).
  //
  // FINISH, DON'T FLUSH (round-end rule): when the stream settles mid-
  // cascade — the AI stops, the round ends, or the turn's trailing text
  // remounts as "settled" — the engine seeds from the identity reveal
  // cache and keeps revealing the remaining backlog out at catch-up pace.
  // Letters already revealed are NEVER dumped at once.
  //
  // LETTER-BY-LETTER STREAMING (user PRD 2026-12-20 §10: "add a .1 second
  // delay and a single letter streaming through it"): the answer reveals
  // CHARACTER BY CHARACTER — the engine buffers the provider's chunks and
  // paces the reveal at a base of one letter every ~100ms
  // (ANSWER_LETTER_PACING), rising adaptively when the backlog grows so it
  // never lags more than ~1s, and draining the queue at settle. Tool-call
  // streaming (StreamLines) already used the same letter engine.
  const { text: revealedText, animating } = useTypewriter(
    text,
    Boolean(isStreaming),
    {
      identityKey,
      ...ANSWER_LETTER_PACING,
    },
  );

  // STREAM GRACE: keep the streaming render ~620ms past the reveal so the
  // settled swap (prose-sm → prose-sm-static, code-block colors) happens
  // only after the last characters are on screen — never a hard pop at
  // stream end.
  const [streamGrace, setStreamGrace] = React.useState(false);
  React.useEffect(() => {
    if (isStreaming || animating) {
      setStreamGrace(true);
      return;
    }
    const t = window.setTimeout(() => setStreamGrace(false), 620);
    return () => window.clearTimeout(t);
  }, [isStreaming, animating]);
  const streamActive = Boolean(isStreaming) || streamGrace;

  // GenUI View Code editor (rendering PRD §5-7): which block of THIS
  // message is open in the editor (block ordinal, not array index). The
  // editor is a lazy portal — only mounted when a block is open.
  const [editingBlock, setEditingBlock] = React.useState<number | null>(null);

  // Parse the text for `<<<genui>>>` sentinels. Returns ordered segments
  // (text / genui / text / genui / ...) so interleaved text between multiple
  // GenUI blocks is preserved.
  //
  // COMPLETE-MODE: while this text is streaming, unterminated blocks stay
  // open (waiting for the close marker). Once streaming ends — including
  // persisted messages re-rendered after a refresh — an unterminated block
  // is treated as CLOSED so a wrongly-written close marker still renders
  // the card instead of leaking raw `<<<genui>>>` JSON as markdown.
  const { segments } = useGenUIFromText(revealedText, !isStreaming);

  if (isUser) {
    // HIDDEN UPLOAD TAGS (File Persistence PRD §30): persisted user messages
    // carry internal `<user_uploaded_file …/>` (and legacy `<@…>`) markup for
    // the AI + attachment reconstruction. The user must NEVER see it — the
    // bubble renders the stripped text; the FileCard chips render above it.
    const displayText = stripUploadTags(text);
    // QUOTED REPLY (assistant-ui "Quote" element flow): a message sent via
    // the quote toolbar carries the quoted assistant text as leading
    // markdown `> ` blockquote lines. Render them as a styled quote block
    // (left accent bar, italic, muted) instead of literal ">" characters.
    const quoteMatch = displayText.match(/^((?:>[^\n]*\n?)+)([\s\S]*)$/);
    const quotedLines = quoteMatch?.[1];
    const restText = quoteMatch?.[2]?.replace(/^\n+/, "") ?? displayText;
    const quotedBlock = quotedLines
      ?.split("\n")
      .map((l) => l.replace(/^>\s?/, ""))
      .join("\n")
      .trim();
    // User turn — right-aligned soft-terracotta card with a small tail
    // (Terra spec: #F0E3D5 fill, #EAD6C4 hairline, ink text, rounded-tr-sm).
    return (
      <div
        className={cn(
          "relative max-w-full break-words rounded-2xl rounded-tr-sm border px-3.5 py-2.5 sm:px-4",
        )}
        style={{
          backgroundColor: "var(--chat-user-bg, var(--color-accent))",
          borderColor: "var(--chat-user-border, var(--color-border))",
          color: "var(--chat-user-fg, var(--color-foreground))",
        }}
      >
        {quotedBlock ? (
          <blockquote
            className="mb-1.5 rounded-r-md border-l-2 border-l-primary/70 bg-background/40 py-1 pr-2 pl-2.5 text-[13px] leading-relaxed italic opacity-80"
          >
            <p className="line-clamp-4 break-words whitespace-pre-wrap">{quotedBlock}</p>
          </blockquote>
        ) : null}
        {restText ? (
          <p className="text-sm leading-relaxed break-words whitespace-pre-wrap overflow-wrap-anywhere text-inherit">{restText}</p>
        ) : !quotedBlock ? (
          <p className="text-sm leading-relaxed break-words whitespace-pre-wrap overflow-wrap-anywhere text-inherit">
            <span className="opacity-70">Sent an attachment</span>
          </p>
        ) : null}
      </div>
    );
  }

  // If there are no live sentinels but we have persisted genuiNodes, use those
  // as a single GenUI block after the full text.
  const hasLiveSentinels = segments.some((s) => s.type === "genui");
  const persistedSpec =
    !hasLiveSentinels && genuiNodes && genuiNodes.length > 0
      ? { nodes: genuiNodes }
      : null;

  // If no segments and no persisted spec, just render the full text as markdown.
  // Assistant turns are FRAMELESS (Terra spec) — no bubble, editorial text on
  // the cream canvas with serif-numeral ordered lists.
  //
  // WORD-FADE CASCADE: while streaming, every revealed word is wrapped in
  // a fading span by the markdown renderers (MarkdownContent → .wf); the
  // message-level entrance fade handles the whole-response fade-in.
  // NO whole-block dim wrapper exists — the old `.response-live`
  // opacity/blur wrapper leaked into the final state whenever a streaming
  // flag stuck (the "grey text" bug). Revealed text renders at natural
  // styles (opacity 1, no filter, theme foreground).
  if (segments.length === 0 && !persistedSpec) {
    return (
      <div className="relative w-full max-w-full break-words">
        <div
          className={cn(
            "prose-sm assistant-prose max-w-none break-words text-[15px] leading-[1.68]",
            !streamActive && "prose-sm-static",
          )}
        >
          <MarkdownContent
            content={stripFunctionCallTags(revealedText)}
            onCiteClick={onCiteClick}
            sources={sources}
            showCursor={showCursor}
            streaming={streamActive}
          />
        </div>
      </div>
    );
  }

  // Render segments in order — alternating text (markdown) and GenUI blocks.
  // If persisted spec exists (no live sentinels), render full text + persisted spec.
  const renderSegments = hasLiveSentinels
    ? segments
    : persistedSpec
      ? [{ type: "text" as const, text: revealedText }, { type: "genui" as const, spec: persistedSpec, streaming: false }]
      : segments;

  // Determine if cursor should show on the last text segment
  const lastTextIdx = renderSegments.map((s) => s.type).lastIndexOf("text");

  let genuiSeen = 0;
  return (
    <div className="relative w-full max-w-full break-words">
      {renderSegments.map((seg, i) => {
        if (seg.type === "text") {
          const isLast = i === lastTextIdx;
          return (
            <div
              key={i}
              className={cn(
                "prose-sm assistant-prose max-w-none break-words text-[15px] leading-[1.68]",
                i > 0 && "mt-3",
                !streamActive && "prose-sm-static",
              )}
            >
              <MarkdownContent
                content={stripFunctionCallTags(seg.text || "")}
                onCiteClick={onCiteClick}
                sources={sources}
                showCursor={showCursor && isLast}
                streaming={streamActive && isLast}
              />
            </div>
          );
        }
        // GenUI segment — PRD §21 creation gate: while the block streams, a
        // thinking-UI-style "Creating …" line stands in (NO shimmer
        // placeholder card); when the spec completes it cross-fades into the
        // rendered block (creation line blurs out as the block blur-in).
        //
        // VIEW CODE (rendering PRD §5): completed blocks carry a hover /
        // touch "View Code" button bound to THIS block's ordinal inside the
        // message — the editor's identity for save/persistence.
        const blockOrdinal = genuiSeen++;
        const blockEdited = Boolean(
          message?.genui_edits?.some((e) => e.blockIndex === blockOrdinal),
        );
        return (
          <div key={i} className={cn("group/genui relative", i > 0 && "mt-3")}>
            {!seg.streaming && message ? (
              <ViewCodeButton
                edited={blockEdited}
                onClick={() => setEditingBlock(blockOrdinal)}
              />
            ) : null}
            <GenUICreationGate spec={seg.spec} streaming={seg.streaming} />
          </div>
        );
      })}
      {editingBlock !== null && message ? (
        <React.Suspense fallback={null}>
          <GenUIEditor
            open
            onClose={() => setEditingBlock(null)}
            message={message}
            blockIndex={editingBlock}
          />
        </React.Suspense>
      ) : null}
    </div>
  );
}

/* SourcesButton — replaced by the Beta V1.2 CitationsFooter (the compact
 * numbered source list under the answer). Kept out of the tree; the chip
 * click + the panel zoom survive via onCiteClick. */

interface MessageItemProps {
  message: ChatMessage;
  groupPosition?: "first" | "middle" | "last" | "single";
  /** True for the message that owns the live todo plan — the inline
   *  ResearchPanel renders at the exact position where the todo tool ran
   *  inside this message's part flow (not stuck at the thread bottom). */
  showTodoPanel?: boolean;
  /** PERF: play the entrance animation ONLY for messages that arrive
   *  during a live session. Hydrated history (conversation switch / page
   *  reload) mounts every row at once — playing the blur-in entrance on
   *  all of them caused 100+ concurrent filter animations and a visible
   *  first-paint stall on long threads. */
  animateEntrance?: boolean;
  /** WORK-LIFECYCLE AUTHORITY (Working→Worked PRD §3): true when the
   *  conversation's authoritative execution is RUNNING and this message
   *  is its streaming target (the newest assistant bubble). While set, the
   *  tool timelines stay "Working" and the blue orb is NEVER swapped —
   *  individual tool-call completion cannot finalize the parent process
   *  (the bars used to flip to "Worked" mid-run whenever the local
   *  isStreaming/isHydrating flags were briefly false). */
  executionLive?: boolean;
  /** Wired to the inline todo panel's "Cut" (dismiss) button. */
  onTodoDismiss?: () => void;
  /** Message-action row (assistant-ui "Message actions"): re-run the turn
   *  that produced an assistant message. */
  onRegenerate?: (assistantMessageId: string) => void;
  /** User-message actions: edit a sent prompt + re-run the turn from it. */
  onEditUserMessage?: (userMessageId: string, newContent: string) => void;
  /** Delete this message and everything after it (persists immediately). */
  onDeleteFromMessage?: (messageId: string) => void;
}

// ---------------------------------------------------------------------------
// MESSAGE ACTION ROWS — the assistant-ui "Message actions" element (copy /
// rate / regenerate / more under an assistant reply) + the user-message row
// (copy / edit). Both rows are ALWAYS VISIBLE — no opacity-0 hover games
// (the Realtime PRD removed invisible hitboxes entirely): quiet muted
// glyphs that confirm THEMSELVES in place (copy swaps to a check + emerald
// tint, a rating fills in, regenerate spins while it runs).
// ---------------------------------------------------------------------------

/** The copyable text of an assistant message — exactly what's rendered
 *  (function-call sanitizer applied; parts text join as the fallback). */
function assistantCopyText(message: ChatMessage): string {
  const fromParts = (message.parts ?? [])
    .filter((p) => p.type === "text" && p.content)
    .map((p) => p.content ?? "")
    .join("\n\n");
  return stripFunctionCallTags(message.content || fromParts).trim();
}

function AssistantMessageActions({
  message,
  onRegenerate,
  onDeleteFromMessage,
}: {
  message: ChatMessage;
  onRegenerate?: (assistantMessageId: string) => void;
  onDeleteFromMessage?: (messageId: string) => void;
}) {
  const { copy, copied } = useCopyToClipboard();
  const [reaction, setReaction] = React.useState<Reaction>(null);
  const [ratingReady, setRatingReady] = React.useState(false);
  const [regenerating, setRegenerating] = React.useState(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const regenerateResetTimer = React.useRef<number | null>(null);
  const setQuote = useQuoteStore((s) => s.setQuote);
  const text = React.useMemo(() => assistantCopyText(message), [message]);

  // ── the footer TIMER (user directives 2026-11-27) ──────────────────
  // The footer row only renders on a SETTLED turn (done or stopped — the
  // row is hidden while streaming, per the follow-up directive), so the
  // chip is always the frozen total: generation.durationMs when stamped,
  // else the first→last span over the SAME stamp vocabulary the
  // ActivityBar summary uses (thinking/tool stamps) so the footer chip and
  // the bar header always agree.
  const durationLabel = React.useMemo(() => {
    if (message.generation?.durationMs !== undefined) {
      return formatWorkDuration(message.generation.durationMs);
    }
    let first: number | undefined;
    let last: number | undefined;
    const see = (t: number | undefined, isStart: boolean) => {
      if (t === undefined) return;
      if (isStart && (first === undefined || t < first)) first = t;
      if (!isStart && (last === undefined || t > last)) last = t;
    };
    for (const p of message.parts ?? []) {
      if (p.type === "thinking" || p.type === "reasoning") {
        see(p.roundStartedAt, true);
        see(p.reasoningEndedAt, false);
      }
      if (p.type === "tool" && p.toolCall) {
        see(p.toolCall.startedAt, true);
        see(p.toolCall.endedAt, false);
      }
    }
    if (first === undefined || last === undefined || last <= first) return null;
    return formatWorkDuration(last - first);
  }, [message.generation?.durationMs, message.parts]);

  // Persisted rating (local-first Dexie): hydrate once per message, then
  // apply visual state ONLY after a write actually succeeded (the same
  // "never confirm an action that didn't happen" discipline RatingButtons
  // uses).
  React.useEffect(() => {
    const hydrated = message.user_rating;
    if (hydrated !== undefined) {
      setReaction(
        hydrated === RatingValue.LIKE
          ? "up"
          : hydrated === RatingValue.DISLIKE
            ? "down"
            : null,
      );
      setRatingReady(true);
      return;
    }
    let alive = true;
    void (async () => {
      try {
        const userId = useAuthStore.getState().user?.id;
        if (userId) {
          const { ratingService } = await import("@/lib/services");
          const r = await ratingService.getMessageRatings(message.id, userId);
          if (alive) {
            setReaction(
              r.user_rating === RatingValue.LIKE
                ? "up"
                : r.user_rating === RatingValue.DISLIKE
                  ? "down"
                  : null,
            );
          }
        }
      } catch {
        /* no stored rating — stays null */
      } finally {
        if (alive) setRatingReady(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [message.id, message.user_rating]);

  // DISLIKE PARITY (user directive 2026-11-27: "fix … like, dislike and all
  // the buttons"): pressing 👎 opens the same optional "what went wrong"
  // dialog the sidebar RatingButtons uses — a bare dislike with no comment
  // used to feel like a dead button. The comment rides the same local-first
  // ratingService write (ratingService.rate takes an optional comment).
  const [dislikeDialog, setDislikeDialog] = React.useState(false);
  const [dislikeComment, setDislikeComment] = React.useState("");

  const persistReaction = (next: Reaction, commentText?: string) => {
    void (async () => {
      const userId = useAuthStore.getState().user?.id;
      if (!userId) return;
      try {
        const { ratingService } = await import("@/lib/services");
        if (next === null) {
          await ratingService.remove(message.id, userId);
        } else {
          await ratingService.rate(
            message.id,
            userId,
            next === "up" ? RatingValue.LIKE : RatingValue.DISLIKE,
            commentText,
          );
        }
        setReaction(next);
      } catch {
        /* write failed — keep the current state */
      }
    })();
  };

  const handleReaction = (next: Reaction) => {
    if (next === reaction) return;
    if (next === "down") {
      // The dialog opens without waiting for the rating hydration —
      // pressing 👎 must always DO something visible.
      setDislikeComment("");
      setDislikeDialog(true);
      return;
    }
    if (!ratingReady) return;
    persistReaction(next);
  };

  const handleRegenerate = () => {
    if (regenerating || !onRegenerate) return;
    setRegenerating(true);
    onRegenerate(message.id);
    // The re-run replaces this message almost immediately; the reset only
    // matters when the regenerate was silently blocked (a live execution)
    // so the spinner can never stick.
    // (2026-12-21 hacker-audit) Tracked + cleared on unmount — the bare
    // setTimeout fired on an unmounted component if the row left the tree
    // inside the 1.5s window.
    regenerateResetTimer.current = window.setTimeout(() => {
      regenerateResetTimer.current = null;
      setRegenerating(false);
    }, 1500);
  };
  React.useEffect(() => {
    return () => {
      if (regenerateResetTimer.current !== null) {
        window.clearTimeout(regenerateResetTimer.current);
        regenerateResetTimer.current = null;
      }
    };
  }, []);

  const menuItemClass =
    "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-foreground/85 transition-colors hover:bg-accent hover:text-foreground";

  // More-menu keyboard discipline: Escape closes (a keyboard user's
  // reflex), and focus leaving the menu root closes it too.
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMoreOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  // SEND TIMESTAMP (audit: "messages show no send timestamps") — the
  // wall-clock HH:MM next to the run-duration chip, from the same
  // message.timestamp the DateSeparators use.
  const timeLabel = React.useMemo(() => {
    const t = message.timestamp;
    if (!t || Number.isNaN(t.getTime())) return null;
    return t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }, [message.timestamp]);

  return (
    <div className="relative -ml-1">
      <MessageActions
        copied={copied}
        reaction={reaction}
        regenerating={regenerating}
        durationLabel={durationLabel}
        timeLabel={timeLabel}
        onCopy={() => {
          if (text) void copy(text);
        }}
        onReactionChange={handleReaction}
        onRegenerate={handleRegenerate}
        onMore={() => setMoreOpen((v) => !v)}
      />
      {moreOpen ? (
        <>
          <button
            type="button"
            aria-hidden
            tabIndex={-1}
            className="fixed inset-0 z-40 cursor-default"
            onClick={() => setMoreOpen(false)}
          />
          <div
            ref={menuRef}
            role="menu"
            aria-label="More response actions"
            className="animate-slide-up-fade absolute top-full right-0 z-50 mt-1 w-52 overflow-hidden rounded-lg border border-border bg-background p-1 shadow-lg"
          >
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                if (text) setQuote(text);
                setMoreOpen(false);
              }}
            >
              <Quote className="h-3.5 w-3.5 shrink-0" aria-hidden /> Quote reply
            </button>
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                if (text) void copy(text);
                setMoreOpen(false);
              }}
            >
              <Copy className="h-3.5 w-3.5 shrink-0" aria-hidden /> Copy as Markdown
            </button>
            {onDeleteFromMessage && (
              <DeleteFromHereMenuItem
                onConfirm={() => {
                  setMoreOpen(false);
                  onDeleteFromMessage(message.id);
                }}
              />
            )}
          </div>
        </>
      ) : null}

      {/* Dislike feedback dialog — the same optional "what went wrong"
          flow the sidebar RatingButtons uses (the same ui/dialog
          primitives); comment is optional, the rating persists either way
          (local-first Dexie). */}
      <Dialog open={dislikeDialog} onOpenChange={setDislikeDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>What went wrong?</DialogTitle>
            <DialogDescription>
              Optional — your feedback helps improve the response.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <textarea
              value={dislikeComment}
              onChange={(e) => setDislikeComment(e.target.value)}
              placeholder="Describe the issue (optional)"
              maxLength={2000}
              className="bg-background min-h-[100px] w-full rounded-md border p-2 text-sm"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="ghost"
                onClick={() => setDislikeDialog(false)}
              >
                Cancel
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  setDislikeDialog(false);
                  persistReaction("down");
                }}
              >
                Skip comment
              </Button>
              <Button
                onClick={() => {
                  setDislikeDialog(false);
                  persistReaction("down", dislikeComment.trim() || undefined);
                }}
              >
                Submit
              </Button>
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** DELETE-FROM-HERE as a more-menu item (assistant rows): the first
 *  click arms it IN PLACE (the item turns red and asks to confirm — the
 *  menu stays open), the second executes; it disarms after 3s. */
function DeleteFromHereMenuItem({ onConfirm }: { onConfirm: () => void }) {
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        if (armed) {
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-foreground/85 transition-colors hover:bg-accent hover:text-foreground",
        armed && "text-red-600 dark:text-red-400",
      )}
    >
      <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
      {armed ? "Click again to delete from here" : "Delete from here"}
    </button>
  );
}

/** DELETE-FROM-HERE glyph (message-simplification PRD §6): destructive —
 *  the message AND everything after it go. Two quiet clicks, no dialog:
 *  the first arms the button in place (it turns red and says so), the
 *  second executes; it disarms itself after 3s. Same muted-glyph language
 *  as copy/edit/regenerate. */
function DeleteFromHereButton({
  messageId,
  onDelete,
}: {
  messageId: string;
  onDelete: (messageId: string) => void;
}) {
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      onClick={() => {
        if (armed) {
          setArmed(false);
          onDelete(messageId);
        } else {
          setArmed(true);
        }
      }}
      aria-label={armed ? "Confirm delete from here" : "Delete from here"}
      title={armed ? "Click again to delete this message and everything after it" : "Delete from here"}
      className={cn(
        ghostButtonClass,
        "h-8 gap-1 px-1.5",
        armed && "text-red-600 dark:text-red-400",
      )}
    >
      <Trash2 className="h-4 w-4" aria-hidden />
      {armed && <span className="text-[11px] font-medium">Delete from here?</span>}
    </button>
  );
}

/** Copy + edit row under a USER message (the visible text never carries the
 *  hidden upload tags — copy/edit operate on the stripped prompt). */
function UserMessageActions({
  message,
  onStartEdit,
  onDeleteFromMessage,
}: {
  message: ChatMessage;
  onStartEdit: () => void;
  onDeleteFromMessage?: (messageId: string) => void;
}) {
  const { copy, copied } = useCopyToClipboard();
  const displayText = React.useMemo(
    () => stripUploadTags(message.content || "").trim(),
    [message.content],
  );
  // SEND TIMESTAMP (audit: user bubbles carry no time at all).
  const timeLabel = React.useMemo(() => {
    const t = message.timestamp;
    if (!t || Number.isNaN(t.getTime())) return null;
    return t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }, [message.timestamp]);
  return (
    <div data-slot="user-message-actions" className="-mr-1 flex items-center gap-1">
      {timeLabel ? (
        <span
          title={`Sent at ${timeLabel}`}
          className="text-muted-foreground/70 mr-1 inline-flex h-8 items-center px-0.5 font-mono text-[11px] tabular-nums select-none"
        >
          {timeLabel}
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => {
          if (displayText) void copy(displayText);
        }}
        aria-label={copied ? "Copied message" : "Copy message"}
        title={copied ? "Copied" : "Copy"}
        className={cn(
          ghostButtonClass,
          "h-8 w-8",
          copied && "text-emerald-600 dark:text-emerald-400",
        )}
      >
        <span key={copied ? "check" : "copy"} className={iconSwapClass}>
          <span className={iconSwapInClass}>
            {copied ? (
              <Check className="h-4 w-4" aria-hidden />
            ) : (
              <Copy className="h-4 w-4" aria-hidden />
            )}
          </span>
        </span>
      </button>
      <button
        type="button"
        onClick={onStartEdit}
        aria-label="Edit message"
        title="Edit & resubmit"
        className={cn(ghostButtonClass, "h-8 w-8")}
      >
        <Pencil className="h-4 w-4" aria-hidden />
      </button>
      {onDeleteFromMessage && (
        <DeleteFromHereButton messageId={message.id} onDelete={onDeleteFromMessage} />
      )}
    </div>
  );
}

/** Inline editor that replaces the user bubble while editing — Enter
 *  resubmits (the turn re-runs from the edited prompt), Esc cancels. */
function UserMessageEditor({
  initial,
  onCancel,
  onSave,
}: {
  initial: string;
  onCancel: () => void;
  onSave: (text: string) => void;
}) {
  const [text, setText] = React.useState(initial);
  const taRef = React.useRef<HTMLTextAreaElement | null>(null);

  React.useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const canSave = text.trim().length > 0;
  return (
    <div className="w-full min-w-0">
      <textarea
        ref={taRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (canSave) onSave(text);
          }
        }}
        rows={Math.max(2, Math.min(8, initial ? initial.split("\n").length : 2))}
        aria-label="Edit message"
        className="mb-height w-full resize-none rounded-2xl rounded-tr-sm border border-border bg-background px-3.5 py-2.5 text-sm leading-relaxed text-foreground shadow-sm outline-none transition-colors focus:border-primary/50"
      />
      <div className="mt-1.5 flex items-center justify-end gap-2">
        <span className="text-muted-foreground mr-auto text-[11px]">
          Enter to resubmit · Esc to cancel
        </span>
        <button
          type="button"
          onClick={onCancel}
          className="text-muted-foreground hover:bg-foreground/5 hover:text-foreground inline-flex h-7 items-center rounded-md px-2.5 text-xs font-medium transition-colors"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onSave(text)}
          disabled={!canSave}
          className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <CornerDownLeft className="h-3.5 w-3.5" aria-hidden /> Save &amp; submit
        </button>
      </div>
    </div>
  );
}

/** One chronological step of the generation process — see
 *  ./activity-bar.tsx (buildFlowItems). Kept as a re-export so existing
 *  imports stay stable. */

export const MessageItem = React.memo(function MessageItem({
  message,
  groupPosition,
  showTodoPanel = false,
  animateEntrance = true,
  executionLive,
  onTodoDismiss,
  onRegenerate,
  onEditUserMessage,
  onDeleteFromMessage,
}: MessageItemProps) {
  const isUser = message.role === "user";
  const openPreview = useFilePreviewStore((s) => s.open);
  const openSources = useSourcesPanelStore((s) => s.open);
  const isGrouped = groupPosition && groupPosition !== "single";

  // MODE ADAPTERS (PRD §18 — Simple UI / Technical UI compatibility): the
  // SAME normalized message parts feed TWO presentation adapters. "simple"
  // folds every tool execution into ONE minimal collapsible activity
  // control and keeps all assistant text in the normal flow; "technical"
  // keeps the detailed ActivityBar presentation. Switching modes is PURE
  // presentation: no tool re-executes, no history resets, no execution ids
  // change, no orchestration is touched.
  const displayMode = useToolDisplayStore((s) => s.mode);

  // USER-MESSAGE EDITING (assistant-ui "Edit user message" flow): while
  // editing, the bubble is replaced by the inline editor (see the legacy
  // render path below) and the copy/edit row hides.
  const [editingUser, setEditingUser] = React.useState(false);

  // ATTACHMENT URL WARM-UP (File Persistence PRD §25): after a refresh the
  // blob-URL cache is cold — image previews (and file-preview opens) need
  // `loadFileUrls()` to repopulate it from persistent OPFS storage. Fire-and-
  // forget, once per attachment set; the cache write triggers the store
  // subscription cycle and the next render shows the preview.
  const warmedAttachmentKeyRef = React.useRef<string>("");
  React.useEffect(() => {
    const ids = message.files?.map((f) => f.id) ?? message.fileIds ?? [];
    if (ids.length === 0) return;
    const key = ids.join(",");
    if (warmedAttachmentKeyRef.current === key) return;
    warmedAttachmentKeyRef.current = key;
    void loadFileUrls(ids);
  }, [message.files, message.fileIds]);

  // PERF: Memoize extractSources + parts filtering so they don't re-run on
  // every parent re-render. These were previously called inline on every
  // render, causing O(n) work per message per store update.
  const sources = React.useMemo(
    () => (!isUser ? extractSources(message) : []),
    [isUser, message],
  );
  const hasLiveTools = React.useMemo(() => {
    const inParts = (message.parts ?? []).some(
      (p) =>
        p.type === "tool" &&
        p.toolCall != null &&
        (p.toolCall.status === "pending" ||
          p.toolCall.status === "running" ||
          p.toolCall.status === "awaiting_approval"),
    );
    if (inParts) return true;
    return (message.toolCalls ?? []).some(
      (tc) =>
        tc.status === "pending" ||
        tc.status === "running" ||
        tc.status === "awaiting_approval",
    );
  }, [message.parts, message.toolCalls]);

  // WORK-LIFECYCLE AUTHORITY (Working→Worked PRD §3): the execution's own
  // state is authoritative — while the conversation's execution is running
  // and this message is its streaming target, the turn is LIVE even if the
  // local flags (isStreaming/isHydrating) are briefly false during landing,
  // hydration recovery or checkpoint repaints. A single tool call finishing
  // must NEVER finalize the parent work process.
  const isTurnLive =
    Boolean(message.isStreaming) ||
    Boolean(message.isHydrating) ||
    hasLiveTools ||
    Boolean(executionLive);

  const hasSources = sources.length > 0 && !isTurnLive;
  // SOURCE QUOTATION REMOVED (user PRD 2026-12-20 §3): the chips no longer
  // open the (removed) sources organizer — with onCiteClick unwired the
  // InlineCitation opens the SOURCE URL directly. The sources themselves
  // present as the website results rectangle on the web_search tool row.
  const onCiteClick: ((index: number) => void) | undefined = undefined;
  void hasSources;
  void openSources;

  // PERF: Memoize the filtered parts array (removes research/todo tool calls
  // from the TOOL rendering flow — they surface as the inline plan panel
  // instead, injected at their original position below).
  // Previously this filter ran on every render for every message.
  const parts = React.useMemo(
    () =>
      (message.parts ?? []).filter(
        (p) => !(p.type === "tool" && p.toolCall && RESEARCH_TOOL_NAMES.has(p.toolCall.name)),
      ),
    [message.parts],
  );

  // COPY TEXT was the old footer's clipboard payload — the footer (and the
  // copy action) are gone entirely (Realtime PRD §20–§21), so the memo went
  // with them.

  // Id of the LAST research/todo tool part in the original parts order —
  // the inline plan panel renders exactly there ("on the response bar where
  // it was really generated"), not stuck at the thread bottom.
  const lastResearchPartId = React.useMemo(() => {
    let last: string | null = null;
    for (const p of message.parts ?? []) {
      if (p.type === "tool" && p.toolCall && RESEARCH_TOOL_NAMES.has(p.toolCall.name)) {
        last = p.id;
      }
    }
    return last;
  }, [message.parts]);

  // Parts flow rendering applies when there are non-research parts, OR when
  // this message owns the live todo plan (a research-only message still
  // renders the inline panel through the flow path below).
  const useParts =
    !isUser &&
    (parts.length > 0 || (showTodoPanel && lastResearchPartId !== null));

  // GenUI HOST (user fix, 2026-09-29 — "gen ui is duplicating in every round
  // panel"): the persisted `message.genui` nodes must render
  // on EXACTLY ONE text part — the part that actually carries the
  // `<<<genui>>>` sentinel. (When no part carries the sentinel — legacy
  // messages whose text was sanitized — the LAST text part hosts the
  // fallback render.) Previously the nodes were handed to EVERY round's
  // TextBubble, so after the turn settled each round rendered its own
  // duplicate of the GenUI card.
  const genuiHostPartId = React.useMemo(() => {
    if (isUser || !message.genui || message.genui.length === 0) return null;
    const textParts = (parts as readonly { id: string; type: string; content?: string }[]).filter(
      (p) => p.type === "text" && typeof p.content === "string" && p.content.length > 0,
    );
    if (textParts.length === 0) return null;
    const withSentinel = textParts.find((p) => p.content!.includes("<<<genui>>>"));
    const host = withSentinel ?? textParts[textParts.length - 1]!;
    return host.id;
  }, [isUser, message.genui, parts]);

  // PERF (streaming PRD): the timeline derivation (buildFlowItems walk +
  // browser-run grouping + boundary scan) previously ran INLINE in the
  // render below on every render — for the actively streaming message that
  // is every ~32ms flush. Memoized on `[parts]` (the store only allocates a
  // new parts array when this message actually changed), settled messages
  // derive once and streaming re-derivations are limited to real changes.
  const flow = React.useMemo(() => {
    const items = buildFlowItems(parts);
    return { items };
  }, [parts]);

  // Persist GenUI nodes when streaming completes. Once `isStreaming` flips
  // to false, if the message text contains `<<<genui>>>` sentinels but
  // `message.genui` isn't set yet, parse + validate the spec and store it
  // via `updateMessage`. This makes the spec survive reloads (it's saved to
  // Dexie by the chat store's persist middleware).
  const updateMessage = useChatStore((s) => s.updateMessage);
  React.useEffect(() => {
    if (isUser) return;
    if (message.isStreaming) return;
    if (message.genui && message.genui.length > 0) return;
    const extracted = extractGenUIFromMessage(message);
    if (extracted && extracted.length > 0) {
      updateMessage(message.id, (msg) => ({
        ...msg,
        genui: extracted,
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message.id, message.isStreaming, message.content, message.parts, isUser]);

  // END-OF-TURN FILES FOOTER (Beta V1.3): the compact "Files · N" card in
  // the CitationsFooter visual language — derived from the turn's file tool
  // calls but rendered ONLY after the turn settles (never while streaming,
  // same gate as the sources footer). The live growing tree was retired:
  // the story of "what changed" belongs at the end, compact, not a growing
  // panel that fights the streaming answer for space.
  const streamTree = React.useMemo(() => {
    if (isUser || isTurnLive) return null;
    const toolCalls = message.parts?.length
      ? message.parts
          .filter((p) => p.type === "tool" && p.toolCall)
          .map((p) => p.toolCall!)
      : (message.toolCalls ?? []);
    if (toolCalls.length === 0) return null;
    const derived = deriveStreamingTree(toolCalls);
    return derived.fileCount > 0 ? derived : null;
  }, [isUser, isTurnLive, message.parts, message.toolCalls]);

  return (
    <div
      className={cn(
        "group relative flex overflow-visible",
        isGrouped ? "py-1.5 sm:py-2" : "py-3 sm:py-4",
        // Terra asymmetric turns: user right-aligned, assistant left/frameless.
        isUser ? "justify-end" : "justify-start",
        // Entrance animation: AI messages blur+fade in from top, user
        // messages slide in from the right. Both use spring easing.
        // GATED (perf): only for live-session arrivals — hydrated history
        // mounts all rows at once and must not run hundreds of concurrent
        // blur-filter entrances.
        isUser
          ? animateEntrance && "bubble-user-in"
          : animateEntrance && "bubble-ai-in",
      )}
    >
      <div
        data-quoteable={isUser ? undefined : "true"}
        className={cn(
          // VERTICAL-GAP PRD: space-y-1.5 (was space-y-2) — the collapsed
          // Worked timeline must sit INLINE in the conversation flow, not
          // float as a separated block: 6px between the activity bars and
          // the surrounding paragraphs keeps a compact, continuous stream.
          // Paragraph readability is owned by the markdown <p> margins,
          // not by this wrapper spacing.
          "min-w-0 space-y-1.5",
          isUser
            ? "flex max-w-[90%] flex-col items-end sm:max-w-[85%]"
            : "w-full max-w-full",
        )}
      >
        {/* Realtime PRD §18–§19: NO assistant identity header/logo — the
            companion is the visual identity; responses start directly with
            their content. */}
        {isUser &&
          (() => {
            const attachments: AttachmentDisplay[] =
              message.files && message.files.length > 0
                ? message.files.map((f) => ({ kind: kindFor(f), file: f }))
                : (message.fileIds ?? []).map((id) => ({ kind: "unknown" as const, id }));
            if (attachments.length === 0) return null;
            return (
              <div className="flex flex-wrap gap-2">
                {attachments.map((att) =>
                  att.kind === "image" && getFileUrl(att.file.id) ? (
                    <FileCardImage
                      key={att.file.id}
                      filename={att.file.filename}
                      previewUrl={getFileUrl(att.file.id)}
                      size={att.file.size}
                      onClick={() => openPreview(att.file)}
                    />
                  ) : "file" in att ? (
                    <FileCard
                      key={att.file.id}
                      filename={att.file.filename}
                      size={att.file.size}
                      mimeType={att.file.mime_type}
                      onClick={() => openPreview(att.file)}
                    />
                  ) : (
                    <FileCard
                      key={att.id}
                      filename="Attached file"
                      href={getFileUrl(att.id) || "#"}
                    />
                  ),
                )}
              </div>
            );
          })()}

        {(() => {
          // `parts` is memoized at the top of the component (above).
          //
          // UNIFIED CHRONOLOGICAL FLOW (MASTER PRD Parts 1–6): ONE renderer
          // walks the message's ordered event stream (the parts store —
          // the authoritative chronological timeline). Runs of CONSECUTIVE
          // tool calls fold into ONE official assistant-ui ToolTimeline per
          // run; thinking/reasoning runs render as thin collapsible bars;
          // every assistant text — including interleaved progress
          // narration — renders at its EXACT generated position as a
          // normal bubble. The old two-region "activity bucket vs answer"
          // split is eliminated: no separate category buckets, no text
          // moved to the bottom, no hidden intermediate messages (Part 5).
          //
          // MODE ADAPTERS (PRD1 Part H) share this same flat flow: SIMPLE
          // groups consecutive tools into a ToolTimeline; TECHNICAL keeps
          // every call as its detailed individual card — both read the
          // SAME normalized history (switching modes never re-executes,
          // resets or re-identifies anything).

          const streaming = isTurnLive;
          const items = flow.items;

          const lastItem = items[items.length - 1];
          const streamingTextTailId =
            Boolean(message.isStreaming) &&
            !message.isHydrating &&
            lastItem &&
            lastItem.kind === "text"
              ? lastItem.partId
              : null;

          // RESPONSE QUALITY (PRD1 Part G, §14–§17): SETTLED assistant text
          // passes through the deterministic sanitizer before display —
          // ungrounded bare citations stripped, unclosed fences closed,
          // wall-of-text paragraphs split. Zero LLM calls, meaning never
          // changed, code/JSON/GenUI/tables untouched (protected segments).
          // The LIVE streaming tail renders raw — sanitization is a
          // display-settle concern, not a streaming concern.
          const displayText = (text: string): string =>
            !isUser && !streaming ? sanitizeFinalResponse(text, sources) : text;

          // ── Text row — a full-ink assistant bubble at its own exact
          //    position (never moved, never merged across a tool call). ──
          const renderTextItem = (it: Extract<FlowItem, { kind: "text" }>) => {
            const isTail = it.partId === streamingTextTailId;
            return (
              <TextBubble
                key={it.partId}
                text={displayText(it.text)}
                showCursor={isTail}
                isUser={false}
                onCiteClick={onCiteClick}
                sources={sources}
                genuiNodes={
                  !streaming && it.partId === genuiHostPartId ? message.genui : undefined
                }
                isStreaming={isTail}
                message={message}
                // HYDRATION IDENTITY: while the message's state is being
                // reconstructed from replayed history (isHydrating), the
                // part streams under a SUFFIXED identity — the reveal
                // cache's pre-refresh entry for this part id must not
                // force the "finishing" drain. The suffix drops at the
                // live edge, after which new words stream normally.
                identityKey={message.isHydrating ? `${it.partId}#hydrate` : it.partId}
              />
            );
          };

          // ── Thinking row — the thin collapsible bar (Part 4). It is LIVE
          //    only at the chronological tail while this message streams;
          //    earlier runs and settled runs render their static summary. ──
          const renderThinkingItem = (
            it: Extract<FlowItem, { kind: "thinking" }>,
            flowLastItem: FlowItem | undefined,
          ) => (
            <ThinkingBar
              key={it.partId}
              partId={it.partId}
              text={it.text}
              variant={it.variant}
              isStreaming={
                Boolean(message.isStreaming) &&
                !message.isHydrating &&
                it.open &&
                it.partId === flowLastItem?.partId
              }
              startedAt={it.startedAt}
              endedAt={it.endedAt}
            />
          );

          const renderTodoPanel = (key: string) => (
            <div key={key} className="w-full">
              <ResearchPanel onDismiss={onTodoDismiss} />
            </div>
          );

          // ── THE MESSAGE-LEVEL PROCESS DISCLOSURE (user directive
          //    2026-12-19, round 3: "the full worked tab should collapse
          //    ALL the normal text, thinking and tool calls — only the
          //    summary and the final answer stay visible"). The flow
          //    splits at its TRAILING text run: that run is the ANSWER
          //    and renders BELOW the bar; everything before it —
          //    narration texts, thinking runs, tool groups — lives
          //    INSIDE the ONE "Worked Xm Xs, N actions" disclosure.
          //    Collapsed (the settled default) a message reads as
          //    exactly the summary bar + the final answer; expanded it
          //    is the full chronological process.
          let trailingCut = items.length;
          while (trailingCut > 0 && items[trailingCut - 1]!.kind === "text") {
            trailingCut--;
          }
          const answerItems = items.slice(trailingCut);
          const processItems = items.slice(0, trailingCut);
          const hasRealTool = processItems.some(
            (it) =>
              it.kind === "tool" &&
              it.toolCall?.name &&
              !it.toolCall.name.startsWith("pending-") &&
              it.toolCall.id,
          );

          // ── THE flat chronological walk (MASTER PRD §11.2). ───────────
          // One pass over the ordered segments; consecutive tool calls
          // accumulate into the current group, any other event flushes it
          // (§6 Examples A–D). A tool RESULT UPDATE never creates a segment
          // — the parts store re-identifies the existing part in place, so
          // an update can never be misread as a new call.
          const renderToolRows = (
            seg: { groupKey: string; items: Extract<FlowItem, { kind: "tool" }>[] },
          ) => {
            // DEDUPLICATE by tool_call_id — a replayed or mirrored duplicate
            // must never render a second copy of the same call (the
            // double-card bug: "Read Uploaded File" twice).
            const seen = new Set<string>();
            const calls: ToolCall[] = [];
            for (const it of seg.items) {
              const tc = it.toolCall;
              if (!tc) continue;
              if (tc.id) {
                if (seen.has(tc.id)) continue;
                seen.add(tc.id);
              }
              calls.push(tc);
            }
            // The message's LAST tool part — the last group stays "active"
            // (shimmer) while the turn is live because it may still grow.
            let lastToolPartId: string | undefined;
            for (let i = items.length - 1; i >= 0; i--) {
              if (items[i]!.kind === "tool") {
                lastToolPartId = items[i]!.partId;
                break;
              }
            }
            const isLastGroup =
              lastToolPartId !== undefined &&
              seg.items[seg.items.length - 1]?.partId === lastToolPartId;
            const rows: React.ReactNode[] = [];
            // UNIFIED PRESENTATION: SIMPLE mode groups consecutive calls
            // into the official ToolTimeline (a run of ONE renders as the
            // self-collapsible ToolCallCard itself — see ToolRunTimeline);
            // TECHNICAL mode keeps the detailed individual cards for every
            // call (PRD1 Part H) — full inputs, outputs, technical metadata
            // and inspection, unchanged.
            if (displayMode === "simple") {
              if (calls.length > 0) {
                rows.push(
                  <ToolRunTimeline
                    key={seg.groupKey}
                    groupKey={seg.groupKey}
                    calls={calls}
                    turnLive={isTurnLive}
                    isLastGroup={isLastGroup}
                    turnId={message.conversationId}
                  />,
                );
              }
            } else {
              calls.forEach((tc, tcIdx) => {
                rows.push(
                  // Per-index fallback key: two id-less calls in one group
                  // shared a key → React key warnings + misrecycled rows
                  // (2026-12-21 bug-hunt).
                  <div key={tc.id ?? `${seg.groupKey}-${tcIdx}`} className="w-full">
                    <ToolCallCard toolCall={tc} turnId={message.conversationId} />
                  </div>,
                );
              });
            }
            return rows;
          };

          // ── The shared chronological renderer — the SAME walk for the
          // parts flow and the legacy reconstruction: consecutive tools →
          // groups (ToolRunTimeline / individual cards), thinking runs →
          // collapsible bars, texts → bubbles at their exact position.
          // `lastItem` carries the WHOLE message's tail so the live
          // thinking bar still streams at the chronological edge.
          const renderFlow = (
            flowItems: readonly FlowItem[],
            lastItem: FlowItem | undefined,
          ): React.ReactNode[] => {
            const rows: React.ReactNode[] = [];
            for (const seg of buildFlowSegments(flowItems)) {
              if (seg.kind === "tool-group") {
                rows.push(
                  ...renderToolRows({
                    groupKey: seg.groupKey,
                    items: seg.items,
                  }),
                );
              } else if (seg.item.kind === "thinking") {
                rows.push(renderThinkingItem(seg.item, lastItem));
              } else if (seg.item.kind === "compaction") {
                // AUTOMATIC CONTEXT COMPACTION (PRD 128K compaction §4): the
                // dedicated activity entry at its exact chronological
                // position — the persisted part renders the same card live
                // AND after refresh.
                rows.push(
                  <CompactionCard key={seg.item.partId} data={seg.item.compaction} />,
                );
              } else {
                rows.push(renderTextItem(seg.item));
              }
            }
            return rows;
          };

          // ── Legacy fallback: user / pre-parts messages. ────────────────
          // Pre-parts rows carry no interleave data (tools-first
          // reconstruction) — the whole run renders as ONE group so the
          // visual presentation still matches the parts flow. The SAME
          // split applies: the process (thinking + tools) lives inside the
          // ONE WorkedProcess disclosure, the flat content renders as the
          // answer below it. USER rows render the plain bubble (they have
          // no process at all).
          if (!useParts) {
            const legacyToolCalls = !isUser ? (message.toolCalls ?? []) : [];
            const legacyStillThinking =
              Boolean(message.isStreaming) &&
              !message.isHydrating &&
              !message.content &&
              legacyToolCalls.length === 0;
            const legacyActivity = deriveTaskActivity(message);
            const legacyProcess: FlowItem[] = [];
            if (!isUser && message.thinking) {
              legacyProcess.push({
                kind: "thinking",
                partId: "legacy-thinking",
                text: message.thinking,
                variant: "thinking",
                open: legacyStillThinking && !message.reasoning,
              });
            }
            if (!isUser && message.reasoning) {
              legacyProcess.push({
                kind: "thinking",
                partId: "legacy-reasoning",
                text: message.reasoning,
                variant: "reasoning",
                open: legacyStillThinking,
              });
            }
            for (const tc of legacyToolCalls) {
              legacyProcess.push({
                kind: "tool",
                partId: `legacy-tool-${tc.id}`,
                toolCall: tc,
              });
            }
            const legacyHasTool = legacyProcess.some(
              (it) =>
                it.kind === "tool" &&
                it.toolCall?.name &&
                !it.toolCall.name.startsWith("pending-") &&
                it.toolCall.id,
            );
            const legacyLast = legacyProcess[legacyProcess.length - 1];
            // USER rows always show their text; ASSISTANT rows show the
            // flat content only once the turn settles (or when there is
            // no activity at all) — same gate as before.
            const showLegacyContent =
              Boolean(message.content) &&
              (isUser || legacyActivity.total === 0 || !isTurnLive);
            return (
              <>
                {isUser && editingUser ? (
                  <UserMessageEditor
                    initial={stripUploadTags(message.content || "")}
                    onCancel={() => setEditingUser(false)}
                    onSave={(text) => {
                      setEditingUser(false);
                      onEditUserMessage?.(message.id, text);
                    }}
                  />
                ) : null}
                {/* STATUS PILL AT TOP (user bug 2026-12-19): the live
                    status line leads the message, never trails it.
                    2026-12-20: `!legacyHasTool` — the pill now STAYS
                    through thinking-only legacy turns (it used to hide the
                    moment the first thinking bar appeared); tool turns hand
                    the narration to the WorkedProcess bar. */}
                {!isUser && !legacyHasTool && <AgentStatusLine message={message} />}
                {/* The assistant process — inside the ONE disclosure when
                    tools ran, inline (thinking only) otherwise. */}
                {!isUser && legacyHasTool ? (
                  displayMode === "activity" ? (
                    // Activity mode on pre-parts rows: the tools-first
                    // reconstruction renders through the SAME shared
                    // worked-section flow (no interleave data → ONE Worked
                    // component; never a parent).
                    <ActivityToolFlow
                      message={message}
                      items={legacyProcess}
                      turnLive={isTurnLive}
                      renderText={renderTextItem}
                      runKey={`legacy-activity-${message.id}`}
                    />
                  ) : displayMode === "modern" ? (
                    // Modern mode on pre-parts rows: the tools-first
                    // reconstruction renders as ONE Worked section (there
                    // is no interleave data to split around), with the
                    // flat content as the ordinary bubble below.
                    <ModernToolFlow
                      message={message}
                      items={legacyProcess}
                      turnLive={isTurnLive}
                      renderText={renderTextItem}
                    />
                  ) : (
                    <WorkedProcess
                      message={message}
                      items={legacyProcess}
                      turnLive={isTurnLive}
                      runKey={`legacy-worked-${message.id}`}
                    >
                      {renderFlow(legacyProcess, legacyLast)}
                    </WorkedProcess>
                  )
                ) : null}
                {!isUser && !legacyHasTool ? (
                  <>{renderFlow(legacyProcess, legacyLast)}</>
                ) : null}
                {/* The flat content — the legacy answer, below the bar. */}
                {showLegacyContent && !(isUser && editingUser) ? (
                  <TextBubble
                    key="legacy-content"
                    text={displayText(message.content)}
                    showCursor={!isUser && Boolean(message.isStreaming) && !message.isHydrating}
                    isUser={isUser}
                    onCiteClick={onCiteClick}
                    sources={sources}
                    genuiNodes={!isTurnLive ? message.genui : undefined}
                    isStreaming={!isUser && Boolean(message.isStreaming) && !message.isHydrating}
                    identityKey={message.isHydrating ? `${message.id}#hydrate` : message.id}
                    message={message}
                  />
                ) : null}
              </>
            );
          }

          // ── Parts flow → the split render. ──────────────────────────────
          // (MASTER PRD §11.2 + user directive 2026-12-19, round 3) ONE
          // message-level "Worked Xm Xs, N actions" disclosure owns the
          // WHOLE process: collapsed (the settled default) only the bar
          // and the trailing ANSWER text are visible; the process — every
          // narration bubble, thinking bar and tool group — lives inside
          // the fold at its exact chronological position. A turn with NO
          // real tools keeps rendering inline (no bar, nothing to fold).
          //
          // AGENT ACTIVITY TIMELINE REMOVED (user round 15): the vertical
          // rail presentation no longer mounts for the newest assistant
          // message — every message (live or settled, newest or older)
          // renders the SAME compact chronological flow below.
          // MODERN MODE (the supplied ZIP implementation, PRD 2026-12-28):
          // the chronological flow splits into Worked SECTIONS around the
          // normal assistant text — consecutive tool calls + thinking share
          // one "Worked Ns · N tool calls · N thoughts" trace; a text run
          // ends the section and renders as the ordinary bubble; later
          // tools open a NEW section at their true chronological position.
          // Live turns stream the sections open (real events only), then
          // settle-collapse to the summary rows.
          if (displayMode === "modern") {
            return (
              <>
                {!isUser && !hasRealTool && <AgentStatusLine message={message} />}
                {showTodoPanel && lastResearchPartId !== null
                  ? renderTodoPanel("todo-plan")
                  : null}
                <ModernToolFlow
                  message={message}
                  items={items}
                  turnLive={isTurnLive}
                  renderText={renderTextItem}
                />
              </>
            );
          }
          // ACTIVITY MODE (the uploaded reference design): the turn
          // renders as INDIVIDUAL Worked components — one connector-line
          // timeline per maximal run of consecutive thinking/tool events
          // ("Worked Xs · N tool calls · N thoughts" summary row expanding
          // into thinking rows, tool rows with colored icon chips,
          // durations, exit pills, ask_user question cards). A normal
          // assistant message immediately closes the current component,
          // renders independently as an ordinary bubble, and the next tool
          // execution opens a NEW component (PRD §2.3). NO final parent
          // ever — the components and messages stay independently visible
          // in their original chronological positions (PRD §2.4).
          if (displayMode === "activity") {
            return (
              <>
                {!isUser && !hasRealTool && <AgentStatusLine message={message} />}
                {showTodoPanel && lastResearchPartId !== null
                  ? renderTodoPanel("todo-plan")
                  : null}
                <ActivityToolFlow
                  message={message}
                  items={items}
                  turnLive={isTurnLive}
                  renderText={renderTextItem}
                  runKey={`activity-${message.id}`}
                />
              </>
            );
          }
          const processBody = renderFlow(processItems, lastItem);
          const rows: React.ReactNode[] = [];
          rows.push(
            hasRealTool ? (
              <WorkedProcess
                key={`worked-${message.id}`}
                message={message}
                items={processItems}
                turnLive={isTurnLive}
                runKey={`worked-${message.id}`}
              >
                {processBody}
              </WorkedProcess>
            ) : (
              <React.Fragment key={`flow-${message.id}`}>{processBody}</React.Fragment>
            ),
          );
          // The trailing ANSWER run — always visible, below the bar.
          for (const it of answerItems) {
            if (it.kind !== "text") continue;
            rows.push(renderTextItem(it));
          }

          return (
            <>
              {/* STATUS PILL AT TOP (user bug report 2026-12-19): the live
                  status line ("Working / Thinking / Writing…") LEADS the
                  message — it sank to the BOTTOM while text streamed
                  because non-thinking models emit text before any tool
                  exists. It is the element that converts into the
                  "Worked Xm Xs" bar once real tools run. Once tools exist
                  the WorkedProcess bar (also at top) owns the narration. */}
              {!isUser && !hasRealTool && <AgentStatusLine message={message} />}
              {/* The inline todo plan (plan → work → answer). */}
              {showTodoPanel && lastResearchPartId !== null
                ? renderTodoPanel("todo-plan")
                : null}
              {rows}
            </>
          );

        })()}

        {/* SOURCE QUOTATION REMOVED (user PRD 2026-12-20 §3): the old
            CitationsFooter list under the answer is gone — the sources now
            present as the WEBSITE RESULTS RECTANGLE (LinkPreview card row)
            attached INLINE to the web_search tool row (GenerativeToolPayload),
            and the inline [n] chips open the source URL directly. No
            quotation presentation; the links and metadata stay. */}

        {/* FILES FOOTER — Beta V1.3: the compact end-of-turn "Files · N" card
            (same visual language + same post-stream gate as the sources
            footer). Never appears while streaming. */}
        {streamTree && (
          <FilesFooter
            nodes={streamTree.root}
            fileCount={streamTree.fileCount}
            totalAdditions={streamTree.totalAdditions}
            totalDeletions={streamTree.totalDeletions}
          />
        )}

        {/* MESSAGE ACTION ROWS (assistant-ui "Message actions" + user
            edit/copy): visible ONLY once the turn settles — done OR
            stopped (user directive 2026-11-27 follow-up: "not visible
            until ai is done or stopped"; the earlier same-day directive
            to keep them pressable mid-stream is superseded). Each action
            confirms itself in place (copy → check + emerald, rating
            fills, regenerate spins). No hover-only opacity games
            (Realtime PRD §20–§21: no invisible hitboxes). */}
        {!isUser && !isTurnLive && (
          <AssistantMessageActions
            message={message}
            onRegenerate={onRegenerate}
            onDeleteFromMessage={onDeleteFromMessage}
          />
        )}
        {isUser && !editingUser && (
          <UserMessageActions
            message={message}
            onStartEdit={() => setEditingUser(true)}
            onDeleteFromMessage={onDeleteFromMessage}
          />
        )}
      </div>
    </div>
  );
}, (prev, next) => {
  // PERF: Custom comparator — only re-render when the message content or
  // streaming state actually changed. This is the single biggest win: without
  // it, every 30ms text-delta flush re-renders ALL messages in the list (even
  // ones that haven't changed). With it, only the streaming message re-renders.
  //
  // We compare the fields that affect rendering:
  //   - message.content (the text — changes on every delta for the streaming msg)
  //   - message.isStreaming (toggles once at start/end)
  //   - message.parts (array — shallow ref check; the store creates a new array
  //     only for the changed message, so ref equality is sufficient)
  //   - message.toolCalls (same — new array only when changed)
  //   - groupPosition / onTodoDismiss (parent props)
  //
  // If any of these differ, re-render. Otherwise skip.
  return (
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.message.isStreaming === next.message.isStreaming &&
    prev.message.isHydrating === next.message.isHydrating &&
    prev.message.parts === next.message.parts &&
    prev.message.toolCalls === next.message.toolCalls &&
    prev.message.genui === next.message.genui &&
    // (2026-12-21 hacker-audit) GenUI edits ("View Code" block edits) write
    // `genui_edits` and drive the "edited" badge at line ~364 — the
    // comparator never compared it, so a persisted edit produced a new
    // message object that the memo refused to re-render.
    prev.message.genui_edits === next.message.genui_edits &&
    // Legacy (pre-parts) streaming fields + attachments — same-store
    // reference churn rules apply: new refs only when actually changed.
    prev.message.thinking === next.message.thinking &&
    prev.message.reasoning === next.message.reasoning &&
    prev.message.files === next.message.files &&
    prev.message.fileIds === next.message.fileIds &&
    // "Worked {time}" panel summary — stamped on settle; without this the
    // memo blocked the re-render and the panel never appeared.
    prev.message.generation === next.message.generation &&
    // (2026-12-21 bug-hunt) user_rating — AssistantMessageActions seeds
    // from it; a store update that only changed the rating never
    // re-rendered the row (the genui_edits comparator bug class).
    prev.message.user_rating === next.message.user_rating &&
    prev.groupPosition === next.groupPosition &&
    prev.showTodoPanel === next.showTodoPanel &&
    prev.animateEntrance === next.animateEntrance &&
    prev.onTodoDismiss === next.onTodoDismiss &&
    prev.onRegenerate === next.onRegenerate &&
    prev.onEditUserMessage === next.onEditUserMessage &&
    prev.onDeleteFromMessage === next.onDeleteFromMessage
  );
});

type AttachmentDisplay =
  | { kind: "image"; file: ChatMessageFile }
  | { kind: "file"; file: ChatMessageFile }
  | { kind: "unknown"; id: string };

function kindFor(file: ChatMessageFile): "image" | "file" {
  if (file.file_type === "image") return "image";
  if (file.mime_type.startsWith("image/")) return "image";
  return "file";
}
