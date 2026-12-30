"use client";

/**
 * Right-side Tool Timeline panel (user directive 2026-11-26):
 *   - Fixed header ("Tool timeline · N steps · M files changed") + close button.
 *   - Fixed scrollable step list (overflow-y-auto inside h-full flex-col) —
 *     never expands the panel off-screen, never scrolls the chat.
 *   - Seamless viewport virtualization (ZERO artificial "Show earlier" caps):
 *     even on 1,100+ tool-call chats, 100% of steps live on one continuous
 *     scroll track while only the visible viewport slice (± overscan) mounts.
 *   - Auto-follows new steps while a turn is running so live progress stays
 *     in view; stops following once settled.
 */
import * as React from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Check, FileText, ListTree, Loader2, X } from "lucide-react";
import { useAuthStore, useChatStore, useConversationStore } from "@/stores";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { deriveTimeline } from "@/lib/agent-tool-steps";
import { friendlyStep } from "@/lib/agent-friendly-steps";
import { resolveEffectiveToolCall } from "@/lib/agent/tool-umbrella";
import { isComposioToolName, useComposioBranding } from "@/lib/composio/branding";
import { ComposioToolBadge } from "./tool-results/composio-branding";
import {
  chipClass,
  DeltaChip,
  ShimmerLabel,
} from "@/components/assistant-ui/elements/surfaces";
import { useVirtualList } from "./list-virtualizer";
import type { ToolCall } from "@/types";

export interface TimelineSidebarProps {
  onClose?: () => void;
}

