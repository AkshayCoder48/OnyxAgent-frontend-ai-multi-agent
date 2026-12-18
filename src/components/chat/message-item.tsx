"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { stripFunctionCallTags } from "@/lib/text-sanitizer";
import { RatingValue, type ChatMessage, type ChatMessageFile } from "@/types";
import { ToolCallCard } from "./tool-call-card";
import { ActivityBar, buildFlowItems, formatWorkDuration, type FlowItem } from "./activity-bar";
import { ToolActivityDisclosure } from "./tool-activity-disclosure";
import { deriveTaskActivity } from "@/lib/chat/task-activity";
import { sanitizeFinalResponse } from "@/lib/agent/response-quality";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { deriveAgentPhase } from "@/lib/agent/timeline";
import { useWordTypewriter } from "@/components/assistant-ui/elements/letter-stream";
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
import { CitationsFooter } from "./citations";
import { FilesFooter, deriveStreamingTree } from "./streaming-file-tree";
import {
  ghostButtonClass,
  iconSwapClass,
  iconSwapInClass,
  MessageActions,
  ThinkingIndicator,
  ThinkingReasoning,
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
 * ThinkingBlock / ReasoningBlock — the LEGACY (tool-less, pre-parts)
 * reasoning display: the full ThinkingReasoning element with its own
 * header. THE CIRCLE STAYS when real thinking starts streaming (user
 * directive: the pulsing dot that shows "just before thinking" must NOT
 * be removed after the AI really starts thinking) — the live header is
 * the SAME dot+label indicator, and it only swaps its label at settle.
 * NO AUTO-COLLAPSE for tool-less turns (user directive): the block rests
 * expanded with its "Thought for Ns" summary; the user folds manually.
 */
function ReasoningPanel({
  text,
  isStreaming,
  variant,
  ranTools = false,
}: {
  text: string;
  isStreaming: boolean;
  variant: "thinking" | "reasoning";
  /** Turns that ran tool calls keep the classic auto-fold; tool-less
   *  turns rest expanded. */
  ranTools?: boolean;
}) {
  const isThinking = variant === "thinking";

  // Split the (possibly still-streaming) reasoning text into sentences —
  // the element reveals them row by row. PRD §5 (reasoning formatting):
  // normalize ONLY unintended repeated whitespace — never a blanket trim
  // on the raw stream, which would damage legitimate formatting.
  const sentences = React.useMemo(() => splitReasoningSentences(text), [text]);

  // Measure how long the block has been / was streaming so the settled
  // summary can say "Thought for Ns".
  const startedAtRef = React.useRef<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = React.useState(0);
  React.useEffect(() => {
    if (isStreaming) {
      if (startedAtRef.current === null) startedAtRef.current = Date.now();
      const id = window.setInterval(() => {
        if (startedAtRef.current !== null) {
          setElapsedSeconds((Date.now() - startedAtRef.current) / 1000);
        }
      }, 500);
      return () => window.clearInterval(id);
    }
    if (startedAtRef.current !== null) {
      setElapsedSeconds((Date.now() - startedAtRef.current) / 1000);
      startedAtRef.current = null;
    }
  }, [isStreaming]);

  // While streaming with no text yet, show the bare thinking indicator
  // line instead of an empty collapsible.
  if (sentences.length === 0) {
    if (!isStreaming) return null;
    return (
      <ThinkingIndicator
        label={isThinking ? "Thinking" : "Reasoning"}
        showOrb={false}
        className="mb-2"
      />
    );
  }

  return (
    <div className="mb-2 min-w-0 max-w-full">
      <ThinkingReasoning
        sentences={sentences}
        phase={isStreaming ? "thinking" : "done"}
        elapsedSeconds={elapsedSeconds}
        verb={isThinking ? "Thought" : "Reasoned"}
        activeLabel={isThinking ? "Thinking…" : "Reasoning…"}
        keepOpenOnDone={false}
        // CIRCLE CONTINUITY: the live header is the SAME dot+label indicator
        // shown before the first sentence arrived — the pulsing dot stays
        // beside the caption for the whole thinking stream (never removed
        // when real thinking starts).
        headerNode={
          isStreaming ? (
            <ThinkingIndicator
              label={isThinking ? "Thinking" : "Reasoning"}
              showOrb={false}
              className="min-w-0"
            />
          ) : undefined
        }
      />
    </div>
  );
}

function ThinkingBlock(props: {
  text: string;
  isStreaming: boolean;
  ranTools?: boolean;
}) {
  return <ReasoningPanel {...props} variant="thinking" />;
}

function ReasoningBlock(props: {
  text: string;
  isStreaming: boolean;
  ranTools?: boolean;
}) {
  return <ReasoningPanel {...props} variant="reasoning" />;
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
 * and its caption narrates the real activity (Thinking / Writing / …).
 * Turns whose thinking/tools render inside a panel show no second status
 * row (the panel trigger owns the circle). Settled messages render
 * nothing.
 */
function AgentStatusLine({ message }: { message: ChatMessage }) {
  const phase = deriveAgentPhase(message);
  if (!phase) return null;
  const caption = statusCaptionFor(message) ?? (phase === "working" ? "Working" : "Thinking");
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
  // cache and keeps cascading the remaining backlog out at catch-up pace.
  // The words that were already streamed but not yet faded are NEVER
  // dumped at once.
  const { text: revealedText, animating, fadeMs } = useWordTypewriter(
    text,
    Boolean(isStreaming),
    {
      identityKey,
      // REAL-TIME LATENCY PASS (2026-12-08): live text reveals INSTANTLY —
      // initialDelayMs 0 (no hold) + jumpTokens 0 (every arrived word
      // reveals immediately; the engine only supplies the per-word CSS
      // fade, never pacing). The old defaults (180ms hold + 55–260ms per
      // word + a 32-word jump-ahead) masked the provider's real stream
      // and made fast answers land as one pre-generated dump.
      initialDelayMs: 0,
      jumpTokens: 0,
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
            fadeMs={fadeMs}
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
                fadeMs={fadeMs}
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
  }, [message.id]);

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
    window.setTimeout(() => setRegenerating(false), 1500);
  };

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

  return (
    <div className="relative -ml-1">
      <MessageActions
        copied={copied}
        reaction={reaction}
        regenerating={regenerating}
        durationLabel={durationLabel}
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
        "h-7 gap-1 px-1.5",
        armed && "text-red-600 dark:text-red-400",
      )}
    >
      <Trash2 className="h-3.5 w-3.5" aria-hidden />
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
  return (
    <div data-slot="user-message-actions" className="-mr-1 flex items-center gap-0.5">
      <button
        type="button"
        onClick={() => {
          if (displayText) void copy(displayText);
        }}
        aria-label={copied ? "Copied message" : "Copy message"}
        title={copied ? "Copied" : "Copy"}
        className={cn(
          ghostButtonClass,
          "h-7 w-7",
          copied && "text-emerald-600 dark:text-emerald-400",
        )}
      >
        <span key={copied ? "check" : "copy"} className={iconSwapClass}>
          <span className={iconSwapInClass}>
            {copied ? (
              <Check className="h-3.5 w-3.5" aria-hidden />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden />
            )}
          </span>
        </span>
      </button>
      <button
        type="button"
        onClick={onStartEdit}
        aria-label="Edit message"
        title="Edit & resubmit"
        className={cn(ghostButtonClass, "h-7 w-7")}
      >
        <Pencil className="h-3.5 w-3.5" aria-hidden />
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

/** Split reasoning text into sentences for the ThinkingReasoning element
 *  (timeline PRD §5: normalize ONLY unintended whitespace — 3+ blank lines
 *  → one paragraph break, long space runs → one space — never a blanket
 *  trim on the raw stream, which would damage legitimate formatting). */
function splitReasoningSentences(text: string): string[] {
  const normalized = (text ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[^\S\n]{2,}/g, " ")
    .trim();
  if (!normalized) return [];
  return normalized
    .split(/(?<=[.!?;])\s+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0);
}

/**
 * A settled reasoning run — folds into its "Thought for Ns" summary row
 * (collapsed, expandable to re-read) the moment the stream ends.
 */
function PanelThinkingRun({
  item,
}: {
  item: Extract<FlowItem, { kind: "thinking" }>;
}) {
  const sentences = React.useMemo(
    () => splitReasoningSentences(item.text),
    [item.text],
  );
  if (sentences.length === 0) return null;
  const elapsed =
    item.startedAt !== undefined && item.endedAt !== undefined
      ? Math.max(0, (item.endedAt - item.startedAt) / 1000)
      : 0;
  return (
    <ThinkingReasoning
      sentences={sentences}
      phase="done"
      elapsedSeconds={elapsed}
      verb={item.variant === "thinking" ? "Thought" : "Reasoned"}
      activeLabel={item.variant === "thinking" ? "Thinking…" : "Reasoning…"}
    />
  );
}

// REMOVED (PRD §3.1): the "Worked Ns" resting summary + its separator
// rail are gone — tool calls appear naturally in the conversation. Timing
// stays visible per tool row (ToolDurationBadge) and per thinking row
// ("Thought for Ns").


export const MessageItem = React.memo(function MessageItem({
  message,
  groupPosition,
  showTodoPanel = false,
  animateEntrance = true,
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

  const isTurnLive = Boolean(message.isStreaming) || Boolean(message.isHydrating) || hasLiveTools;

  const hasSources = sources.length > 0 && !isTurnLive;
  const onCiteClick = React.useMemo(
    () => (hasSources ? (index: number) => openSources(sources, index) : undefined),
    [hasSources, sources, openSources],
  );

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
          "min-w-0 space-y-2",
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
          // MODE ADAPTERS (PRD Part H): "simple" and "technical" render
          // from the SAME normalized parts / event store. Technical keeps
          // the Unified Activity Bar (the detailed presentation, unchanged);
          // Simple folds tool executions into ONE minimal activity
          // disclosure while every assistant text — including interleaved
          // progress narration — stays in the normal conversation flow
          // (Part B: progress text is never hidden, delayed, merged or
          // mistaken for tool records).

          const streaming = isTurnLive;
          // (Derivation memoized above in `flow` — see PERF note there.)
          const items = flow.items;

          // The text part currently streaming (the active tail), if any.
          const lastItem = items[items.length - 1];
          const streamingTextTailId =
            Boolean(message.isStreaming) && !message.isHydrating && lastItem && lastItem.kind === "text"
              ? lastItem.partId
              : null;

          // RESPONSE QUALITY (PRD Part G, §14–§17): SETTLED assistant text
          // passes through the deterministic sanitizer before display —
          // ungrounded bare citations stripped, unclosed fences closed,
          // wall-of-text paragraphs split. Zero LLM calls, meaning never
          // changed, code/JSON/GenUI/tables untouched (protected segments).
          // The LIVE streaming tail renders raw — sanitization is a
          // display-settle concern, not a streaming concern.
          const displayText = (text: string): string =>
            !isUser && !streaming ? sanitizeFinalResponse(text, sources) : text;

          // ── Shared row renderer (both paths). ─────────────────────────
          // Live reasoning streams with its own header; settled thinking
          // rows keep their "Thought for Ns" summary; tools keep their
          // ToolCallCard; texts are full-ink assistant bubbles.
          const renderItem = (
            it: FlowItem,
            index: number,
          ) => {
            if (it.kind === "thinking") {
              const openNow =
                Boolean(message.isStreaming) &&
                !message.isHydrating &&
                it.open &&
                index === items.length - 1;
              return openNow ? (
                <ThinkingBlock key={it.partId} text={it.text} isStreaming />
              ) : (
                <PanelThinkingRun key={it.partId} item={it} />
              );
            }
            if (it.kind === "tool") {
              return (
                <div key={it.partId} className="w-full">
                  <ToolCallCard toolCall={it.toolCall} turnId={message.conversationId} />
                </div>
              );
            }
            const isTail = it.partId === streamingTextTailId;
            return (
              <React.Fragment key={it.partId}>
                <TextBubble
                  text={displayText(it.text)}
                  showCursor={isTail}
                  isUser={false}
                  onCiteClick={onCiteClick}
                  sources={sources}
                  genuiNodes={!streaming && it.partId === genuiHostPartId ? message.genui : undefined}
                  isStreaming={isTail}
                  message={message}
                  // HYDRATION IDENTITY: while the message's state is being
                  // reconstructed from replayed history (isHydrating), the
                  // part streams under a SUFFIXED identity — the reveal
                  // cache's pre-refresh entry for this part id must not
                  // force the "finishing" drain (a word-fade recap of the
                  // away-time content). The suffix drops at the live edge,
                  // after which new words stream normally.
                  identityKey={message.isHydrating ? `${it.partId}#hydrate` : it.partId}
                />
              </React.Fragment>
            );
          };

          /** Tool UNITS (browser continuations fold into their run) for
           *  the bar's "Used N tools" count. */
          const countToolUnits = (calls: readonly { id: string }[]) => calls.length;

          const renderTodoPanel = (key: string) => (
            <div key={key} className="w-full">
              <ResearchPanel onDismiss={onTodoDismiss} />
            </div>
          );

          // ── Legacy fallback: user / pre-parts messages. ────────────────
          if (!useParts) {
            const legacyToolCalls = !isUser ? (message.toolCalls ?? []) : [];
            const legacyStillThinking =
              Boolean(message.isStreaming) &&
              !message.isHydrating &&
              !message.content &&
              legacyToolCalls.length === 0;

            // SIMPLE adapter (legacy): thinking rows + the ONE minimal
            // activity disclosure + the answer text — the same information
            // hierarchy the parts path renders.
            if (displayMode === "simple") {
              const legacyActivity = deriveTaskActivity(message);
              const simpleLegacyRows: React.ReactNode[] = [];
              if (!isUser && message.thinking) {
                simpleLegacyRows.push(
                  legacyStillThinking && !message.reasoning ? (
                    <ThinkingBlock key="legacy-thinking" text={message.thinking} isStreaming />
                  ) : (
                    <PanelThinkingRun
                      key="legacy-thinking"
                      item={{
                        kind: "thinking",
                        partId: "legacy-thinking",
                        text: message.thinking,
                        variant: "thinking",
                        open: false,
                      }}
                    />
                  ),
                );
              }
              if (!isUser && message.reasoning) {
                simpleLegacyRows.push(
                  <PanelThinkingRun
                    key="legacy-reasoning"
                    item={{
                      kind: "thinking",
                      partId: "legacy-reasoning",
                      text: message.reasoning,
                      variant: "reasoning",
                      open: false,
                    }}
                  />,
                );
              }
              if (legacyActivity.total > 0) {
                simpleLegacyRows.push(
                  <ToolActivityDisclosure
                    key="legacy-activity"
                    message={message}
                    activity={legacyActivity}
                  />,
                );
              }
              const showLegacyContent =
                !isUser &&
                Boolean(message.content) &&
                (legacyActivity.total === 0 || !isTurnLive);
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
                  ) : showLegacyContent ? (
                    <TextBubble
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
                  {simpleLegacyRows}
                  {/* No executions and no thinking (a pure-text turn) — the
                      status circle narrates. */}
                  {!isUser &&
                    legacyActivity.total === 0 &&
                    !message.thinking &&
                    !message.reasoning && <AgentStatusLine message={message} />}
                </>
              );
            }

            // TECHNICAL adapter (legacy): the detailed ActivityBar
            // presentation — preserved unchanged (PRD §18).
            const legacyActivityItems: FlowItem[] = [];
            if (!isUser && message.thinking) {
              legacyActivityItems.push({
                kind: "thinking",
                partId: "legacy-thinking",
                text: message.thinking,
                variant: "thinking",
                open: legacyStillThinking && !message.reasoning,
                startedAt: undefined,
                endedAt: undefined,
              });
            }
            if (!isUser && message.reasoning) {
              legacyActivityItems.push({
                kind: "thinking",
                partId: "legacy-reasoning",
                text: message.reasoning,
                variant: "reasoning",
                open: legacyStillThinking,
                startedAt: undefined,
                endedAt: undefined,
              });
            }
            for (const tc of legacyToolCalls) {
              legacyActivityItems.push({ kind: "tool", partId: `legacy-tool-${tc.id}`, toolCall: tc });
            }
            const showLegacyBar = legacyActivityItems.length > 0;
            return (
              <>
                {showLegacyBar ? (
                  <ActivityBar
                    message={message}
                    toolCalls={legacyToolCalls}
                    toolUnitCount={countToolUnits(legacyToolCalls)}
                    itemCount={legacyActivityItems.length}
                    getItemKey={(idx) => legacyActivityItems[idx]?.partId ?? `legacy-${idx}`}
                    renderItemAt={(idx) => {
                      const it = legacyActivityItems[idx];
                      if (!it) return null;
                      if (it.kind === "thinking") {
                        return it.open ? (
                          <ThinkingBlock key={it.partId} text={it.text} isStreaming />
                        ) : (
                          <PanelThinkingRun key={it.partId} item={it} />
                        );
                      }
                      return renderItem(it, idx);
                    }}
                  />
                ) : (
                  legacyActivityItems.map((it, idx) => (
                    <React.Fragment key={it.partId}>
                      {it.kind === "thinking" ? (
                        it.open ? (
                          <ThinkingBlock text={it.text} isStreaming />
                        ) : (
                          <PanelThinkingRun item={it} />
                        )
                      ) : (
                        renderItem(it, idx)
                      )}
                    </React.Fragment>
                  ))
                )}
                {isUser && editingUser ? (
                  <UserMessageEditor
                    initial={stripUploadTags(message.content || "")}
                    onCancel={() => setEditingUser(false)}
                    onSave={(text) => {
                      setEditingUser(false);
                      onEditUserMessage?.(message.id, text);
                    }}
                  />
                ) : message.content && (!showLegacyBar || legacyToolCalls.length === 0 || !isTurnLive) ? (
                  <TextBubble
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
                {/* No bar (a pure-text turn) — the status circle narrates. */}
                {!isUser && !showLegacyBar && <AgentStatusLine message={message} />}
              </>
            );
          }

          // ── Parts flow → the mode adapter. ──────────────────────────────

          // SIMPLE TOOL UI (PRD Parts A/B/C/E): every assistant text —
          // including interleaved progress narration between tool calls —
          // renders as a normal assistant bubble at its exact
          // chronological position, and ALL of the task's tool executions
          // fold into ONE minimal collapsible ToolActivityDisclosure
          // anchored at the position of the FIRST tool run. The expanded
          // disclosure lists the executions in execution order (never
          // grouped by tool type — §4); its collapsed summary carries the
          // live counts while running and the honest completion summary
          // once settled ("Worked 5m 5s · 14 actions · 2 failed").
          if (displayMode === "simple") {
            const activity = deriveTaskActivity(message);
            const simpleRows: React.ReactNode[] = [];
            let emittedControl = false;
            for (let i = 0; i < items.length; i++) {
              const it = items[i]!;
              if (it.kind === "tool") {
                if (!emittedControl) {
                  simpleRows.push(
                    <ToolActivityDisclosure
                      key={`activity-${message.id}`}
                      message={message}
                      activity={activity}
                    />,
                  );
                  emittedControl = true;
                }
                // The execution renders INSIDE the one control.
                continue;
              }
              simpleRows.push(renderItem(it, i));
            }
            // Pure narration turns (no tools, no thinking) keep the live
            // status line; turns with activity narrate through the
            // disclosure / thinking rows themselves.
            const hasAnyActivity = items.some((it) => it.kind !== "text");
            return (
              <>
                {/* The inline todo plan renders ABOVE everything (plan →
                    work → answer). */}
                {showTodoPanel && lastResearchPartId !== null
                  ? renderTodoPanel("todo-plan")
                  : null}
                {simpleRows}
                {!isUser && !hasAnyActivity && <AgentStatusLine message={message} />}
              </>
            );
          }

          // TECHNICAL TOOL UI (PRD §18): the existing detailed
          // presentation — ONE ActivityBar with every execution card,
          // thinking row and inspection surface, unchanged. Activity =
          // everything except the answer texts; the bar hosts it all, the
          // texts render after it in strict order.
          //
          // INTERLEAVED TEXTS (user directive 2026-11-24: "the caption
          // text it generate in tooling process is getting downward as ai
          // tool calls, not in the place where it actually generated"):
          // a text part that arrived BETWEEN tool calls is part of the
          // tooling narration — it renders INSIDE the bar, at its exact
          // chronological position (between the tool cards it came
          // between), NOT dumped after the bar at the total bottom. Only
          // the FINAL run of texts after the last activity renders after
          // the bar as the answer.
          const activityItems = items.filter((it) => it.kind !== "text");
          const toolCallsForBar = activityItems
            .filter((it): it is Extract<FlowItem, { kind: "tool" }> => it.kind === "tool")
            .map((it) => it.toolCall);

          // Show the single collapsible/enlargeable ActivityBar whenever ANY
          // working/thinking/tooling activity exists — consolidates thinking
          // runs and tool calls into one clean collapsible container instead of
          // loose Thinking blocks scattered across the chat.
          const showBar = activityItems.length > 0;

          // The bar's own children:
          // - While a tool turn is still live (streaming / hydrating / running
          //   tools), keep ALL items (including intermediate narration emitted
          //   after a tool before the next tool starts) INSIDE the bar so
          //   narration text NEVER leaks into chat while the bar is collapsed.
          // - When no tools ran yet (`toolCallsForBar.length === 0`) and
          //   answer text is already streaming after thinking, let the trailing
          //   text stream outside below the bar.
          // - Once the turn settles (!isTurnLive), everything up to the last
          //   non-text activity item lives in the bar, and only the genuine
          //   final answer after the last activity renders below the bar.
          const activityEndIdx = (() => {
            let last = -1;
            for (let i = items.length - 1; i >= 0; i--) {
              if (items[i]!.kind !== "text") { last = i; break; }
            }
            return last;
          })();
          const keepLiveTailInBar = isTurnLive && toolCallsForBar.length > 0;
          const barChildrenItems = !showBar
            ? []
            : keepLiveTailInBar
              ? items
              : items.slice(0, activityEndIdx + 1);
          const answerItems = !showBar
            ? items
            : keepLiveTailInBar
              ? []
              : activityEndIdx < 0
                ? items
                : items.slice(activityEndIdx + 1);

          return (
            <>
              {/* The inline todo plan renders ABOVE the bar (plan → work →
                  answer). */}
              {showTodoPanel && lastResearchPartId !== null
                ? renderTodoPanel("todo-plan")
                : null}
              {showBar && (
                <ActivityBar
                  message={message}
                  toolCalls={toolCallsForBar}
                  toolUnitCount={countToolUnits(toolCallsForBar)}
                  itemCount={barChildrenItems.length}
                  getItemKey={(idx) => barChildrenItems[idx]?.partId ?? `item-${idx}`}
                  renderItemAt={(idx) => {
                    const it = barChildrenItems[idx];
                    return it ? renderItem(it, idx) : null;
                  }}
                />
              )}
              {/* The answer texts, in order, after the bar. */}
              {answerItems.map((it, idx) => (
                <React.Fragment key={it.partId}>
                  {renderItem(it, showBar ? barChildrenItems.length + idx : idx)}
                </React.Fragment>
              ))}
              {/* No bar (a pure-text turn) — the status circle narrates. */}
              {!isUser && !showBar && <AgentStatusLine message={message} />}
            </>
          );
        })()}

        {/* Beta V1.2 — compact source footer (AICSS "Inline Citations"): a
            numbered `n · Title · host ↗` list under the answer. Web rows open
            the source directly; RAG rows open the sources panel. */}
        {hasSources && !isUser && (
          <CitationsFooter sources={sources} />
        )}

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
    // Legacy (pre-parts) streaming fields + attachments — same-store
    // reference churn rules apply: new refs only when actually changed.
    prev.message.thinking === next.message.thinking &&
    prev.message.reasoning === next.message.reasoning &&
    prev.message.files === next.message.files &&
    prev.message.fileIds === next.message.fileIds &&
    // "Worked {time}" panel summary — stamped on settle; without this the
    // memo blocked the re-render and the panel never appeared.
    prev.message.generation === next.message.generation &&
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
