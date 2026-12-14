"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ToolCall } from "@/types";
import { useConversationStore } from "@/stores";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { useExecutionFor, useExecutionMessages } from "@/lib/agent/execution-hub";
import {
  SimpleToolTimeline,
  ToolTimeline,
} from "@/components/assistant-ui/elements";
import { deriveTimeline } from "@/lib/agent-tool-steps";
import { friendlyStep } from "@/lib/agent-friendly-steps";
import { resolveEffectiveToolCall } from "@/lib/agent/tool-umbrella";
import { isComposioToolName, useComposioBranding } from "@/lib/composio/branding";
import { ComposioToolBadge } from "./tool-results/composio-branding";
import { useAuthStore } from "@/stores/auth-store";
import { ListTree, X } from "lucide-react";

/**
 * TimelineSidebar — the conversation's whole working session as a DOCKED
 * right sidebar (not a popup dialog): a fixed-height, scrollable panel that
 * updates in real time as the agent works.
 *
 * Every tool call across every assistant turn becomes one step. The panel
 * reads the live chat store, so streaming tools appear the moment they
 * start — and while a turn runs, the list auto-follows the newest step.
 *
 * In "simple" display mode the same session is retold as plain sentences
 * (agent-friendly-steps.ts) — no verbs, chips, or +/- stats.
 *
 * The FIXED SCROLL AREA: the steps list lives in a `flex-1 min-h-0
 * overflow-y-auto` container — the panel NEVER grows unboundedly with the
 * conversation; long sessions scroll inside the fixed area.
 */
const TIMELINE_PAGE_SIZE = 60;

export const TimelineSidebar = memo(function TimelineSidebar({ onClose }: { onClose?: () => void }) {
  // Merged message source: the live execution's store when the viewed
  // conversation has a running agent (its events keep flowing regardless of
  // navigation), otherwise the global chat store.
  const currentConversationId = useConversationStore((s) => s.currentConversationId);
  const execSummary = useExecutionFor(currentConversationId);
  const messages = useExecutionMessages(execSummary?.id ?? null);
  const displayMode = useToolDisplayStore((s) => s.mode);
  const isSimple = displayMode === "simple";
  const scrollRef = useRef<HTMLDivElement>(null);
  // Composio branding is user-scoped only through the vault-decrypted key
  // (the catalog load) — the resolved maps are shared.
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const [visibleLimit, setVisibleLimit] = useState(TIMELINE_PAGE_SIZE);

  useEffect(() => {
    setVisibleLimit(TIMELINE_PAGE_SIZE);
  }, [currentConversationId]);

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

  const hiddenCount = Math.max(0, totalCount - visibleLimit);
  const sliceStart = hiddenCount;

  const { visibleSteps, visibleFriendlySteps, visibleFriendlyRunning } = useMemo(() => {
    if (isSimple) {
      const slice = brandable.slice(sliceStart);
      return {
        visibleSteps: [] as typeof derivedSteps,
        visibleFriendlySteps: slice.map((tc) => friendlyStep(resolveEffectiveToolCall(tc))),
        visibleFriendlyRunning: slice.map(
          (tc) => tc.status === "running" || tc.status === "pending",
        ),
      };
    }
    const slice = derivedSteps.slice(sliceStart);
    return {
      visibleSteps: slice.map((step, offset) => {
        const tc = brandable[sliceStart + offset];
        return tc && isComposioToolName(tc.name)
          ? { ...step, iconNode: <TimelineComposioIcon toolCall={tc} userId={userId} /> }
          : step;
      }),
      visibleFriendlySteps: [],
      visibleFriendlyRunning: [],
    };
  }, [isSimple, brandable, derivedSteps, sliceStart, userId]);

  // REAL-TIME AUTO-FOLLOW: while a turn runs and new steps arrive, keep the
  // newest step in view (the user watches progress, not a stale crop). When
  // nothing is running the scroll position is left alone.
  const stepsCount = totalCount;
  const prevCountRef = useRef(stepsCount);
  useEffect(() => {
    if (stepsCount !== prevCountRef.current) {
      prevCountRef.current = stepsCount;
      if (anyRunning && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }
  }, [stepsCount, anyRunning]);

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

      {/* The FIXED SCROLL AREA — the list scrolls inside this bounded
          container instead of enlarging the panel forever. */}
      <div
        ref={scrollRef}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 py-3"
        role="region"
        aria-label="Tool timeline steps"
      >
        {hiddenCount > 0 && (
          <div className="mb-2 flex items-center justify-center gap-2 px-2">
            <button
              type="button"
              onClick={() => setVisibleLimit((n) => n + TIMELINE_PAGE_SIZE)}
              className="text-muted-foreground hover:text-foreground hover:bg-accent/50 rounded-md border border-border/60 px-2.5 py-1 text-xs font-medium transition-colors"
            >
              Show {Math.min(TIMELINE_PAGE_SIZE, hiddenCount)} earlier ({hiddenCount} hidden)
            </button>
            {hiddenCount > TIMELINE_PAGE_SIZE && (
              <button
                type="button"
                onClick={() => setVisibleLimit(totalCount)}
                className="text-muted-foreground/80 hover:text-foreground px-1.5 py-1 text-xs transition-colors"
              >
                Show all
              </button>
            )}
          </div>
        )}
        {totalCount === 0 ? (
          <p className="text-muted-foreground px-3 py-6 text-center text-[13px]">
            The agent hasn&apos;t used any tools in this conversation yet.
          </p>
        ) : isSimple ? (
          <SimpleToolTimeline
            steps={visibleFriendlySteps}
            stepRunning={visibleFriendlyRunning}
            streaming={anyRunning}
            open={true}
            onOpenChange={() => undefined}
            restingLabel={restingLabel}
            activeLabel="Working"
            filesChanged={filesChanged}
            className="max-w-none"
            embedded
          />
        ) : (
          <ToolTimeline
            steps={visibleSteps}
            visibleSteps={visibleSteps.length}
            streaming={anyRunning}
            open={true}
            onOpenChange={() => undefined}
            restingLabel={restingLabel}
            activeLabel="Working"
            stats={stats}
            className="max-w-none"
            embedded
          />
        )}
      </div>
    </div>
  );
});

/** One technical-timeline row's Composio platform badge — resolves branding
 *  live (catalog load / search-result harvest) so the row re-brands itself
 *  when the real platform identity lands (PRD §18–§23, §25). Simple-mode
 *  rows show no per-tool icons, so they need no badge. */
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