export const TimelineSidebar = React.memo(function TimelineSidebar({
  onClose,
}: TimelineSidebarProps) {
  const messages = useChatStore((s) => s.messages);
  const currentConversationId = useConversationStore((s) => s.currentConversationId);
  const displayMode = useToolDisplayStore((s) => s.mode);
  const isSimple = displayMode === "simple";
  const scrollRef = useRef<HTMLDivElement>(null);
  const userId = useAuthStore((s) => s.user?.id ?? null);

  const { brandable, totalCount, derivedSteps, stats, filesChanged, anyRunning } = useMemo(() => {
    const all: ToolCall[] = [];
    let running = false;
    for (const msg of messages) {
      if (msg.role !== "assistant") continue;
      const toolCalls: ToolCall[] = msg.parts?.length
        ? msg.parts
            .filter((p) => p.type === "tool" && p.toolCall)
            .map((p) => p.toolCall!)
        : (msg.toolCalls ?? []);
      for (const tc of toolCalls) {
        // AUDIT FIX: undispatched `pending-<n>` placeholder intentions
        // never count as "running" — a stream aborted before adoption left
        // the header stuck on "· working…" after the turn settled.
        if (!tc.name || tc.name.startsWith("pending-")) continue;
        if (tc.status === "running" || tc.status === "pending") running = true;
      }
      all.push(...toolCalls);
    }
    const brandableList = all.filter(
      (tc) => Boolean(tc.name) && !tc.name.startsWith("pending-"),
    );
    const derived = deriveTimeline(all);
    return {
      brandable: brandableList,
      totalCount: isSimple ? brandableList.length : derived.steps.length,
      derivedSteps: derived.steps,
      stats: derived.stats,
      filesChanged: derived.filesChanged,
      anyRunning: running,
    };
  }, [messages, isSimple]);

  const getStepKey = useCallback(
    (index: number) => {
      if (isSimple) {
        const tc = brandable[index];
        return tc ? `s-${tc.id}-${index}` : `s-${index}`;
      }
      const tc = brandable[index];
      return tc ? `t-${tc.id}-${index}` : `t-${index}`;
    },
    [isSimple, brandable],
  );

  const { start, end, topPad, bottomPad, getRowRef } = useVirtualList({
    count: totalCount,
    getKey: getStepKey,
    containerRef: scrollRef,
    estimatedItemHeight: 28,
    overscan: 10,
    minVirtualizeCount: 30,
    ownScrollContainer: true,
    enabled: totalCount > 0,
  });

  // REAL-TIME AUTO-FOLLOW: while a turn runs and new steps arrive, keep the
  // newest step in view. When nothing is running, preserve user scroll.
  const prevCountRef = useRef(totalCount);
  useEffect(() => {
    if (totalCount !== prevCountRef.current) {
      prevCountRef.current = totalCount;
      if (anyRunning && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }
  }, [totalCount, anyRunning]);

  // Reset scroll to bottom when switching conversations so newest steps appear first.
  // ARM on the id flip, CONSUME once the chat store lands the NEW
  // conversation's messages: selectConversation swaps the id first and the
  // container repaints the chat store a tick later, so an id-only dependency
  // scrolled the OLD list and never ran again when the new steps arrived —
  // the panel stayed mid-scroll after switching to a settled conversation.
  const pendingResetRef = useRef(true);
  useEffect(() => {
    pendingResetRef.current = true;
  }, [currentConversationId]);
  useEffect(() => {
    if (!pendingResetRef.current || messages.length === 0 || totalCount === 0) return;
    pendingResetRef.current = false;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, totalCount]);

  // Format ONLY the visible viewport slice so 1,100-step chats stay instant.
  const visibleSlice = useMemo(() => {
    if (totalCount === 0 || end < start) {
      return {
        simpleRows: [] as Array<{
          index: number;
          key: string;
          step: ReturnType<typeof friendlyStep>;
          running: boolean;
        }>,
        techRows: [] as Array<{
          index: number;
          key: string;
          step: (typeof derivedSteps)[number];
          tc: ToolCall | undefined;
        }>,
      };
    }

    if (isSimple) {
      const simpleRows: Array<{
        index: number;
        key: string;
        step: ReturnType<typeof friendlyStep>;
        running: boolean;
      }> = [];
      for (let i = start; i <= end; i++) {
        const tc = brandable[i];
        if (!tc) continue;
        simpleRows.push({
          index: i,
          key: getStepKey(i),
          step: friendlyStep(resolveEffectiveToolCall(tc)),
          running: tc.status === "running" || tc.status === "pending",
        });
      }
      return { simpleRows, techRows: [] };
    }

    const techRows: Array<{
      index: number;
      key: string;
      step: (typeof derivedSteps)[number];
      tc: ToolCall | undefined;
    }> = [];
    for (let i = start; i <= end; i++) {
      const step = derivedSteps[i];
      if (!step) continue;
      techRows.push({
        index: i,
        key: getStepKey(i),
        step,
        tc: brandable[i],
      });
    }
    return { simpleRows: [], techRows };
  }, [totalCount, start, end, isSimple, brandable, derivedSteps, getStepKey]);

  const stepWord = totalCount === 1 ? "step" : "steps";
  const fileWord = filesChanged === 1 ? "file" : "files";
  const restingLabel =
    totalCount === 0
      ? "No tool calls yet"
      : `${totalCount} ${stepWord}${
          filesChanged > 0 ? ` · ${filesChanged} ${fileWord} changed` : ""
        }`;

  return (
    <div className="bg-card flex h-full min-h-0 flex-col">
      {/* Header — fixed (never scrolls away). */}
      <div className="fluid-bar border-border flex h-12 shrink-0 items-center justify-between border-b px-3">
        <div className="flex min-w-0 items-center gap-2">
          <ListTree className="text-muted-foreground h-4 w-4 shrink-0" aria-hidden />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold leading-tight">Tool timeline</h3>
            <p className="text-muted-foreground truncate text-[11px] leading-tight">
              {restingLabel}
              {anyRunning ? " · working…" : ""}
            </p>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close timeline sidebar"
            title="Close"
            className="text-muted-foreground hover:bg-foreground/5 hover:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Seamless virtualized scroll container — 100% of steps continuously
          scrollable with zero pagination buttons or artificial limits. */}
      <div
        ref={scrollRef}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 py-3"
        role="region"
        aria-label="Tool timeline steps"
      >
        {totalCount === 0 ? (
          <p className="text-muted-foreground px-3 py-6 text-center text-[13px]">
            The agent hasn&apos;t used any tools in this conversation yet.
          </p>
        ) : isSimple ? (
          <div data-slot="simple-tool-timeline" className="max-w-none space-y-1 px-6 pt-1 pb-2">
            {topPad > 0 && <div aria-hidden="true" style={{ height: topPad }} />}
            {visibleSlice.simpleRows.map(({ index, key, step, running }) => {
              const isLiveRow = anyRunning && running;
              return (
                <div
                  key={key}
                  ref={getRowRef(index)}
                  className="flex min-h-6 items-baseline gap-2 py-0.5 text-sm [contain:layout_style]"
                >
                  {isLiveRow ? (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 translate-y-0.5 animate-spin text-primary"
                      aria-hidden
                    />
                  ) : (
                    <Check className="h-3.5 w-3.5 shrink-0 translate-y-0.5 text-primary/70" aria-hidden />
                  )}
                  {isLiveRow ? (
                    <ShimmerLabel className="text-sm font-medium">{step.present}</ShimmerLabel>
                  ) : (
                    <span className="text-sm text-foreground/80">
                      {step.past}
                      {step.detail && (
                        <>
                          {" "}
                          <span className="text-foreground/55">{step.detail}</span>
                        </>
                      )}
                    </span>
                  )}
                </div>
              );
            })}
            {bottomPad > 0 && <div aria-hidden="true" style={{ height: bottomPad }} />}
            {filesChanged > 0 && (
              <div className="flex min-h-6 items-baseline gap-2 py-0.5 pt-1.5 text-sm">
                <FileText className="h-3.5 w-3.5 shrink-0 translate-y-0.5 text-muted-foreground" aria-hidden />
                <span className="text-sm text-foreground/70">
                  Updated {filesChanged} {filesChanged === 1 ? "file" : "files"}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div data-slot="tool-timeline" className="max-w-none space-y-1 px-6 pt-1 pb-2">
            {topPad > 0 && <div aria-hidden="true" style={{ height: topPad }} />}
            {visibleSlice.techRows.map(({ index, key, step, tc }) => {
              const isLast = index === totalCount - 1;
              const Icon = step.icon;
              return (
                <div
                  key={key}
                  ref={getRowRef(index)}
                  className="flex items-center gap-2 py-0.5 text-sm [contain:layout_style]"
                >
                  {tc && isComposioToolName(tc.name) ? (
                    <TimelineComposioIcon toolCall={tc} userId={userId} />
                  ) : (
                    <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  {anyRunning && isLast ? (
                    <ShimmerLabel className="text-sm">{step.verb}</ShimmerLabel>
                  ) : (
                    <span className="text-sm text-foreground/80">{step.verb}</span>
                  )}
                  <span className={chipClass}>{step.chip}</span>
                </div>
              );
            })}
            {bottomPad > 0 && <div aria-hidden="true" style={{ height: bottomPad }} />}
            {stats.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1.5">
                {stats.map((stat) => (
                  <span key={stat.file} className="inline-flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-foreground/75">{stat.file}</span>
                    {stat.added !== undefined && <DeltaChip value={stat.added} kind="added" />}
                    {stat.removed !== undefined && <DeltaChip value={stat.removed} kind="removed" />}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

/** One technical-timeline row's Composio platform badge — resolves branding
 *  live only for rows currently inside the visible viewport slice. */
function TimelineComposioIcon({
  toolCall,
  userId,
}: {
  toolCall: ToolCall;
  userId: string | null;
}) {
  const branding = useComposioBranding(userId, toolCall);
  return <ComposioToolBadge branding={branding} size={14} />;
}
