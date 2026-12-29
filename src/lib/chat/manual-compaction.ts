"use client";

/**
 * MANUAL COMPACTION EXECUTOR — the composer Compress button's engine.
 *
 * User-directed context management (replacing silent auto compaction):
 *   1. planManualCompaction() picks the oldest messages beyond the recent
 *      tail (the original task is always preserved) and builds the
 *      deterministic extractive digest for them.
 *   2. The dropped rows are deleted from Dexie (tool calls, ratings, chart
 *      specs and search-index rows die with them) and ONE digest row is
 *      inserted at the head of the kept messages — the compacted context
 *      IS what the next request sends to the AI.
 *   3. The live store is rewritten to match, and a short continuation note
 *      is sent to the AI so it anchors on the compacted history (the user
 *      SEES the transition instead of a mystery shrink).
 *
 * The button works at ANY usage level (explicit user intent, not a
 * threshold) and refuses to run while a turn is streaming (a mid-run
 * rewrite would corrupt the in-flight request).
 */
import { planManualCompaction, type CompactableMessage, type ManualCompactionPlan } from "@/lib/agent/context/context-manager";
import { conversationService } from "@/lib/services";
import { useChatStore } from "@/stores/chat-store";
import type { ChatMessage } from "@/types";

export interface CompactConversationInput {
  conversationId: string;
  /** The SELECTED model — its context window sets the compaction budget. */
  model: string;
  /** Measured system+tools weight from the last managed snapshot. */
  fixedTokens: number;
  /** The live store messages (any order). */
  messages: ChatMessage[];
  /** Sent after the rewrite so the AI anchors on the compacted history. */
  sendMessage: (content: string) => void;
}

export interface CompactConversationResult {
  ok: boolean;
  /** Nothing older than the recent tail — no rewrite happened. */
  nothingToCompact?: boolean;
  dropped: number;
  kept: number;
  percentBefore: number;
  percentAfter: number;
  digestId?: string;
  digestPreview?: string;
  error?: string;
}

/** The follow-up turn the AI receives after a compaction. */
export const COMPACTION_NOTICE = (dropped: number, percentBefore: number, percentAfter: number) =>
  `[Context management — ${dropped} earlier message${dropped !== 1 ? "s" : ""} were compacted into the summary note above to fit the model's context window (${Math.round(percentBefore)}% → ${Math.round(percentAfter)}% used). Continue seamlessly from the latest messages — do NOT redo completed work.]`;

export async function compactConversation(
  input: CompactConversationInput,
): Promise<CompactConversationResult> {
  const { conversationId, model, fixedTokens, messages, sendMessage } = input;

  const sorted = [...messages].sort(
    (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
  );
  const history: CompactableMessage[] = sorted
    .filter((m) => m.role === "user" || m.role === "assistant")
    .filter((m) => (m.content ?? "").trim().length > 0)
    .map((m) => ({ id: m.id, role: m.role, content: m.content ?? "" }));

  const plan: ManualCompactionPlan = planManualCompaction({
    history,
    model,
    fixedTokens,
  });

  if (plan.dropIds.length === 0) {
    return {
      ok: false,
      nothingToCompact: true,
      dropped: 0,
      kept: plan.keepIds.length,
      percentBefore: plan.ratioBefore * 100,
      percentAfter: plan.ratioAfter * 100,
    };
  }

  try {
    // 1 — delete the dropped rows (artifacts die with them).
    const deleted = await conversationService.deleteMessagesByIds(
      conversationId,
      plan.dropIds,
    );

    // 2 — insert the digest at the head of the kept window. The anchor is
    // the first kept row that still exists in Dexie (the first user
    // message may be among the kept but pre-date a compaction digest from
    // an earlier compress — any kept anchor works, we only need to sort
    // before it).
    const keptSorted = sorted.filter((m) => plan.keepIds.includes(m.id));
    const anchor =
      keptSorted.find((m) => m.role === "user") ?? keptSorted[0];
    let digestId: string | undefined;
    if (anchor) {
      digestId = await conversationService.insertContextDigest(
        conversationId,
        plan.digest,
        anchor.id,
      );
    }

    // 3 — rewrite the live store to match: drop the compacted rows, splice
    // the digest in at its position (before the anchor).
    const droppedSet = new Set(plan.dropIds);
    const digestMessage: ChatMessage | null = digestId
      ? {
          id: digestId,
          role: "user",
          content: plan.digest,
          timestamp: anchor
            ? new Date(anchor.timestamp.getTime() - 1)
            : new Date(),
          conversationId,
        }
      : null;
    const next: ChatMessage[] = [];
    for (const m of sorted) {
      if (droppedSet.has(m.id)) continue;
      if (digestMessage && anchor && m.id === anchor.id) {
        next.push(digestMessage);
      }
      next.push(m);
    }
    if (digestMessage && (!anchor || !sorted.some((m) => m.id === anchor.id))) {
      next.unshift(digestMessage);
    }
    useChatStore.getState().replaceAllMessages(next);

    // 4 — send the continuation note to the AI: the compacted history is
    // what rides on this turn (the user sees the transition).
    sendMessage(COMPACTION_NOTICE(deleted.length, plan.ratioBefore * 100, plan.ratioAfter * 100));

    return {
      ok: true,
      dropped: deleted.length,
      kept: plan.keepIds.length,
      percentBefore: plan.ratioBefore * 100,
      percentAfter: plan.ratioAfter * 100,
      digestId,
      digestPreview: plan.digest.slice(0, 160),
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      dropped: 0,
      kept: plan.keepIds.length,
      percentBefore: plan.ratioBefore * 100,
      percentAfter: plan.ratioAfter * 100,
      error,
    };
  }
}
