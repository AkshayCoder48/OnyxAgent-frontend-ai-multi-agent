"use client";

/**
 * DETACHED VIEWER CONTROLS (the background-interruption PRD's §4
 * distinction) — the explicit split between the two things the old single
 * Stop button conflated:
 *
 *   · DISCONNECT (this strip): stop VIEWING. Closes the live event stream +
 *     the adoption poller for this conversation. The execution keeps
 *     running inside the E2B sandbox — refresh/close/navigate were never
 *     different, and this is no different: the viewer is not the owner.
 *     The result still lands (Reconnect, or any reload, re-adopts + replays
 *     from the event cursor).
 *   · CANCEL EXECUTION (the composer's Stop button): the explicit
 *     cancellation — cooperative exec_cancel, completed rounds preserved,
 *     the execution state becomes Cancelled. Unchanged, still the only
 *     thing that stops a run.
 */
import { PlugZap, Unplug } from "lucide-react";
import { useDetachedRunStore } from "@/stores/detached-run-store";
import { useConversationStore } from "@/stores";

export function DetachedViewerControls() {
  const conversationId = useConversationStore((s) => s.currentConversationId);
  const run = useDetachedRunStore((s) => (conversationId ? s.runs[conversationId] : undefined));
  const muted = useDetachedRunStore((s) => (conversationId ? !!s.viewerMuted[conversationId] : false));

  const live = run && (run.status === "running" || run.status === "starting");
  if (!live && !muted) return null; // nothing in flight — no strip

  return (
    <div className="pointer-events-auto mx-auto w-full max-w-3xl px-3 pb-2">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/50 bg-card/70 px-3 py-2 text-xs backdrop-blur-md">
        {muted ? (
          <>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              ⏸ Detached — still running in your E2B sandbox. It keeps working while you are away and the result lands here.
            </span>
            <button
              type="button"
              onClick={() => conversationId && useDetachedRunStore.getState().unmuteViewer(conversationId)}
              className="flex shrink-0 items-center gap-1.5 rounded-md border border-border/60 px-2.5 py-1 font-medium hover:bg-background/60"
              title="Reconnect to the live run — replays every event you missed"
            >
              <PlugZap className="h-3.5 w-3.5" />
              Reconnect
            </button>
          </>
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              This response runs inside your E2B sandbox — closing the app never stops it.
            </span>
            <button
              type="button"
              onClick={() => conversationId && useDetachedRunStore.getState().muteViewer(conversationId)}
              className="flex shrink-0 items-center gap-1.5 rounded-md border border-border/60 px-2.5 py-1 font-medium hover:bg-background/60"
              title="Stop viewing only — the execution keeps running in your sandbox (the Stop button cancels it)"
            >
              <Unplug className="h-3.5 w-3.5" />
              Disconnect
            </button>
          </>
        )}
      </div>
    </div>
  );
}
