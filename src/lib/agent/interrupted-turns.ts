/**
 * INTERRUPTED-TURN HANDOFF STORE (background-execution PRD §5/§6/§10).
 *
 * The send routing is now: NORMAL CHAT FIRST — a configured provider runs
 * the in-browser agent loop (live streaming, no sandbox UI). When such a
 * foreground turn is interrupted by a refresh, a navigation or the tab
 * closing, the browser-owned fetch dies. This store records the turn's
 * dispatch context at send time so the reattach effect can, ON RETURN,
 * hand the remaining turn to the E2B sandbox (exactly one dispatch — the
 * background continuation UI then follows the normal detached-run
 * lifecycle: "Onyx is working…", landing, See Raw).
 *
 * Scope guards (why this never leaks):
 *   · One pending record per (user, conversation) — a new foreground
 *     send replaces it; an explicit Stop deletes it (a stopped turn is
 *     user-cancelled, never re-dispatched).
 *   · The handoff only fires when an interrupted streaming row exists in
 *     the conversation (a completed/failed/stopped turn's rows are
 *     settled → nothing to continue → the record is cleared).
 *   · The record never persists a decrypted provider key: it stores the
 *     provider ROW id; the key is re-resolved (and re-fails honestly)
 *     at handoff time.
 */
import { nanoid } from "nanoid";
import type { Table } from "dexie";
import type { InterruptedTurnProvider, InterruptedTurnRow } from "@/lib/db";
import { getDB } from "@/lib/db";

export type { InterruptedTurnProvider, InterruptedTurnRow };


function interruptedTurnsTable(): Table<InterruptedTurnRow, string> {
  return getDB().interrupted_turns;
}

export function interruptedTurnId(userId: string, conversationId: string): string {
  return `${userId}:${conversationId}`;
}

/** Record (replace) the turn that is about to run in the foreground. */
export type PendingTurnInput = Omit<
  InterruptedTurnRow,
  "id" | "user_id" | "conversation_id" | "status" | "created_at" | "updated_at"
>;

export async function recordPendingTurn(
  userId: string,
  conversationId: string,
  turn: PendingTurnInput,
): Promise<void> {
  const now = Date.now();
  const id = interruptedTurnId(userId, conversationId);
  try {
    await interruptedTurnsTable().put({
      ...turn,
      id,
      user_id: userId,
      conversation_id: conversationId,
      status: "pending",
      created_at: now,
      updated_at: now,
    });
  } catch {
    // best-effort — without a record an interrupted turn simply settles
    // silently (the pre-handoff behavior); never block the send.
  }
}

/** The conversation's pending (unconsumed) interrupted turn, if any. */
export async function getPendingTurn(
  userId: string,
  conversationId: string,
): Promise<InterruptedTurnRow | null> {
  try {
    const row = await interruptedTurnsTable().get(interruptedTurnId(userId, conversationId));
    return row && row.status === "pending" ? row : null;
  } catch {
    return null;
  }
}

/** Mark consumed — the handoff dispatched (or definitively failed). */
export async function consumePendingTurn(
  userId: string,
  conversationId: string,
  status: "handed_off" | "failed",
): Promise<void> {
  try {
    await interruptedTurnsTable().update(interruptedTurnId(userId, conversationId), {
      status,
      updated_at: Date.now(),
    });
  } catch {
    // best-effort — a stale consumed marker can never re-fire a handoff
    // because the handoff also requires an interrupted streaming row.
  }
}

/** Delete the record (explicit Stop, settled conversation, new send). */
export async function clearPendingTurn(
  userId: string,
  conversationId: string,
): Promise<void> {
  try {
    await interruptedTurnsTable().delete(interruptedTurnId(userId, conversationId));
  } catch {
    // best-effort
  }
}

/** A fresh unique id (used by callers that key external records). */
export const newTurnMarkerId = (): string => `iturn_${nanoid(10)}`;
