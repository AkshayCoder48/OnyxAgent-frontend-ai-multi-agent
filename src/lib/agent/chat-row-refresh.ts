import type { ChatMessage } from "@/types/chat";

/**
 * REFRESH-ROW MERGE — the canonical-record rule for chat repaints.
 *
 * THE OVERNIGHT-REVERT BUG this module closes (2026-12-09): returning to a
 * finished background run showed old interrupted progress → completed →
 * completed again → REVERTED to the old interrupted progress. The final
 * revert was a two-step freeze:
 *
 *   1. STALE RESPONSE: a refresh whose DB read STARTED before the landing
 *      resolved AFTER the landing's own repaint — its pre-landing snapshot
 *      (a partial, still-streaming copy) applied unversioned.
 *   2. PROTECTION FREEZE: the live-timeline protection then kept that stale
 *      partial over the SETTLED row on every later refresh — the store's
 *      copy said isStreaming with parts, so the DB's landed truth lost, and
 *      the revert became permanent.
 *
 * The merge rule here is the PRD's canonical-state rule at row level:
 * a settled DB row is TERMINAL and always wins over any in-memory copy; the
 * store's live version is only kept while the DB row itself is still
 * streaming (the processor genuinely owns mid-stream state). Callers pair
 * this with a sequence guard so a stale response never applies at all
 * (see refreshConversationRows in use-chat.ts).
 */

export interface MergeRefreshedArgs {
  /** DB rows mapped to chat messages, in DB order. */
  mapped: ChatMessage[];
  /** Message ids whose DB row is STILL streaming (is_streaming === true). */
  dbStillStreaming: ReadonlySet<string>;
  /** The store's current paint (may hold live streamed state). */
  liveRows: ChatMessage[];
}

/** Merge a fresh DB read with the store's live rows.
 *
 *  · A row still streaming in the DB keeps the store's live copy (the
 *    processor's in-memory state is ahead of any throttled checkpoint).
 *  · A SETTLED row always lands from the DB — terminal state can never be
 *    overwritten by an older in-memory snapshot.
 *  · A live store row with no DB row at all (not checkpointed yet) stays
 *    visible so a mid-run refresh never drops the bubble.
 */
export function mergeRefreshedRows(args: MergeRefreshedArgs): ChatMessage[] {
  const liveProtected = new Map(
    args.liveRows
      .filter((m) => m.isStreaming && (m.parts?.length ?? 0) > 0)
      .map((m) => [m.id, m] as const),
  );
  const next = args.mapped.map((mapped) => {
    const protectedLive = liveProtected.get(mapped.id);
    // PROTECTION IS CONDITIONAL ON THE DB: only rows still streaming in
    // the database may keep their live copy. Once the row is settled the
    // DB is the canonical record — a stale isStreaming store copy must
    // never resurrect itself over the landed final state.
    return protectedLive && args.dbStillStreaming.has(mapped.id) ? protectedLive : mapped;
  });
  const presentIds = new Set(next.map((m) => m.id));
  for (const m of liveProtected.values()) {
    if (!presentIds.has(m.id)) next.push(m);
  }
  return next;
}

/**
 * Sequence guard for asynchronous repaints: the caller bumps a
 * conversation's counter when a refresh STARTS and consults this right
 * before applying — only the newest-initiated refresh may paint. A refresh
 * whose read raced a newer one (started earlier, resolved later) is stale
 * and must be dropped: its snapshot predates whatever the newer refresh
 * already applied.
 */
export class RefreshSequence {
  private seq = new Map<string, number>();

  /** Start a refresh; returns its ticket. */
  begin(conversationId: string): number {
    const next = (this.seq.get(conversationId) ?? 0) + 1;
    this.seq.set(conversationId, next);
    return next;
  }

  /** True when `ticket` is still the newest refresh for the conversation. */
  isCurrent(conversationId: string, ticket: number): boolean {
    return (this.seq.get(conversationId) ?? 0) === ticket;
  }
}
