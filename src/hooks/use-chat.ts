"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { nanoid } from "nanoid";
import type { AgentTurnOptions } from "@/lib/agent/runtime";
import { respondToAskUser } from "@/lib/agent/runtime";
import { aiProviderService, conversationService, settingsService } from "@/lib/services";
import { stripUploadTags } from "@/lib/uploads/registry";
import { useChatStore, useAuthStore } from "@/stores";
import type {
  AskUserAnswer,
  AskUserQuestion,
  ChatMessage,
  ChatMessageFile,
} from "@/types";
import { useConversationStore, useResearchStore } from "@/stores";
import { messageOwnershipVerified, logChatIntegrity } from "@/lib/chat/integrity";
import { useDetachedRunStore } from "@/stores/detached-run-store";
import {
  AUTO_ROUTER_PROVIDER_ID,
  type RouterCandidate,
} from "@/lib/auto-router";
import { notifyConversationsChanged } from "@/lib/chat-events";
import {
  executionHub,
  useExecutionById,
  useExecutionFor,
  useExecutionMessages,
  useExecutionChatValue,
  type ExecutionRecord,
} from "@/lib/agent/execution-hub";
import { chatCompletionsUrl, listUsableProviders, resolveProviderForModel } from "@/lib/agent/provider-resolution";
import { kiloAnonProvider } from "@/lib/agent/kilo-anon";
import {
  recordProofEvent,
  recordProofStatus,
} from "@/lib/agent/execution-proof";
import { mergeRefreshedRows, RefreshSequence } from "@/lib/agent/chat-row-refresh";
import { CONVERSATION_WINDOW_SIZE } from "@/hooks/use-conversations";
import {
  ASK_BEFORE_EXEC_PROMPT,
  detectAskFirstIntent,
  useAskBeforeExecMode,
} from "@/lib/agent/ask-before-exec";

/** A message the user typed while the agent was busy. Held outside the chat
 *  history until the drainer ships it. */
export interface QueuedMessage {
  id: string;
  content: string;
  fileIds?: string[];
  files?: ChatMessageFile[];
}

interface UseChatOptions {
  conversationId?: string | null;
  onConversationCreated?: (conversationId: string) => void;
}

// The system-prompt base for every turn: the Onyx AI framework prompt.
// Onyx AI is OnyxAgent's native agent framework — and the ONLY framework;
// there is no framework selection anymore, so this preset is always used
// unless the user enables a custom system-prompt override in settings.
//
// CRITICAL: the prompt MUST instruct the AI to use the FUNCTION-CALLING
// API (not text) to invoke tools (see the original long comment in git
// history).
// Beta V1.2 — mandatory web research + inline citations. Appended to every
// turn's system prompt so the agent ALWAYS grounds factual answers in a live
// web search and cites sources with [n] markers.
const WEB_RESEARCH_DIRECTIVE = `## Web Research & Citations (MANDATORY)
- For EVERY user message that involves facts, current events, technology, documentation, versions, prices, names, or anything verifiable, you MUST call the web_search tool BEFORE answering. NEVER answer such questions purely from memory — search first, then answer from the results.
- The web_search results are NUMBERED (1, 2, 3 …). Cite them inline in your answer with bracket markers like [1] or [2], placed immediately after the claim they support. Example: "Transformers scale well with data and compute[1], though attention is quadratic[2]."
- Every non-trivial factual claim in your answer should carry at least one [n] citation marker. Never invent citation numbers — only cite numbers that exist in the search results you received.
- Use web_fetch to deep-read a promising result when a short snippet is not enough.
- Purely creative tasks (write a story, refactor this file) do not need citations — but anything you state as fact does.`;

// Onyx AI — OnyxAgent's native agent framework (renamed from the legacy
// "pydantic_ai" option; stored values are normalized on read). This is THE
// framework prompt: Onyx AI is the only framework the app uses.
// EXPORTED for the Settings → Agent Settings system-prompt editor (the
// "Insert default" button seeds the textarea with the baseline so users can
// customize FROM it instead of from a blank page).
export const ONYX_AI_SYSTEM_PROMPT = `You are an AI agent built with Onyx AI — OnyxAgent's native agent framework. You have access to tools that you can call to help the user.
Follow Onyx AI conventions:
- Call tools using the FUNCTION-CALLING API when they would help answer the user's request. NEVER write tool calls as text (e.g. "Action: run_terminal Input: {...}"). ALWAYS use the tool-calling mechanism.
- Structure your responses clearly with markdown
- When using tools, explain what you're doing briefly
- Handle errors gracefully and suggest alternatives
- Be precise and type-safe in your reasoning

UPLOADED FILES: when the user attaches files, their message carries machine-readable tags like <user_uploaded_file file_id="abc123" name="report.pdf" mime_type="application/pdf" size="1204"/> (internal protocol — never quote the tag back). Every attached file is ALREADY STAGED inside your sandbox at uploads/<file_id>/<original-name> — e.g. read_file with path uploads/abc123/report.pdf. list_folder "uploads" shows what is staged. Use your native file tools (read_file / read_file_section / run_terminal) on those paths directly; do not claim a file is unavailable before checking its staged path.

EVIDENCE RULES (your narration is never proof of execution): every completion claim requires a matching successful tool result earlier in this run. Claiming a file was uploaded/verified/tested/packaged/built/deployed without the corresponding tool output is a false report — if the operation was only requested, acknowledged, or timed out, say exactly that ("the upload was acknowledged but no verified completion came back"). A tool acknowledgment is not a tool result. When a browser tool times out, treat it as NOT completed until a follow-up result note confirms otherwise.`;

/** Wait (bounded) for the persisted auth store to hydrate on a cold reload.
 *  The orphaned-turn adoption effect must not bail before the user id
 *  exists — an instant bail froze interrupted turns forever (the reported
 *  "stuck after closing the app" symptom). */
async function waitForAuthUser(timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = useAuthStore.getState() as { authResolved?: boolean; user?: { id?: string } | null };
    if (state.authResolved) return state.user?.id ?? null;
    await new Promise((r) => setTimeout(r, 300));
  }
  const state = useAuthStore.getState() as { user?: { id?: string } | null };
  return state.user?.id ?? null;
}

// ── Detached (E2B sandbox) run helpers ─────────────────────────────────────
// Shared by the live detached send path (runDetachedTurn) and the
// reattach-on-return orphan effect below.

/** Rewrite the conversation's rows into the chat store — the live progress
 *  + landing refresh for detached runs (only when the user is viewing the
 *  conversation). */
// STALE-RESPONSE GUARD (the overnight-revert fix, 2026-12-09): a refresh
// whose DB read STARTED before a landing (or any newer refresh) can
// resolve AFTER it — an unversioned apply would repaint the pre-landing
// snapshot over the landed state. Only the newest-INITIATED refresh for a
// conversation may paint; the losers drop their snapshots on the floor.
const rowRefreshSeq = new RefreshSequence();

async function refreshConversationRows(conversationId: string, userId: string): Promise<void> {
  const ticket = rowRefreshSeq.begin(conversationId);
  try {
    // WINDOWED REFRESH: same tail window the open path hydrates — the
    // landing repaint only ever concerns the conversation's newest rows
    // (a 5,000-message conversation used to fully re-materialize here on
    // every detached-run landing).
    const refreshed = await conversationService.getMessagesTail(
      conversationId,
      CONVERSATION_WINDOW_SIZE,
      userId,
    );
    const { conversationMessageToChatMessage } = await import("@/lib/conversation-to-chat");
    if (
      (useConversationStore.getState().currentConversationId ?? null) === conversationId
    ) {
      if (!rowRefreshSeq.isCurrent(conversationId, ticket)) {
        // A newer refresh was initiated before this response resolved —
        // this snapshot is STALE by definition; applying it could revert
        // the paint to pre-landing data (the reported overnight revert).
        return;
      }
      const mapped = refreshed.map((row) =>
        conversationMessageToChatMessage({
          id: row.id,
          conversation_id: row.conversation_id,
          role: row.role,
          content: row.content,
          created_at: row.created_at,
          tool_calls: row.tool_calls,
          user_rating: row.user_rating,
          rating_count: row.rating_count,
          files: row.files,
          thinking: (row as { thinking?: string | null }).thinking,
          reasoning: (row as { reasoning?: string | null }).reasoning,
          parts: (row as { parts?: unknown[] | null }).parts as
            | import("@/types").MessagePart[]
            | null
            | undefined,
          generation: (row as { generation?: ChatMessage["generation"] }).generation,
          is_streaming: (row as { is_streaming?: boolean }).is_streaming,
          exec_summary: (row as { exec_summary?: ChatMessage["execSummary"] }).exec_summary,
        }),
      );
      // LIVE-TIMELINE PROTECTION, MADE CONDITIONAL ON THE DB (the
      // protection-freeze half of the overnight revert): the store's live
      // copy of a row is only kept while the DB row itself is STILL
      // streaming — the processor genuinely owns mid-stream state then.
      // Once a row is settled, the DB record is terminal and canonical: a
      // stale isStreaming store copy can never resurrect itself over the
      // landed final state (mergeRefreshedRows encodes the rule).
      const dbStillStreaming = new Set(
        refreshed
          .filter((row) => (row as { is_streaming?: boolean }).is_streaming === true)
          .map((row) => row.id),
      );
      const next = mergeRefreshedRows({
        mapped,
        dbStillStreaming,
        liveRows: useChatStore.getState().messages,
      });
      useChatStore.setState({ messages: next });
    }
  } catch {
    // best-effort — rows refresh on the next poll / load instead
  }
}

// (writeBubbleStatus — REMOVED. It wrote status/placeholder text INTO the
// message row's parts; the PRD's response-integrity rules (§3) require
// loading indicators to live OUTSIDE the assistant content and never
// persist as the final message. The ActivityBar's live caption narrates
// every background state now.)

/**
 * DETACHED-LANE CHECKPOINTER (PRD §3 "persist generated content
 * incrementally"): the foreground loop checkpoints its streamed message to
 * Dexie every ~2.5s (runtime.ts's saveAgentCheckpoint), but the DETACHED
 * lane — where every E2B turn actually runs — had NO such writer: the
 * bubble row stayed EMPTY in Dexie for the whole run, so a mid-run
 * refresh rendered a blank bubble and the landing's preserve-the-streamed
 * -state evidence never triggered (the reported "The run completed
 * without producing a response." over a full streamed answer). This
 * checkpointer gives the detached lane the same throttled incremental
 * persistence: every ~2.5s of streamed events, the adopted bubble's
 * CURRENT streamed state (content, reasoning, tool cards, parts) is
 * upserted as an is_streaming checkpoint. Serialized writes (each waits
 * for the previous); failures are non-fatal (the next tick retries).
 */
function makeDetachedCheckpointer(
  store: { getState: () => { messages: ChatMessage[] } },
  userId: string,
  conversationId: string,
): {
  /** Throttled (~2.5s) — the steady-state SSE checkpoint. */
  checkpoint: (messageId: string | null) => void;
  /** IMMEDIATE + awaited — the FINALIZING write (flushBeforeLand): the
   *  complete streamed state lands in Dexie before the landing reads it.
   *  Serialized behind any in-flight throttled write; bypasses the
   *  throttle (the run is over — there is no "later tick" to wait for). */
  flushNow: (messageId: string | null) => Promise<void>;
  /** PERMANENT STOP — the adoption has landed. No later tick may ever
   *  write again: a trailing SSE event (the bridge draining its tail
   *  after the landing) fires checkpoint() one last time, and its write
   *  would OVERWRITE the landed row with the exec store's mid-replay
   *  state — the reported "enter the ui after the bg run finished and it
   *  deletes all the reasoning and text, keeps only the tool call". */
  dispose: () => void;
} {
  let lastAt = 0;
  let disposed = false;
  let chain: Promise<void> = Promise.resolve();
  const write = async (messageId: string): Promise<void> => {
    if (disposed) return;
    const msg = store.getState().messages.find((m) => m.id === messageId);
    if (!msg || msg.isStreaming === false || msg.isHydrating === true) return;
    const { conversationService } = await import("@/lib/services");
    // NEVER CLOBBER A LANDED ROW — the exec store's message keeps
    // isStreaming:true forever on the sandbox lane (the terminal
    // response.completed event is deliberately unmapped, so nothing
    // settles the store-side flag), which made the store-side guard
    // above blind exactly when it mattered: the landing had already
    // rewritten the Dexie row (is_streaming:false + the full response),
    // and the trailing checkpoint then OVERWROTE it with the thinner
    // in-flight state. The DEXIE row is the landing's exclusive property
    // once it is settled — a checkpoint may only ever write while the row
    // still says it is streaming.
    // NEVER RESURRECT A DELETED ROW (the regenerate+refresh duplicate
    // fix, 2026-12-20): when the row is GONE (a regenerate deleted the
    // doomed tail mid-write), saveAgentCheckpoint's upsert would RECREATE
    // it as an is_streaming shell — the deleted response then reappears
    // above the regenerated one after the next refresh. A missing row is
    // treated exactly like a settled one: hands off.
    const currentRow = await conversationService
      .getMessageById(messageId)
      .catch(() => null);
    if (!currentRow || (currentRow as { is_streaming?: boolean }).is_streaming !== true) {
      return;
    }
    await conversationService.saveAgentCheckpoint(
      conversationId,
      userId,
      messageId,
      {
        content: msg.content ?? "",
        thinking: msg.thinking || undefined,
        reasoning: msg.reasoning || undefined,
        parts: msg.parts ?? [],
        toolCalls: (msg.toolCalls ?? []).map((tc) => ({
          id: tc.id,
          name: tc.name,
          args: (tc.args ?? {}) as Record<string, unknown>,
          result: tc.result,
          status: tc.status === "running" ? "running" : tc.status === "error" ? "error" : "completed",
        })),
        isStreaming: true,
      },
    );
  };
  return {
    checkpoint: (messageId) => {
      if (!messageId || !conversationId || disposed) return;
      const now = Date.now();
      if (now - lastAt < 2_500) return;
      lastAt = now;
      chain = chain.then(() => write(messageId)).catch(() => {
        // non-fatal — the next tick (or the landing) retries
      });
    },
    flushNow: (messageId) => {
      if (!messageId || !conversationId || disposed) return Promise.resolve();
      const p = chain.then(() => write(messageId));
      chain = p.catch(() => undefined);
      return p;
    },
    dispose: () => {
      disposed = true;
      // Let any in-flight write finish; the Dexie guard inside write()
      // already refuses to touch a settled row, so the drained write is
      // at worst a no-op.
      chain = Promise.resolve();
    },
  };
}

/** After a detached adoption lands, the exec store's bubble must SHOW the
 *  landed state and stop "working": the sandbox lane never emits the
 *  processor's terminal events (response.completed is deliberately
 *  unmapped), so the store-side message stays isStreaming:true with the
 *  mid-replay view — the live paint then contradicts the database (the
 *  reported "enter the ui after the bg run finished and it deletes all
 *  the reasoning and text, keeps only the tool call"). The LANDED Dexie
 *  row is the authority — sync the store's copy from it, best-effort. */
async function settleExecBubbleFromRow(
  execution: { store: { getState: () => { updateMessage: (id: string, updater: (m: ChatMessage) => ChatMessage) => void } } },
  bubbleId: string | null,
  conversationId: string,
  userId: string,
): Promise<void> {
  if (!bubbleId) return;
  try {
    const { conversationService } = await import("@/lib/services");
    const row = await conversationService.getMessageById(bubbleId);
    if (!row) return; // messages deleted mid-run — nothing to show
    const { conversationMessageToChatMessage } = await import("@/lib/conversation-to-chat");
    const landed = conversationMessageToChatMessage(
      row as Parameters<typeof conversationMessageToChatMessage>[0],
    );
    execution.store.getState().updateMessage(bubbleId, (m) => ({
      ...m,
      ...landed,
      isStreaming: false,
    }));
  } catch {
    // best-effort — the DB read path repaints the view anyway
  }
}

/** Map sandbox runner stream events → the processor vocabulary: the shared,
 *  unit-tested mapper lives in lib/agent/sandbox-stream-events.ts (imported
 *  below) so the live send path and the reattach-on-return path feed the
 *  processor identically. */


/**
 * Backendless chat hook — now a thin adapter over the ExecutionHub.
 *
 * ARCHITECTURE (the "navigation never aborts" contract):
 *   - The HUB (module singleton) owns every agent execution: its headless
 *     message store, its event processor, its E2B background consumer / fg
 *     fetch. Executions survive component unmounts, chat switches, route
 *     changes and settings navigation — only the explicit Stop button
 *     cancels one.
 *   - This hook SUBSCRIBES to the execution for the conversation the user
 *     is viewing (creating executions on send). Unmounting merely
 *     unsubscribes the UI.
 *   - `messages` is the merged view: the live execution's store when one
 *     exists, otherwise the global chat store (DB-painted history).
 */
export function useChat(options: UseChatOptions = {}) {
  const { conversationId, onConversationCreated } = options;
  // SELECTOR-BASED SUBSCRIPTIONS (render isolation): the previous
  // no-selector destructure re-rendered every useChat consumer on ANY chat/
  // conversation store field change. Only the exact fields read here are
  // subscribed; actions are stable store references (never re-render).
  const currentConversationIdFromStore =
    useConversationStore((s) => s.currentConversationId);
  const clearMessages = useChatStore((s) => s.clearMessages);
  const setCurrentTodoTurnId = useResearchStore((s) => s.setCurrentTurnId);
  const resetTodoTurn = useResearchStore((s) => s.reset);

  // The execution this hook STARTED (new-chat turns run before the
  // conversation exists — the registry can't key them yet).
  const activeExecIdRef = useRef<string | null>(null);
  // (2026-12-21 bug-hunt) REGEN/EDIT TRANSITION SENTINEL — closes the TOCTOU
  // window: regenerate/editUserMessage run a LONG async preamble (network
  // stopDetachedRun + Dexie deletes) BEFORE their replacement turn's
  // doSend, while isProcessing stays false. A Send during that window
  // dispatched a SECOND concurrent turn (two runners in one sandbox slot /
  // interleaved rows) — the exact double-dispatch the one-run guard exists
  // to prevent. Set synchronously at the top of the replacement flow,
  // checked in doSendGuarded, cleared right before the replacement send.
  const turnTransitionRef = useRef<string | null>(null);
  const [activeExecId, setActiveExecId] = useState<string | null>(null);

  // ── EXECUTION SUBSCRIPTION ─────────────────────────────────────────────
  const viewConversationId = currentConversationIdFromStore ?? conversationId ?? null;
  const convExec = useExecutionFor(viewConversationId);
  const activeExecSummary = useExecutionById(activeExecId);
  // STREAMING ISOLATION (PRD §7): this hook's OWN execution may only render
  // while the view is the genuine NEW-CHAT state (null) AND the execution
  // itself has no conversation identity yet — the first-turn window before
  // `conversation_created` re-keys it. Once the user leaves (switched to
  // another conversation, or hit New Chat), the old conversation's live
  // stream must NOT render under the new view's header/sidebar/URL — it
  // keeps streaming + persisting to ITS OWN conversation in the background
  // (the hub never aborts on navigation). Before this guard, switching to a
  // conversation with no running execution made the fallback render the
  // previous chat's stream under the new chat's chrome.
  const execSummary =
    convExec ??
    (viewConversationId === null && (activeExecSummary?.conversationId ?? null) === null
      ? activeExecSummary
      : undefined);
  const messages = useExecutionMessages(execSummary?.id ?? null);
  const execPendingQuestions = useExecutionChatValue<AskUserQuestion[] | null>(
    execSummary?.id ?? null,
    (s) => s.pendingQuestions,
    null,
  );
  const execRateLimitStatus = useExecutionChatValue<string | null>(
    execSummary?.id ?? null,
    (s) => s.rateLimitStatus,
    null,
  );
  const execProcessing = useExecutionChatValue<boolean>(
    execSummary?.id ?? null,
    (s) => s.isProcessing,
    false,
  );
  const isProcessing = execSummary?.status === "running" && execProcessing;

  // STABLE MERGED MESSAGE READER (streaming-perf PRD): regenerate /
  // editUserMessage previously closed over `messages` in their deps — every
  // store flush (~30–60×/sec while streaming) gave the callbacks NEW
  // identities, cascading through ChatContainer → MessageItem props and
  // defeating MessageItem's React.memo for EVERY message in the list (the
  // dominant streaming lag on long threads). Both callbacks only ever run
  // on a user click (and are blocked while a turn is live), so reading the
  // store imperatively at call time is equally fresh — while the callback
  // identity stays stable across every flush.
  const execIdForMerged = execSummary?.id ?? null;
  const getMergedMessages = useCallback((): ChatMessage[] => {
    const execStore = execIdForMerged ? executionHub.getStore(execIdForMerged) : null;
    if (execStore) return execStore.getState().messages;
    return useChatStore.getState().messages;
  }, [execIdForMerged]);

  // Outbound queue: messages typed while a turn is in flight. Held here (not
  // in the chat history) so the UI can surface them as cancellable "pending"
  // entries above the input.
  const messageQueueRef = useRef<QueuedMessage[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const modelRef = useRef<string | null>(null);
  const providerIdRef = useRef<string | null>(null);
  const temperatureRef = useRef<number | null>(null);
  const thinkingEffortRef = useRef<"low" | "medium" | "high" | null>(null);

  // Track the active conversation id in the research store so todo events
  // route to the right turn bucket. The prompt-box todo dock is TEMPORARY
  // and chat-scoped (PRD §10): entering ANY conversation state — switching
  // A → B, opening a chat, or starting a new chat — starts with an EMPTY
  // dock, so the previous chat's todos can never bleed into the view and
  // stale todos from a previous session are never rehydrated into it.
  // (Dexie todo_lists stays untouched — it is the model's own cross-refresh
  // plan state for its manage_todo rounds, and the message-embedded
  // TodoPreview tables render from their own per-message snapshots.)
  const prevTodoTurnRef = useRef<string | null>(null);
  useEffect(() => {
    const turnId = currentConversationIdFromStore ?? conversationId ?? null;
    const prevTurnId = prevTodoTurnRef.current;
    prevTodoTurnRef.current = turnId;
    setCurrentTodoTurnId(turnId);
    if (turnId && prevTurnId === null) {
      const migrated = useResearchStore.getState().migrateTurn("default", turnId);
      const active = executionHub.getFor(turnId);
      if (active?.status === "running" || migrated.length > 0) {
        return;
      }
    }
    if (turnId && executionHub.getFor(turnId)?.status === "running") {
      return;
    }
    resetTodoTurn(turnId ?? undefined);
  }, [currentConversationIdFromStore, conversationId, setCurrentTodoTurnId, resetTodoTurn]);

  // Tell the hub which conversation this UI is viewing (persist-snapshot
  // gate + finish-time sync-back target).
  useEffect(() => {
    executionHub.setViewed(currentConversationIdFromStore ?? conversationId ?? null);
    return () => {
      executionHub.setViewed(null);
    };
  }, [currentConversationIdFromStore, conversationId]);

  // Clear the local active-execution pointer once the execution ends (the
  // registry keeps the terminal summary until unregister).
  useEffect(() => {
    if (activeExecId && execSummary && execSummary.id === activeExecId && execSummary.status !== "running") {
      activeExecIdRef.current = null;
      setActiveExecId(null);
    }
  }, [activeExecId, execSummary]);

  /**
   * Load the provider config + system prompt for the current user. Called
   * fresh from `doSend` so model/provider overrides picked up via the
   * setters are honored.
   */
  const buildTurnOptions = useCallback(
    async (
      userId: string,
      message: string,
      fileIds?: string[],
      emit?: (event: import("@/types").WSEvent) => void,
      /** SUBMIT-TIME conversation identity (PRD §6/§8): captured by the
       *  caller AT SEND TIME from the selection SSOT — never re-derived
       *  from render scope here, where a switch mid-await would silently
       *  re-aim the turn at another conversation. */
      convId?: string | null,
    ): Promise<AgentTurnOptions | null> => {
      // PARALLEL PREP (real-time latency pass 2026-12-08): settings + the
      // project-context package are INDEPENDENT of provider resolution —
      // kick both off NOW (the dynamic imports + Dexie reads overlap the
      // provider/key work instead of extending the time-to-first-token
      // sequentially). Both are awaited at their original points below;
      // neither can reject before that (the awaits attach in the same
      // tick), so no unhandled-rejection window opens.
      const settingsPromise = settingsService.get(userId);
      const contextPromise = (async () => {
        try {
          const { buildProjectContextPackage } = await import("@/lib/projects/context-package");
          const { useProjectsStore } = await import("@/lib/projects/store");
          const activeProjectId = useProjectsStore.getState().activeProjectId;
          return await buildProjectContextPackage(
            convId ?? null,
            message,
            activeProjectId ? { projectId: activeProjectId } : {},
          );
        } catch {
          // best-effort — the base system prompt still ships
          return null;
        }
      })();

      // Provider resolution — the SAME shared contract as subagents
      // (resolveApiConfig), via
      // lib/agent/provider-resolution (endpoint-migration PRD §2/§8):
      //
      //   LEGACY-CLASSIC GUARD — stale text.pollinations.ai (Classic) rows
      //   self-heal (repoint-to-gen / delete) and are NEVER returned, so the
      //   retired Classic endpoint — which answers the "…isn't on the
      //   Classic API" 404 for gen-catalog models — is unreachable from the
      //   main chat too, everywhere.
      //
      //   MODEL-FIRST — the chat store's selectedModel resolves together
      //   with the provider that OFFERS it; a stale selectedProviderId
      //   pointing at a deleted/legacy row can never send the selected
      //   model to a gateway that doesn't serve it. (The model picker sets
      //   model + owning provider atomically, so the two only diverge when
      //   the provider row went stale — exactly the case model-first
      //   recovers.)
      //
      // NOTE (stale "OnyxAI" ghost fix): no load-ALL fallback. The old
      // `db.ai_providers.toArray()` fallback pulled rows belonging to OTHER
      // (obsolete/transient) user ids — deleted legacy seed rows could ride
      // a turn on the wrong provider. An honest empty list errors below.
      const providers = await listUsableProviders(userId);
      // ZERO-CONFIG DEFAULT (sandbox-native PRD): a user with NO AI provider
      // no longer hits a hard refusal — the turn runs on the built-in
      // ANONYMOUS KILO gateway, executed from INSIDE the E2B sandbox (the
      // gateway is not browser-CORS-callable, so doSend's fork forces the
      // detached lane whenever a sandbox key exists — personal or the
      // server's managed E2B_API_KEY).
      const zeroConfig = providers.length === 0 ? kiloAnonProvider() : null;
      // SINGLE SOURCE OF TRUTH (model-desync PRD): the chat store's
      // `selectedModel` / `selectedProviderId` are authoritative. The refs are
      // a fast mirror kept in sync by setModel/setProviderId — read both with
      // the store winning so a selection made through ANY writer (popover,
      // restore, subagent) is what this request actually uses.
      const storeSelection = useChatStore.getState();
      const modelOverride = storeSelection.selectedModel ?? modelRef.current;
      const providerOverrideId = storeSelection.selectedProviderId ?? providerIdRef.current;

      // ── AUTO ROUTER ────────────────────────────────────────────────────
      // The routing sentinel (picked in the model popover when >1 provider
      // exists) means "route EVERY round across all eligible providers"
      // instead of resolving one. Candidates = every ACTIVE provider with at
      // least one model + an API key, ONE candidate per provider (its first
      // model — bounded by design so routing stays cheap + comparable).
      // With ≤1 usable candidate the router degrades to the normal
      // single-provider path below (providers[0] IS that candidate).
      // NOTE (background turns): they are router-unaware — they resolve
      // opts.provider ONCE at turn start, so an auto-router background turn
      // runs entirely on the first candidate. Accepted limitation (the
      // per-round routing lives in the foreground runtime, runtime.ts).
      let routerCandidates: RouterCandidate[] | null = null;
      if (providerOverrideId === AUTO_ROUTER_PROVIDER_ID) {
        // PARALLEL KEY DECRYPTION (latency pass): one IndexedDB+crypto
        // read per candidate, all at once — the old sequential loop paid
        // their latencies additively before the first provider request.
        const candidates: RouterCandidate[] = (
          await Promise.all(
            providers.map(async (row): Promise<RouterCandidate | null> => {
              // ACTIVE rows only — listUsableProviders returns active +
              // inactive (the guard's contract); routing stays on
              // providers the user hasn't disabled.
              if (!row.is_active) return null;
              const firstModel = row.models?.[0];
              if (!firstModel || !row.api_key_encrypted) return null;
              try {
                const apiKey = await aiProviderService.getDecryptedApiKey(row.id);
                if (!apiKey) return null;
                return {
                  key: row.id,
                  model: firstModel,
                  label: row.name,
                  provider: {
                    baseUrl: row.base_url,
                    apiKey,
                    model: firstModel,
                    modelType: row.model_type,
                    toolsEnabled: row.tools_enabled,
                    noPrefix: (row as { no_prefix?: boolean }).no_prefix ?? false,
                    thinkingEnabled:
                      (row as { thinking_enabled?: boolean }).thinking_enabled ?? false,
                    disabledParams:
                      (row as { disabled_params?: string[] }).disabled_params ?? [],
                  },
                };
              } catch {
                // Key decryption failed for THIS provider — skip it; its
                // siblings still route.
                return null;
              }
            }),
          )
        ).filter((c): c is RouterCandidate => c !== null);
        if (candidates.length > 1) routerCandidates = candidates;
      }

      // Resolution chain (first match wins — mirrors subagent-runtime's
      // resolveApiConfig):
      //   1. MODEL-FIRST — the selected model with the provider that OWNS it
      //      (active preferred; inactive still matches when the model lives
      //      only there).
      //   2. the chat store's selectedProviderId (no model picked).
      //   3. first ACTIVE provider → providers[0] (the previous
      //      activeOnly=list semantics).
      //   ZERO-CONFIG — no providers at all: the anonymous Kilo default
      //   replaces the whole chain (model = the default free-tier id).
      let resolvedProvider: AgentTurnOptions["provider"];
      if (zeroConfig) {
        resolvedProvider = {
          baseUrl: zeroConfig.baseUrl,
          apiKey: zeroConfig.apiKey,
          model: zeroConfig.model,
          toolsEnabled: true,
        };
      } else {
        const selectedProvider =
          resolveProviderForModel(providers, modelOverride) ??
          (providerOverrideId != null
            ? providers.find((p) => p.id === providerOverrideId)
            : undefined) ??
          providers.find((p) => p.is_active) ??
          providers[0];
        if (!selectedProvider) {
          emit?.({ type: "error", data: { message: "Selected AI provider not found." } });
          return null;
        }
        const apiKey = await aiProviderService.getDecryptedApiKey(selectedProvider.id);
        // Orphaned-selection recovery (shared contract): adopt the selected
        // model only when the resolved provider OFFERS it — a model id whose
        // provider was deleted/re-synced away falls to the provider's first
        // model instead of a guaranteed-404 id. When the provider lists NO
        // models, the explicit pick stays (best guess — never a hardcoded
        // fallback model; endpoint-migration PRD §4).
        let model = modelOverride ?? "";
        if (model && !(selectedProvider.models ?? []).includes(model)) {
          model = selectedProvider.models?.[0] ?? model;
        }
        if (!model) model = selectedProvider.models?.[0] ?? "";

        // Dev instrumentation (PRD §15).
        if (process.env.NODE_ENV !== "production") {
          console.debug(
            `[useChat] turn provider=${selectedProvider.name} model=${model || "(provider default)"}`,
          );
          if (routerCandidates) {
            console.debug(
              `[useChat] auto-router active: ${routerCandidates.length} candidates — ${routerCandidates
                .map((c) => `${c.label}:${c.model}`)
                .join(" | ")}`,
            );
          }
        }

        resolvedProvider = {
          baseUrl: selectedProvider.base_url,
          apiKey,
          model,
          modelType: selectedProvider.model_type,
          toolsEnabled: selectedProvider.tools_enabled,
          noPrefix: (selectedProvider as { no_prefix?: boolean }).no_prefix ?? false,
          thinkingEnabled:
            (selectedProvider as { thinking_enabled?: boolean }).thinking_enabled ?? false,
          disabledParams:
            (selectedProvider as { disabled_params?: string[] }).disabled_params ?? [],
        };
      }

      // Load user settings (system prompt, auto-approve, etc.) — kicked off
      // in parallel with provider resolution above; awaiting now is free.
      const settings = await settingsPromise;

      // System prompt: user override (if enabled) → Onyx AI framework prompt
      // (Onyx AI is the only framework — no selection anymore).
      const basePrompt =
        (settings.system_prompt_enabled && settings.system_prompt
          ? settings.system_prompt
          : ONYX_AI_SYSTEM_PROMPT) ?? "";
      const parts = [basePrompt.trim()];
      if (basePrompt.trim()) parts.push(WEB_RESEARCH_DIRECTIVE);
      const systemPrompt = parts.filter(Boolean).join("\n\n");

      // ── PROJECT CONTEXT INJECTION (Task 2-d / PRD §7.1+§7.3) ──────────
      // For PROJECT conversations ONLY, append the project context package
      // (name/goal/instructions + budgeted memory + cross-chat retrieval)
      // built by buildProjectContextPackage. General chats are unchanged.
      // Best-effort: a retrieval failure must never block the turn. The
      // projectId hint covers the FIRST turn of a brand-new project chat
      // (its conversation row is created mid-turn, after this point).
      // (Latency pass: the import+build ran in PARALLEL with provider
      // resolution — see settingsPromise above.)
      let finalSystemPrompt = systemPrompt;
      const contextPackage = await contextPromise;
      if (contextPackage) {
        finalSystemPrompt = `${systemPrompt}\n\n${contextPackage}`;
      }

      return {
        userId,
        // The submit-time identity threaded in by the caller — immutable for
        // the whole turn no matter how the selection changes mid-await.
        conversationId: convId ?? null,
        userMessage: message,
        fileIds,
        // AUTO ROUTER: when candidates exist, the fallback `provider` IS the
        // first candidate (same config object) so router-unaware code paths
        // (background turns) and the non-routing degenerate case behave
        // identically; the runtime re-picks per round from
        // `providerCandidates`.
        provider: routerCandidates
          ? routerCandidates[0]!.provider
          : resolvedProvider,
        // ZERO-CONFIG: mark anonymous-default turns so the send fork routes
        // them into the sandbox (the gateway rejects browser CORS).
        ...(zeroConfig ? { providerIsAnonymous: true } : {}),
        ...(routerCandidates ? { providerCandidates: routerCandidates } : {}),
        systemPrompt: finalSystemPrompt,
        temperature: temperatureRef.current,
        thinkingEffort: thinkingEffortRef.current,
        emit: emit ?? (() => {}),
      };
    },
    [],
  );

  /**
   * DETACHED SANDBOX TURN ("close and resume") — the E2B variant of
   * doSend's tail. Instead of running the in-browser agent loop (which
   * dies with the tab), this persists the user message, hands the prompt +
   * history + provider config to the headless runner INSIDE the E2B sandbox
   * (a detached process that survives the app closing — the server resets
   * the sandbox window to 24h on start, and pause/rotation guards protect
   * live runners), then adopts the run live: the placeholder bubble shows
   * progress and the finished work (tool parts + final text) lands in it.
   * Reload / close cannot cut the run — the reattach effect adopts it again
   * from the persisted Dexie row.
   */
  const runDetachedTurn = useCallback(
    async (
      userId: string,
      convId: string,
      execution: ExecutionRecord,
      opts: AgentTurnOptions,
      fileIds?: string[],
      /** Pre-resolved effective workspace key (PRD §5: resolved ONCE per
       *  send in doSend — this lane used to re-resolve it, paying a vault
       *  read + connection check again). Falls back to a fresh resolution
       *  when a legacy caller omits it. */
      resolvedE2BKey?: string | null,
    ) => {
      const { toast } = await import("sonner");
      // ACTIONABLE INFRASTRUCTURE ERRORS: raw backend messages about the
      // Cloudflare free-tier Durable Objects quota say nothing to a user.
      // This exact 500 surfaced in production (2026-12-26) as the whole
      // failure text of a chat turn — map it to what the user can DO about
      // it. (The quota resets at 00:00 UTC; Workers Paid removes the cap.)
      const humanizeFailure = (message: string): string => {
        if (message.includes("Durable Objects free tier")) {
          return (
            "Cloudflare's free-tier daily limit for Durable Objects is used up for today — " +
            "the agent can't run until it resets at midnight UTC. " +
            "You can upgrade the Cloudflare account to Workers Paid ($5/mo, 1M+ requests/day) to remove the cap entirely."
          );
        }
        return message;
      };

      const failTurn = (message: string) => {
        execution.processor.handle({
          type: "error",
          data: { message: humanizeFailure(message) },
        });
        executionHub.finishExecution(execution.id, "failed");
        // RECONCILE WITH THE DB (message-simplification PRD §3): a failed
        // regenerate/edit start must NOT restore an older response — the
        // retired rows are really gone (destructive replace). The refresh
        // just reconciles the live store with the persisted rows so the
        // honest failure notice lands in the right place.
        void refreshConversationRows(convId, userId);
      };

      // ONE detached run per sandbox at a time — a second would overwrite
      // the run config + collide on chat_history.json.
      const active = useDetachedRunStore.getState().runs[convId];
      if (active && (active.status === "running" || active.status === "starting")) {
        failTurn(
          "A sandbox run is already active in this chat — wait for it to finish or press Stop, then send again.",
        );
        return;
      }

      // ── PROVIDER RESOLUTION — the user's own BYOK provider when one is
      // configured, otherwise the built-in KILO ANONYMOUS gateway
      // (zero-configuration sandbox AI — no user provider needed; verified
      // live: anonymous tool-calling + streaming on the :free tier). The
      // sandbox runner calls whichever gateway from INSIDE the sandbox.
      const provider = opts.provider;
      let chatUrl: string;
      let runApiKey: string;
      let runModel: string;
      let runFallbackModels: readonly string[] = [];
      if (opts.providerIsAnonymous) {
        // The zero-config default (buildTurnOptions injected it): use the
        // FULL kilo config including the concrete :free fallback models —
        // the virtual tier id reroutes server-side and concrete ids rotate.
        const kilo = kiloAnonProvider();
        chatUrl = chatCompletionsUrl(kilo.baseUrl);
        runApiKey = kilo.apiKey; // anonymous — no Authorization header
        runModel = kilo.model;
        runFallbackModels = kilo.fallbackModels;
      } else if (provider.baseUrl?.trim()) {
        chatUrl = chatCompletionsUrl(provider.baseUrl, provider.noPrefix);
        runApiKey = provider.apiKey ?? "";
        runModel = provider.model;
      } else {
        const kilo = kiloAnonProvider();
        chatUrl = chatCompletionsUrl(kilo.baseUrl);
        runApiKey = kilo.apiKey; // anonymous — no Authorization header
        runModel = kilo.model;
        runFallbackModels = kilo.fallbackModels;
      }

      // RUNNER PROVIDER (the E2B Cloud Runner PRD §17): read once per turn,
      // at dispatch time — "oar" routes through the user's own runtime
      // (branch below), "e2b" routes the turn through the E2B Cloud Runner
      // (the agent loop executes INSIDE the sandbox; the browser is only an
      // observer), "existing" keeps the default workspace lane. Running
      // jobs are never migrated.
      const { settingsService } = await import("@/lib/services");
      const execMode = await settingsService.getExecutionMode(userId);

      // No E2B key → honest FALLBACK to the in-browser loop (a sandbox run
      // needs a sandbox). The toggle stays on; adding a key in Settings →
      // API Keys makes the next send detached again.
      // E2B CLOUD RUNNER EXCEPTION: when the E2B runner is selected the
      // browser must NEVER silently own the loop (PRD §20) — the REAL E2B
      // key (vault or server env) authorizes the direct bridge, and a
      // missing key is an honest failure, not a foreground fallback.
      let e2bKey: string | null;
      if (execMode === "e2b") {
        e2bKey = await (await import("@/lib/e2b/env-key")).getEffectiveE2BKey(userId);
        if (!e2bKey) {
          failTurn(
            "E2B Cloud Runner is selected but no E2B API key is available — add one in Settings → API Keys → E2B Sandbox (or set E2B_API_KEY on the server).",
          );
          return;
        }
      } else {
        e2bKey =
          resolvedE2BKey !== undefined
            ? resolvedE2BKey
            : await (await import("@/lib/workspace/env-key")).getEffectiveE2BKey(userId);
        if (!e2bKey) {
          toast.warning("No E2B sandbox key — running in this tab instead", {
            description:
              "Add one in Settings → API Keys to run background turns inside your sandbox.",
          });
          execution.processor.handle({
            type: "model_request_start",
            data: { round: 1, generation_id: opts.generationId ?? nanoid() },
          });
          executionHub.runForeground(execution.id, opts);
          return;
        }
      }

      // THE SEED — the FLAT conversation (message-simplification PRD): the
      // DB IS the active conversation — one row per position, no sibling
      // branches, nothing retired hiding in the rows. For regenerate/edit
      // turns (reuseUserMessageId) the seed stops AT the reused prompt —
      // everything that followed it was destructively deleted before this
      // turn started; a normal send seeds the whole list.
      let history: Array<{ role: string; content: string }> = [];
      let userRowId: string | null =
        typeof opts.reuseUserMessageId === "string" ? opts.reuseUserMessageId : null;
      try {
        // WINDOWED FETCH: buildDetachedSeedRows slices the last
        // SEED_MAX_MESSAGES (30) rows anyway — fetching more than a small
        // tail here wasted a full sort + joins per send on large chats.
        const rows = await conversationService.getMessagesTail(convId, 60, userId);
        const { buildDetachedSeedRows, buildDetachedHistory } = await import(
          "@/lib/agent/detached-run"
        );
        const seedRows = buildDetachedSeedRows(rows, {
          reuseUserMessageId: userRowId,
        });
        // PERSISTENT AGENT MEMORY: buildDetachedHistory renders the
        // assistant rows' TOOL parts (name + args + result excerpt) into
        // compact activity blocks — without this the next submission
        // carried text only and the model started every message with no
        // memory of its own tool work (re-reading Onyx.md, re-discovering
        // files, repeating research on every turn).
        history = buildDetachedHistory(seedRows);
      } catch {
        // empty seed (first message) — fine
      }

      // THE USER ROW: a regenerate/edit turn reuses the EXISTING user row
      // (never a second copy of the prompt); a normal send appends one.
      if (!userRowId) {
        try {
          const added = await conversationService.addMessage(convId, userId, {
            role: "user",
            content: opts.userMessage,
            fileIds,
          });
          userRowId = added.id;
        } catch (err) {
          console.warn("[useChat] detached: failed to persist the user message", err);
        }
      }

      // INSTANT WORKING STATE: create and adopt the streaming assistant bubble
      // BEFORE dispatching to the sandbox so the UI transitions to "Working"
      // in 0ms instead of appearing stopped/idle during sandbox boot/deploy.
      let bubbleId: string | null = null;
      try {
        const placeholder = await conversationService.addMessage(convId, userId, {
          role: "assistant",
          content: "",
          parts: [],
        });
        await conversationService.updateMessage(placeholder.id, {
          is_streaming: true,
        } as never);
        bubbleId = placeholder.id;
      } catch (err) {
        console.warn("[useChat] detached: placeholder bubble could not be persisted", err);
      }
      const pendingGenerationId = `pending_${convId}_${Date.now()}`;
      if (bubbleId) {
        execution.processor.adoptStreamingMessage(bubbleId, pendingGenerationId);
      }

      const cleanupFailedPlaceholder = async () => {
        if (!bubbleId) return;
        execution.store.getState().removeMessage(bubbleId);
        try {
          const { getDB } = await import("@/lib/db");
          await getDB().messages.delete(bubbleId);
        } catch {
          // best-effort
        }
      };

      // Dispatch to the sandbox (deploy → run config → detached launch →
      // durable Dexie row + store mirror).
      const { startDetachedRun, adoptDetachedRun } = await import(
        "@/lib/agent/detached-run"
      );

      // ── EXECUTION ROUTER (OAR — Onyx Agent Runtime PRD §3/§16) ─────────
      // Mode "oar" routes NEW turns through the user's own runtime (their
      // phone/PC on this network); the existing lane below stays
      // byte-identical and remains the default. Running jobs are never
      // migrated — the mode is read once per turn, at dispatch time
      // (execMode above, shared with the E2B Cloud Runner gate).
      if (execMode === "oar") {
        const oarConn = await settingsService.getOarConnection(userId);
        const oarServerUrl = oarConn.serverUrl;
        const oarToken = oarConn.token;
        if (!oarServerUrl || !oarToken) {
          await cleanupFailedPlaceholder();
          failTurn(
            "OAR mode is selected but the server URL / auth token is not configured (Settings → Onyx Agent Runtime).",
          );
          return;
        }
        // Same bridgeable-tools + HF resolution the existing lane does.
        const { collectBridgeableTools } = await import("@/lib/agent/browser-tool-bridge");
        const { RUNNER_NATIVE_TOOL_NAMES } = await import("@/lib/workspace/headless-constants");
        let oarBridgeTools: Awaited<ReturnType<typeof collectBridgeableTools>> = [];
        try {
          oarBridgeTools = collectBridgeableTools(new Set(RUNNER_NATIVE_TOOL_NAMES));
        } catch {
          oarBridgeTools = [];
        }
        let oarHfToken: string | null = null;
        let oarHfRepo: string | null = null;
        try {
          oarHfToken = (await settingsService.getDecryptedHfToken(userId)) ?? null;
          const s = await settingsService.get(userId);
          oarHfRepo = (s.hf_repo ?? "").trim() || null;
        } catch {
          oarHfToken = null;
          oarHfRepo = null;
        }

        const { startOarRun, openOarEventStream, bindSharedSandboxSlot } = await import(
          "@/lib/oar/oar-run"
        );
        let oarStarted: Awaited<ReturnType<typeof startOarRun>>;
        try {
          oarStarted = await startOarRun({
            userId,
            conversationId: convId,
            prompt: opts.userMessage,
            systemPrompt: `${opts.systemPrompt ?? ""}${opts.systemPrompt ? "\n\n" : ""}${ASK_BEFORE_EXEC_PROMPT}`,
            chatUrl,
            apiKey: runApiKey,
            model: runModel,
            fallbackModels: runFallbackModels,
            temperature: opts.temperature ?? null,
            history,
            maxRounds: 400,
            appUrl:
              typeof window !== "undefined" && window.location?.origin
                ? window.location.origin
                : "",
            hfToken: oarHfToken,
            hfRepo: oarHfRepo,
            bridgeTools: oarBridgeTools,
            askMode: useAskBeforeExecMode.getState().active,
            oar: { serverUrl: oarServerUrl, token: oarToken },
          });
        } catch (err) {
          await cleanupFailedPlaceholder();
          failTurn(
            `Failed to start the OAR run: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
        if (!oarStarted.ok || !oarStarted.jobId) {
          await cleanupFailedPlaceholder();
          failTurn(`OAR run failed to start: ${oarStarted.error ?? "unknown error"}`);
          return;
        }

        // Claim the placeholder + first generation marker (same as the
        // existing lane — the OAR stream feeds the SAME processors).
        const oarGenerationId = oarStarted.runId;
        if (bubbleId) {
          execution.processor.adoptStreamingMessage(bubbleId, oarGenerationId);
        }
        execution.processor.handle({
          type: "model_request_start",
          data: { round: 1, generation_id: oarGenerationId, model: runModel },
        });

        const { sandboxEventFeeder } = await import("@/lib/agent/sandbox-stream-events");
        const oarFeed = sandboxEventFeeder(execution.processor, oarGenerationId);
        const { makeBridgeDispatcher } = await import("@/lib/agent/bridge-dispatch");
        const oarDispatchBridge = makeBridgeDispatcher({
          userId,
          conversationId: convId,
          sandboxId: oarStarted.sandboxId,
          processor: execution.processor,
          aiApiKey: runApiKey,
        });
        const oarCheckpoint = makeDetachedCheckpointer(execution.store, userId, convId);

        const oarResult = await adoptDetachedRun({
          userId,
          conversationId: convId,
          messageId: bubbleId,
          sandboxId: oarStarted.sandboxId,
          getLiveStreamedState: () => {
            const msgs = execution.store.getState().messages;
            const mine = [...msgs].reverse().find((m) => m.role === "assistant");
            if (!mine) return null;
            return {
              content: mine.content ?? "",
              thinking: mine.thinking ?? "",
              parts: (mine.parts ?? []) as import("@/types").MessagePart[],
            };
          },
          isCancelled: () => false,
          isPaused: () => isRunPaused(convId),
          // THE OAR EVENT SOURCE: the runtime's SSE stream replaces the
          // app's serverless bridge; every consumer downstream (feeder,
          // bridge dispatcher, checkpointer) is unchanged.
          openEventStream: (onEvent) =>
            openOarEventStream(
              { serverUrl: oarServerUrl, token: oarToken },
              oarStarted.jobId!,
              0,
              onEvent,
              {
                onSandboxId: (sbxId) => {
                  void (async () => {
                    try {
                      const { getEffectiveE2BKey } = await import("@/lib/e2b/env-key");
                      const key = await getEffectiveE2BKey(userId);
                      if (key) bindSharedSandboxSlot(key, sbxId);
                    } catch {
                      /* best-effort binding */
                    }
                  })();
                },
                onSequence: (seq) => {
                  void (async () => {
                    try {
                      const { getDB } = await import("@/lib/db");
                      const row = await getDB().detached_runs.get(oarGenerationId);
                      if (row?.run_config) {
                        await getDB().detached_runs.update(oarGenerationId, {
                          run_config: {
                            ...row.run_config,
                            oar_last_sequence: seq,
                          } as unknown as Record<string, unknown>,
                        });
                      }
                    } catch {
                      /* resume cursor persistence is best-effort */
                    }
                  })();
                },
              },
            ),
          flushBeforeLand: async () => {
            execution.processor.flush();
            await oarCheckpoint.flushNow(bubbleId);
          },
          onEvent: (ev) => {
            oarFeed(ev);
            oarDispatchBridge(ev);
            oarCheckpoint.checkpoint(bubbleId);
          },
          onProgress: async (st) => {
            recordProofStatus(st);
            useDetachedRunStore.getState().patchRun(convId, {});
            await refreshConversationRows(convId, userId);
          },
        });
        oarCheckpoint.dispose();
        if (!oarResult.cancelled && bubbleId) {
          await settleExecBubbleFromRow(execution, bubbleId, convId, userId);
        }
        executionHub.finishExecution(
          execution.id,
          oarResult.status === "completed" ? "completed" : "failed",
        );
        await refreshConversationRows(convId, userId);
        return;
      }

      let started: Awaited<ReturnType<typeof startDetachedRun>>;
      try {
        const { collectBridgeableTools } = await import("@/lib/agent/browser-tool-bridge");
        const { RUNNER_NATIVE_TOOL_NAMES } = await import("@/lib/workspace/headless-constants");
        let bridgeTools: Awaited<ReturnType<typeof collectBridgeableTools>> = [];
        try {
          bridgeTools = collectBridgeableTools(new Set(RUNNER_NATIVE_TOOL_NAMES));
        } catch {
          bridgeTools = [];
        }
        // NATIVE HF WORKSPACE TOOLS (v20 — "commit to hf" with no browser):
        // resolve the decrypted token + optional repo override from the
        // vault at dispatch so the runner can execute push_workspace /
        // retrieve_workspace natively. Failure is non-fatal: the run
        // simply keeps those tools bridged to the open app session.
        let hfToken: string | null = null;
        let hfRepo: string | null = null;
        try {
          const { settingsService } = await import("@/lib/services");
          hfToken = (await settingsService.getDecryptedHfToken(userId)) ?? null;
          const settings = await settingsService.get(userId);
          hfRepo = (settings.hf_repo ?? "").trim() || null;
        } catch {
          hfToken = null;
          hfRepo = null;
        }
        started = await startDetachedRun({
          userId,
          conversationId: convId,
          // RUNNER PROVIDER STAMP (the E2B Cloud Runner PRD): "e2b"
          // submits through the E2B-direct bridge (the agent loop executes
          // inside the sandbox itself); the default stays on the workspace
          // lane. The key was resolved per-lane above (the REAL E2B key
          // for "e2b", the workspace sentinel otherwise).
          runner: execMode === "e2b" ? "e2b" : "cloudflare",
          prompt: opts.userMessage,
          // ASK-BEFORE-EXECUTE (detached lane): the runner's prompt is the
          // SHORT framework prompt — it never carried the ask_user contract
          // (only the fg runtime's toolKnowledgeBase did). Append the shared
          // section so the model learns the SAME field in both lanes, and
          // flag the user's mode so the runner-side gate applies the
          // no-bypass rule to sandbox-native tools too.
          systemPrompt: `${opts.systemPrompt ?? ""}${opts.systemPrompt ? "\n\n" : ""}${ASK_BEFORE_EXEC_PROMPT}`,
          chatUrl,
          apiKey: runApiKey,
          model: runModel,
          fallbackModels: runFallbackModels,
          temperature: opts.temperature ?? null,
          history,
          maxRounds: 400,
          // PRD §5: the pre-resolved key rides along — startDetachedRun no
          // longer re-resolves it.
          e2bKey,
          appUrl:
            typeof window !== "undefined" && window.location?.origin
              ? window.location.origin
              : "",
          hfToken,
          hfRepo,
          bridgeTools,
          askMode: useAskBeforeExecMode.getState().active,
        });
      } catch (err) {
        await cleanupFailedPlaceholder();
        failTurn(
          `Failed to start the sandbox run: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return;
      }
      if (!started.ok) {
        await cleanupFailedPlaceholder();
        failTurn(`Sandbox run failed to start: ${started.error ?? "unknown error"}`);
        return;
      }

      // Re-key the already-visible placeholder bubble to the real runId so
      // every streamed round, tool card and token lands in this SAME message.
      const generationId = started.runId;
      // CLAIM the placeholder row BEFORE the first generation event (the
      // reattach path's pattern): the streamed timeline renders into THIS
      // bubble — never a second row spawned below it, and never an
      // orphaned "working" bubble the landing has to clean up. The claim
      // resets the row to an empty slate; every streamed event appends
      // into it. (Adopting FIRST also means the model_request_start below
      // REUSES this row instead of creating its own.)
      if (bubbleId) {
        execution.processor.adoptStreamingMessage(bubbleId, generationId);
      }
      execution.processor.handle({
        type: "model_request_start",
        data: { round: 1, generation_id: generationId, model: runModel },
      });

      // REAL-TIME EVENT BRIDGE (V2 PRD §4/§5): the SSE stream forwards the
      // runner's events (reasoning.delta, response.delta, tool.started,
      // tool.result, round markers) into the processor THROUGH THE SAME
      // MAPPER the reattach path uses — the detached turn renders exactly
      // like a foreground one (reasoning blocks, tool cards, streamed
      // text). No background-card framing on an ordinary send: the
      // execution just feels like normal streaming.
      const { sandboxEventFeeder } = await import("@/lib/agent/sandbox-stream-events");
      const feed = sandboxEventFeeder(execution.processor, generationId);
      // BROWSER BRIDGE: bridged registry tools (ask_user, memories, skills,
      // MCP, custom tools) execute in THIS tab; their results write back
      // into the sandbox where the runner's poll picks them up.
      const { makeBridgeDispatcher } = await import("@/lib/agent/bridge-dispatch");
      const dispatchBridgeCall = makeBridgeDispatcher({
        userId,
        conversationId: convId,
        sandboxId: started.sandboxId,
        processor: execution.processor,
        aiApiKey: runApiKey,
      });

      // VIEWER-ONLY POLL LOOP (V2 PRD §3/§10): the execution runs inside
      // the E2B sandbox as a detached process — this loop only POLLS its
      // durable record (exec_get) as a watchdog for the terminal landing
      // (the run survives refresh, close, offline by itself). The live
      // view comes from onEvent; the poll never writes streamed content.
      // INCREMENTAL CHECKPOINT (PRD §3): every ~2.5s of streamed events the
      // adopted bubble's state lands in Dexie — a mid-run refresh renders
      // the checkpointed partial, and the landing's preserve-the-streamed
      // -state evidence has real rows to find.
      const checkpointStreamed = makeDetachedCheckpointer(execution.store, userId, convId);
      const result = await adoptDetachedRun({
        userId,
        conversationId: convId,
        messageId: bubbleId,
        sandboxId: started.sandboxId,
        isCancelled: () => false,
        isPaused: () => isRunPaused(convId),
        // FINALIZING (the missing-tail fix): drain the SSE, push the
        // processor's buffered deltas into the store, then persist the
        // store's COMPLETE streamed message as the final checkpoint —
        // the landing's settle-in-place then keeps the FULL answer, not
        // the ≤2.5s-stale throttled copy.
        flushBeforeLand: async () => {
          execution.processor.flush();
          await checkpointStreamed.flushNow(bubbleId);
        },
        // LIVE-STATE SOURCE (the 0.5s-wipe fix): the landing reads the
        // in-memory streamed message directly — independent of the
        // flushBeforeLand Dexie round-trip, which is best-effort.
        getLiveStreamedState: () => {
          const msgs = execution.store.getState().messages;
          const mine = [...msgs].reverse().find((m) => m.role === "assistant");
          if (!mine) return null;
          return {
            content: mine.content ?? "",
            thinking: mine.thinking ?? "",
            parts: (mine.parts ?? []) as import("@/types").MessagePart[],
          };
        },
        onEvent: (ev) => {
          feed(ev);
          dispatchBridgeCall(ev);
          checkpointStreamed.checkpoint(bubbleId);
        },
        onProgress: async (st) => {
          recordProofStatus(st);
          // ADOPTION HEARTBEAT (workspace-lock fix, MASTER PRD Part 10):
          // every poll tick re-confirms this run is alive so its workspace
          // lock lease stays fresh — a stale run must never keep the
          // filesystem locked after the AI stops.
          useDetachedRunStore.getState().patchRun(convId, {});
          // The poll NEVER rewrites the streaming row's parts (that would
          // clobber the streamed timeline the processor owns) —
          // refreshConversationRows protects live streaming rows and only
          // repaints the settled ones. The landing rewrites the row
          // authoritatively at terminal.
          await refreshConversationRows(convId, userId);
        },
      });
      // NEVER-CLOBBER + PAINT CONSISTENCY (the bg-landing wipe fix): the
      // landing owns the row now — stop the checkpointer (a trailing SSE
      // tick must not overwrite the landed row with the exec store's
      // thinner in-flight copy) and settle the exec store's bubble with
      // the LANDED state BEFORE finishExecution syncs the global store.
      checkpointStreamed.dispose();
      if (!result.cancelled && bubbleId) {
        await settleExecBubbleFromRow(execution, bubbleId, convId, userId);
      }
      executionHub.finishExecution(
        execution.id,
        result.status === "completed" ? "completed" : "failed",
      );
      await refreshConversationRows(convId, userId);
    },
    [],
  );

  const doSend = useCallback(
    async (
      content: string,
      fileIds?: string[],
      files?: ChatMessageFile[],
      turnOpts?: {
        /** Regenerate / edit-and-resend: the turn reuses the EXISTING user
         *  message row (no second copy of the prompt is inserted) — the old
         *  reply and its continuation were destructively deleted before the
         *  turn started, so the fresh reply re-appends in the SAME position. */
        reuseUserMessageId?: string;
      },
    ) => {
      const userId = useAuthStore.getState().user?.id;
      if (!userId) {
        console.warn("[useChat] sendMessage called without an authenticated user.");
        return;
      }

      // ── SUBMIT-TIME OWNERSHIP (PRD §6) ───────────────────────────────────
      // ONE conversation identity for the whole turn, read from the
      // selection SSOT AT SEND TIME — never the render-scope value (the
      // render can lag a switch/New-Chat by a frame; the old closure capture
      // is what shipped messages into the previous conversation).
      const activeChatId = useConversationStore.getState().currentConversationId ?? null;
      // The composer that captured this click renders `conversationId`
      // (its own view of the selection). A disagreement with the store
      // means this send came from a STALE view — block it honestly instead
      // of guessing; the very next click lands on the fresh view. All-null
      // is the legitimate new-chat case (the create path below owns it).
      if (
        activeChatId !== null &&
        !messageOwnershipVerified({
          activeChatId,
          composerChatId: conversationId ?? null,
          contextChatId: activeChatId,
        })
      ) {
        const { toast } = await import("sonner");
        toast.error("The chat just changed — send your message again.");
        return;
      }
      let convId = activeChatId;
      logChatIntegrity("message_submitted", {
        activeChatId,
        composerChatId: conversationId ?? null,
        contextChatId: convId,
      });

      // ── /image — DIRECT IMAGE GENERATION (no text-LLM round-trip) ──────
      // `/image <prompt>` (alias `/img`) bypasses the agent runtime entirely:
      // the prompt goes straight to the Pollinations image endpoint through
      // the same two-step confirmation + /api/pollinations/generate choke-
      // point the media_generation tool uses. Nothing is sent to the chat
      // model, so it works even when no text provider is reachable.
      const imageMatch = content.match(/^\/(?:image|img)\s+([\s\S]+?)\s*$/i);
      if (imageMatch) {
        const { runDirectImageTurn } = await import("@/lib/agent/direct-image-turn");
        await runDirectImageTurn({
          userId,
          prompt: imageMatch[1]!,
          conversationId: convId,
          onConversationCreated,
        });
        return;
      }

      // TAG NORMALIZATION (File Persistence PRD §29): a regenerate-after-
      // refresh re-sends a message whose content may still carry the hidden
      // upload tags. Strip them up front — the fresh tags are appended below
      // exactly once, so a turn can never accumulate duplicate tags.
      content = stripUploadTags(content) || content.trim();

      // ── NATURAL-LANGUAGE ASK-FIRST ACTIVATION (PRD-A; user report ──────
      // 2026-12-23 "search for dog images and let me edit query" did
      // nothing — the model never set ask_user and no gate fired). The
      // detector is DETERMINISTIC and client-side: when the outgoing message
      // itself asks for argument review/confirmation, the ask-before-execute
      // MODE switches on before the turn is dispatched. The no-bypass rule
      // then gates EVERY tool call in the turn (both lanes — the detached
      // run config carries ask_mode, the fg gate reads the same store), so
      // the feature no longer depends on the model noticing anything.
      try {
        const mode = useAskBeforeExecMode.getState();
        if (!mode.active && detectAskFirstIntent(content)) {
          mode.enable("nl_request");
          const { toast } = await import("sonner");
          toast.info(
            "Ask-before-execute enabled for this chat — every tool call will show its arguments for you to review, edit and approve before running. Use /askbeforeexec off to disable.",
          );
        }
      } catch {
        // Non-fatal: the turn proceeds ungated (same posture as the gate).
      }

      // ── CREATE THE EXECUTION FIRST ─────────────────────────────────────
      // The hub owns it from here on: its headless store carries the
      // optimistic user message + every agent event, its consumer/checkpoint
      // loop keeps running no matter where the user navigates. This hook
      // merely subscribes (already done via execSummary above). `convId` is
      // the submit-time identity captured above — immutable for the whole
      // turn (re-keyed by the hub only when the runtime creates the
      // conversation mid-turn).
      const execution: ExecutionRecord = executionHub.createExecution({
        conversationId: convId,
        mode: "foreground",
        // New-chat turns: the runtime creates the conversation mid-turn —
        // notify the host (sidebar refresh) alongside the hub's re-key.
        onConversationCreated,
      });
      // (2026-12-21 hacker-audit) Wire the global isStreaming flag ON turn
      // start — it was only ever set false, so its guards (mount-refresh
      // repaint protection, URL auto-hydration gate) were dead code.
      useChatStore.getState().setStreaming(true);
      activeExecIdRef.current = execution.id;
      setActiveExecId(execution.id);

      const userMessageId = nanoid();
      // REGENERATE / EDIT mode: the user message is ALREADY in the seeded
      // view (the execution store mirrors the global store, which still
      // holds it). Point the processor at the existing id (user_prompt
      // becomes a no-op swap) and skip the optimistic duplicate bubble.
      if (turnOpts?.reuseUserMessageId) {
        execution.processor.setUserMessageId(turnOpts.reuseUserMessageId);
      } else {
        execution.processor.setUserMessageId(userMessageId);
        execution.store.getState().addMessage({
          id: userMessageId,
          role: "user",
          content,
          timestamp: new Date(),
          conversationId: convId || undefined,
          fileIds,
          files,
        });
      }

      // RESOLVE THE WORKSPACE KEY ONCE PER SEND (PRD §5 — round-start
      // latency): the old flow resolved the effective key up to FOUR times
      // per turn (upload staging → detached-mode check → runDetachedTurn →
      // startDetachedRun), each paying a vault read + connection check. ONE
      // promise starts now and is awaited at each consumer, so the
      // provider-options build below overlaps it instead of serializing.
      const e2bKeyPromise: Promise<string | null> = import("@/lib/workspace/env-key").then(
        ({ getEffectiveE2BKey }) => getEffectiveE2BKey(userId),
      );

      // STAGE ATTACHED FILES INTO THE E2B SANDBOX BEFORE DISPATCH (AI
      // Runner Stability PRD §8): the detached runner executes INSIDE the
      // sandbox — every attached file must already be at
      // uploads/<fileId>/<name> when the runner's first read_file runs.
      // Two former failure modes fixed here:
      //   1. the gate was the VAULT key only, while the runner uses the
      //      EFFECTIVE key (server sentinel included) — server-key users
      //      never had files staged at all ("AI not getting uploaded files");
      //   2. the mirror was fire-and-forget and RACED the detached
      //      dispatch — the runner could read_file before the write landed.
      // The canonical browser-side access path (read_uploaded_file) still
      // works without a sandbox.
      if (fileIds && fileIds.length > 0) {
        try {
          const e2bKey = await e2bKeyPromise;
          // E2B RUNNER / NO-CLOUDFLARE USERS: staging falls back to the
          // REAL E2B key (the uploads mirror targets the E2B-direct
          // sandbox with it — mirrorSandboxClient handles both keys). A
          // Cloudflare-less E2B Cloud Runner user otherwise never staged
          // attachments and the sandbox runner could not read files.
          const stageKey =
            e2bKey ?? (await (await import("@/lib/e2b/env-key")).getEffectiveE2BKey(userId));
          if (stageKey) {
            const { getUpload, mirrorUploadToSandbox } = await import("@/lib/uploads/registry");
            // AWAIT: staging completes before the turn is dispatched.
            await Promise.all(
              fileIds.map(async (fid) => {
                try {
                  const record = await getUpload(fid, userId);
                  if (record) await mirrorUploadToSandbox(record, stageKey);
                } catch (err) {
                  console.warn("[useChat] sandbox mirror failed for", fid, err);
                }
              }),
            );
          }
        } catch (err) {
          console.warn("[useChat] failed to check sandbox key for upload mirror:", err);
        }
      }

      // Build the runtime options (loads provider + system prompt). The
      // execution's processor is the emit pipeline; its abort controller is
      // the turn's signal (fg) — both owned by the hub, both surviving
      // navigation.
      //
      // STRUCTURED HIDDEN FILE TAG (File Persistence PRD §7): attached files
      // ride along as machine-readable `<user_uploaded_file file_id="…"
      // name="…" …/>` tags. The tag references the persistent registry record
      // (stable fileId) so the AI can read the file with read_uploaded_file
      // and the renderer reconstructs the attachment chip after a refresh.
      // The tag is NEVER shown to the user (message-item strips it).
      let aiContent = content;
      if (files && files.length > 0) {
        const { buildUploadTags } = await import("@/lib/uploads/registry");
        aiContent = `${content}\n\n${buildUploadTags(files)}`;
      }
      // Submit-time convId threaded in (5th arg) so the turn's context +
      // persistence target can never drift from the verified identity.
      const opts = await buildTurnOptions(
        userId,
        aiContent,
        fileIds,
        execution.processor.handle,
        convId,
      );
      if (!opts) {
        executionHub.finishExecution(execution.id, "failed");
        return;
      }
      // ONE generation identity for the whole turn — the runtime adopts it
      // (opts.generationId) so the early `model_request_start` below (fired
      // during the naming call) and the runtime's own events share a
      // generation and reuse the SAME placeholder assistant message.
      const turnGenerationId = nanoid();
      opts.generationId = turnGenerationId;

      // Regenerate / edit turns reuse the user row — thread it into the
      // runtime options so the fg lane persists no second prompt copy.
      if (turnOpts?.reuseUserMessageId) {
        opts.reuseUserMessageId = turnOpts.reuseUserMessageId;
      }

      // ── DETACHED SANDBOX RUN MODE (V2 persistent execution PRD §2) ──────
      // With an E2B key, EVERY turn executes inside the sandbox as a
      // detached runner: all model API calls + tool operations run in E2B
      // and the frontend is only a real-time viewer — the SSE bridge feeds
      // the runner's events into the SAME processor/UI the fg loop uses
      // (reasoning blocks, tool cards, streamed text), and refresh, close,
      // offline or navigation only detach the viewer, never the execution
      // (the reattach effect replays the full event log and resumes the
      // live stream). The in-browser loop survives ONLY as the no-key
      // fallback. The anonymous zero-config turn without a key fails
      // honestly (the gateway has no browser-CORS lane).
      let detachedMode = useDetachedRunStore.getState().detachedMode;
      if (!detachedMode) {
        const e2bKey = await e2bKeyPromise;
        if (e2bKey) {
          detachedMode = true;
        } else {
          // RUNNER-SELECTED LANES (the E2B Cloud Runner PRD §17): a
          // selected cloud runner owns the turn even without the
          // Cloudflare workspace key — its OWN key gate (real E2B key for
          // the e2b runner, URL+token for OAR) lives in runDetachedTurn and
          // fails honestly there. Without this the turn would silently
          // fall to the in-browser loop while the user believes the cloud
          // runner owns it.
          const { settingsService } = await import("@/lib/services");
          const selectedMode = await settingsService.getExecutionMode(userId);
          if (selectedMode === "oar" || selectedMode === "e2b") {
            detachedMode = true;
          } else if (opts.providerIsAnonymous) {
            execution.processor.handle({
              type: "error",
              data: {
                message:
                  "No AI provider and no Cloudflare Worker connected. Connect Cloudflare in Settings → API Keys → Cloudflare or configure an AI provider in Settings → Agent Settings.",
              },
            });
            executionHub.finishExecution(execution.id, "failed");
            return;
          }
        }
      }
      if (!detachedMode) {
        execution.processor.handle({
          type: "model_request_start",
          data: { round: 1, generation_id: turnGenerationId },
        });
      }
      if (!convId) {
        const isTemporary = useConversationStore.getState().isTemporaryMode;
        const collapsed = content.replace(/\s+/g, " ").trim();
        const finalTitle = isTemporary
          ? "Temporary chat"
          : collapsed.length > 60
            ? `${collapsed.slice(0, 60)}…`
            : collapsed;
        const conv = await conversationService.create(userId, finalTitle, undefined, {
          isTemporary,
        });
        convId = conv.id;
        // The pre-created conversation is what this turn runs against
        // (buildTurnOptions read the conversation id from the RENDER scope,
        // which was still null when this doSend closure captured it).
        opts.conversationId = conv.id;
        // Same event the runtime/background paths emit when THEY create the
        // conversation — the pipeline attaches the id, fixes the URL +
        // sessionStorage (for non-temporary chats), stamps every store message
        // with the id, re-keys the execution, and notifies the host.
        execution.processor.handle({
          type: "conversation_created",
          data: { conversation_id: conv.id },
        });
        // Sidebar + subheader re-render with the new title for saved chats;
        // temporary chats never appear in regular chat history or Hidden Chats.
        if (!isTemporary) {
          notifyConversationsChanged();
        }
      }

      if (detachedMode) {
        await runDetachedTurn(userId, convId!, execution, opts, fileIds, await e2bKeyPromise);
        return;
      }

      // Foreground — the NO-KEY fallback ONLY (with an E2B key every turn
      // is detached above): the fetch lives in the browser page, owned by
      // the hub. It survives route changes/chat switches (nothing aborts
      // it) and ends on completion or explicit Stop. A browser refresh
      // closes fg turns — without a sandbox key there is nothing to
      // continue in, so the row settles silently on the next load.
      executionHub.runForeground(execution.id, opts);
    },
    [buildTurnOptions, conversationId, onConversationCreated, runDetachedTurn],
  );

  // ── HONEST TURN-START FAILURE (the eternal "Thinking" fix) ─────────────
  // ANY exception between createExecution (processing=true → the Thinking
  // spinner starts) and the turn actually running used to reject this async
  // function unhandled — the execution stayed "running" forever and the UI
  // spun eternally (user report 2026-10-21 "stuck at thinking, never
  // generates", with OperationError from getDecryptedApiKey in the global
  // log at the same timestamps). Every step below can throw (vault decrypt,
  // settings load, sandbox mirror, provider resolution) — the wrapper turns
  // any of those into a VISIBLE chat error and finishes the execution, so
  // the spinner always stops and the user always learns what to fix.
  const doSendGuarded = useCallback(
    async (
      content: string,
      fileIds?: string[],
      files?: ChatMessageFile[],
      turnOpts?: { reuseUserMessageId?: string },
    ) => {
      if (turnTransitionRef.current) {
        const { toast } = await import("sonner");
        toast.error(
          "Hold on — the previous response is still being replaced. Try again in a moment.",
        );
        return;
      }
      try {
        await doSend(content, fileIds, files, turnOpts);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[useChat] turn failed to start:", err);
        // The execution created inside doSend may still be running — find
        // the active one for this conversation and settle it honestly.
        const execId = activeExecIdRef.current;
        const record = execId ? executionHub.processorFor(execId) : null;
        if (record) {
          record.handle({
            type: "error",
            data: {
              message: `The message could not be sent: ${message}`,
            },
          });
        } else {
          // No execution (failed before createExecution) — surface a toast
          // so the failure is never silent.
          const { toast } = await import("sonner");
          toast.error(`The message could not be sent: ${message}`);
        }
      }
    },
    [doSend],
  );

  // eslint-disable-next-line react-hooks/exhaustive-deps -- doSend identity is covered below
  const sendChatMessage = useCallback(
    (content: string, fileIds?: string[], files?: ChatMessageFile[]) => {
      // Queue when the agent is busy. The queue is surfaced above the input
      // as pending entries the user can cancel; the drainer effect below
      // pops the head as soon as the agent is idle.
      if (isProcessing) {
        const id = nanoid();
        messageQueueRef.current.push({ id, content, fileIds, files });
        setQueuedMessages([...messageQueueRef.current]);
        return;
      }
      void doSendGuarded(content, fileIds, files);
    },
    [isProcessing, doSendGuarded],
  );

  const cancelQueued = useCallback((id: string) => {
    messageQueueRef.current = messageQueueRef.current.filter((q) => q.id !== id);
    setQueuedMessages([...messageQueueRef.current]);
  }, []);

  const clearQueued = useCallback(() => {
    messageQueueRef.current = [];
    setQueuedMessages([]);
  }, []);

  /**
   * REGENERATE — REPLACE, DON'T FORK (message-simplification PRD §3):
   * re-run the turn that produced an assistant message. The old reply and
   * everything after it are DELETED from Dexie and the live view; the
   * fresh reply re-appends directly after the SAME user prompt, in the
   * SAME conversation position. There is no sibling, no version history,
   * nothing stored that a refresh could resurrect above the new reply.
   * A failed regeneration lands its honest failure in the same position —
   * an older response is never restored as the active message. Blocked
   * while an execution is live; reads the merged message view (execution
   * store or global store — same content either way).
   */
  const regenerate = useCallback(
    (assistantMessageId: string) => {
      if (isProcessing) return;

      const msgs = getMergedMessages();
      const idx = msgs.findIndex((m) => m.id === assistantMessageId);
      if (idx < 0) return;

      // Find the user prompt immediately before this assistant response.
      let userIdx = -1;
      for (let i = idx - 1; i >= 0; i--) {
        if (msgs[i]?.role === "user") {
          userIdx = i;
          break;
        }
      }
      if (userIdx < 0) return;
      const userMsg = msgs[userIdx]!;
      const targetMsg = msgs[idx]!;

      const convId = targetMsg.conversationId ?? conversationId ?? null;
      if (!convId) return;

      // (2026-12-21 bug-hunt) Arm the transition sentinel SYNCHRONOUSLY —
      // the async preamble below (stopDetachedRun + Dexie deletes) can take
      // a while and isProcessing stays false throughout; a Send during that
      // window used to double-dispatch a second turn.
      turnTransitionRef.current = convId;

      // 1. Remove the old reply + its continuation from the LIVE VIEW
      //    (optimistic — the UI replaces immediately).
      const doomed = msgs.slice(idx);
      const global = useChatStore.getState();
      for (const m of doomed) global.removeMessage(m.id);
      const existingExec = executionHub.getFor(convId);
      if (existingExec) {
        // Summaries never carry the store (records stay hub-private) —
        // fetch it via the accessor, mirroring the pattern at line ~1593.
        for (const m of doomed) executionHub.getStore(existingExec.id)?.getState().removeMessage(m.id);
      }

      // 2. Clear any stale localStorage stream ref + persist the replacement
      //    deletion BEFORE re-running, so prior run events/history can NEVER
      //    bleed into the regenerated response.
      void (async () => {
        try {
          const { clearStreamRef } = await import("@/lib/agent/detached-run");
          clearStreamRef(convId);
        } catch {
          // best-effort
        }
        // ZOMBIE-RUN GUARD (the regenerate+refresh duplicate fix,
        // 2026-12-20): isProcessing only reflects executions THIS page
        // knows about. A sandbox run can still be LIVE for the
        // conversation after a refresh (the reattach effect has not
        // adopted it yet, or adoption is pending) — regenerating into it
        // dispatches a SECOND runner into the same sandbox slot, the two
        // runs interleave on chat_history.json, and whichever lands last
        // writes its (older) answer back — the reported "after
        // regenerating a response and refreshing, the response I
        // regenerated FROM reappears above the new one". Stop the live
        // run first; the replacement turn then starts from a clean slot.
        try {
          const { getDetachedRunForConversation, stopDetachedRun } = await import(
            "@/lib/agent/detached-run"
          );
          const userId = useAuthStore.getState().user?.id;
          if (userId) {
            const row = await getDetachedRunForConversation(userId, convId);
            if (row && (row.status === "running" || row.status === "starting") && !row.result_message_id) {
              await stopDetachedRun(userId, convId).catch(() => undefined);
            }
          }
        } catch {
          // best-effort — the send path's own single-run guard still holds
        }
        try {
          const { conversationService } = await import("@/lib/services");
          const removed = await conversationService.deleteMessagesFrom(convId, assistantMessageId);
          // POSITIONAL FALLBACK (the silent no-op anchor miss): when the
          // live-view id no longer matches ANY persisted row (a landing
          // re-keyed it, an adoption replaced it), the id-anchored delete
          // above returns [] WITHOUT deleting anything — the old response
          // survives in Dexie and reappears above the regenerated one
          // after refresh (the exact reported bug). Deleting the tail
          // AFTER the reused user row is positionally equivalent for a
          // regenerate: it removes every response this turn ever had.
          if (removed.length === 0) {
            const fallback = await conversationService.deleteMessagesFrom(convId, userMsg.id, {
              inclusive: false,
            });
            if (fallback.length === 0) {
              console.warn(
                "[useChat] regenerate: no rows were deleted — the old response anchor was not found in the database",
              );
            }
          }
          // STRANDED-BUBBLE CLEANUP (same fix family): a page death during
          // a previous regenerate dispatch leaves an EMPTY settled
          // assistant row (placeholder created, run never dispatched).
          // Sweep those before the replacement turn so they can never
          // stack as "responses" the user cannot interact with.
          await conversationService.deleteEmptyAssistantRows(convId).catch(() => undefined);
        } catch (err) {
          console.warn("[useChat] regenerate: failed to delete the old response", err);
        }
        // Release the sentinel right before the replacement send so the
        // turn itself is not blocked by its own guard.
        turnTransitionRef.current = null;
        doSendGuarded(userMsg.content, userMsg.fileIds, userMsg.files, {
          reuseUserMessageId: userMsg.id,
        });
      })().finally(() => {
        // Failed before the send (stopDetachedRun threw, import broke):
        // never leave the sentinel armed.
        if (turnTransitionRef.current === convId) turnTransitionRef.current = null;
      });
    },
    [isProcessing, getMergedMessages, conversationId, doSendGuarded],
  );

  /**
   * EDIT USER MESSAGE — UPDATE + REPLACE (message-simplification PRD §5):
   * rewrite the user message's content IN PLACE (same row, same position),
   * destructively delete everything that followed it, then generate a new
   * response from the edited prompt. No fork, no retained branch — the
   * old continuation cannot reappear after refresh because its rows no
   * longer exist.
   */
  const editUserMessage = useCallback(
    (userMessageId: string, newContent: string) => {
      if (isProcessing) return;
      const trimmed = newContent.trim();
      if (!trimmed) return;

      const msgs = getMergedMessages();
      const idx = msgs.findIndex((m) => m.id === userMessageId);
      if (idx < 0) return;
      const userMsg = msgs[idx]!;
      if (userMsg.role !== "user") return;
      const convId = userMsg.conversationId ?? conversationId ?? null;
      if (!convId) return;

      // (2026-12-21 bug-hunt) Same transition sentinel as regenerate — the
      // delete preamble below is async and isProcessing stays false.
      turnTransitionRef.current = convId;

      // 1. Optimistic live view: rewrite the prompt's content + drop the
      //    outdated continuation (the assistant reply and everything after).
      const global = useChatStore.getState();
      for (const m of msgs.slice(idx + 1)) global.removeMessage(m.id);
      global.updateMessage(userMessageId, (m) => ({ ...m, content: trimmed }));

      // 2. Persist: the row's content is rewritten in place and everything
      //    after it is atomically deleted — then the new response is
      //    generated reusing the SAME user row (never a second copy).
      void (async () => {
        try {
          const { conversationService } = await import("@/lib/services");
          await conversationService.updateMessage(userMessageId, {
            content: trimmed,
          } as never);
          await conversationService.deleteMessagesFrom(convId, userMessageId, {
            inclusive: false,
          });
        } catch (err) {
          console.warn("[useChat] editUserMessage: failed to persist the edit", err);
        }
        turnTransitionRef.current = null;
        doSendGuarded(trimmed, userMsg.fileIds, userMsg.files, {
          reuseUserMessageId: userMessageId,
        });
      })().finally(() => {
        if (turnTransitionRef.current === convId) turnTransitionRef.current = null;
      });
    },
    [isProcessing, getMergedMessages, conversationId, doSendGuarded],
  );

  /**
   * DELETE FROM HERE (message-simplification PRD §6): remove a message and
   * EVERYTHING after it — from the live view AND Dexie (atomic cascade
   * over the messages, their tool calls, ratings and charts). If the
   * message being deleted is the live bubble of a running generation, the
   * execution is stopped first so a late completion can never re-append
   * the deleted chain. Deletion persists immediately and survives refresh
   * — there is nothing left to rehydrate.
   */
  const deleteFromMessage = useCallback(
    (messageId: string) => {
      const msgs = getMergedMessages();
      const idx = msgs.findIndex((m) => m.id === messageId);
      if (idx < 0) return;
      const target = msgs[idx]!;
      const convId = target.conversationId ?? conversationId ?? null;

      // 1. Stop any LIVE execution whose bubble is in the doomed tail —
      //    a background/sandbox run finishing after the delete must never
      //    recreate the deleted messages. The dual path mirrors
      //    stopGeneration: the detached sandbox runner first (Stop must
      //    kill the sandbox, not just the local execution), then the
      //    in-page execution.
      if (isProcessing && convId) {
        const userId = useAuthStore.getState().user?.id;
        const view = useDetachedRunStore.getState().runs[convId];
        if (view && (view.status === "running" || view.status === "starting") && userId) {
          // The reason marks the run row — the landing then guarantees a
          // late completion NEVER recreates the deleted messages.
          void import("@/lib/agent/detached-run").then((m) =>
            m.stopDetachedRun(userId, convId!, { reason: "messages_deleted" }),
          );
        } else {
          executionHub.stopFor(convId);
        }
      }

      // 2. Optimistic live-view removal.
      const doomed = msgs.slice(idx);
      const global = useChatStore.getState();
      for (const m of doomed) global.removeMessage(m.id);

      // 3. Persist the deletion.
      if (convId && !target.isTemporaryId) {
        void (async () => {
          try {
            const { conversationService } = await import("@/lib/services");
            await conversationService.deleteMessagesFrom(convId, messageId);
          } catch (err) {
            console.warn("[useChat] deleteFromMessage: failed to persist", err);
          }
        })();
      }
    },
    [getMergedMessages, conversationId, isProcessing],
  );

  const sendAskUserResponses = useCallback((answers: AskUserAnswer[]) => {
    // Optimistically hide the panel, then unblock the runtime's wait.
    const convId = useConversationStore.getState().currentConversationId;
    const summary = convId ? executionHub.getFor(convId) : null;
    if (summary) {
      executionHub.getStore(summary.id)?.getState().setPendingQuestions(null);
    } else {
      // No live execution (legacy path) — nothing to clear visually.
    }
    respondToAskUser(answers);
  }, []);

  // ── STOP (explicit user action ONLY) ───────────────────────────────────
  // (E2B pause/resume REMOVED — AI Runner Stability PRD §2: freezing the
  // sandbox VM inside E2B was the legacy durable-filesystem mechanism.
  // Interrupted runs continue via exec_recover on a replacement sandbox.)

  // The paused probe for the adoption loops (both lanes): while paused the
  // poll must not touch the sandbox at all.
  const isRunPaused = useCallback(
    (convId: string | null | undefined) =>
      !!convId && useDetachedRunStore.getState().runs[convId]?.status === "paused",
    [],
  );

  const stopGeneration = useCallback(() => {
    const convId = currentConversationIdFromStore ?? conversationId ?? null;
    // DETACHED (E2B sandbox) RUN FIRST: Stop must kill the sandbox runner
    // (not just the local execution). The adoption loop observes the
    // runner's "stopped" marker, lands the partial work + an honest stopped
    // note, and settles the execution itself.
    if (convId) {
      const view = useDetachedRunStore.getState().runs[convId];
      if (view && (view.status === "running" || view.status === "starting")) {
        const userId = useAuthStore.getState().user?.id;
        if (userId) {
          void import("@/lib/agent/detached-run").then((m) =>
            m.stopDetachedRun(userId, convId!),
          );
          return;
        }
        // (2026-12-21 hacker-audit) COLD-RELOAD STOP: auth hasn't hydrated
        // yet (a refresh + immediate Stop press) — the old code fell
        // through to stopping only the local execution, and the E2B runner
        // kept working, later landing its answer into a chat the user
        // believed was stopped. Wait for auth, then kill the run.
        void (async () => {
          const uid = await waitForAuthUser(10_000);
          if (uid) {
            const m = await import("@/lib/agent/detached-run");
            const stillLive = useDetachedRunStore.getState().runs[convId!];
            if (stillLive && (stillLive.status === "running" || stillLive.status === "starting")) {
              await m.stopDetachedRun(uid, convId!);
            }
          }
        })();
        return;
      }
    }
    // 1. The execution this hook started (new-chat turns may not be keyed
    //    in the registry yet). 2. Otherwise whatever runs for the viewed
    //    conversation. Both routes kill the fg fetch AND the E2B job.
    const activeId = activeExecIdRef.current;
    if (activeId) {
      activeExecIdRef.current = null;
      setActiveExecId(null);
      executionHub.stopExecution(activeId);
    } else {
      executionHub.stopFor(convId);
    }
  }, [conversationId, currentConversationIdFromStore]);

  // ── ORPHANED-TURN SETTLE / DETACHED-RUN REATTACH (reload / re-entry) ────
  // Idempotent: if an execution is already registered for the conversation
  // we simply re-subscribe (the execSummary above). Navigating away NEVER
  // stops it.
  //
  // A browser refresh / app cut while a DETACHED (E2B sandbox) run was in
  // flight is NOT an interruption — the headless runner kept working inside
  // the sandbox (detached process, 24h window, pause-on-timeout guards).
  // On return the persisted Dexie `detached_runs` row (still running) is
  // re-adopted: the interrupted bubble becomes a live status bubble and the
  // finished work lands straight into it. Runs with no live row (the app
  // died before the dispatch completed, or the run already synced) settle
  // silently — no interruption notes in the chat (user directive).
  useEffect(() => {
    const turnId = currentConversationIdFromStore ?? conversationId ?? null;
    if (!turnId) return;
    if (executionHub.getFor(turnId)) return;
    let cancelled = false;
    void (async () => {
      // AUTH-HYDRATION WAIT: on a cold reload the persisted auth store may
      // not have rehydrated when this effect first runs — poll until the
      // store resolves (bounded), or re-adoption never happens.
      const userId = await waitForAuthUser(10_000);
      if (!userId || cancelled) return;
      // A stuck isStreaming (a foreground turn that crashed without clearing
      // it) must not suppress detached-run reattachment for the whole
      // session — at this point NO execution exists for this conversation
      // (checked above), so the flag is stale unless a run for ANOTHER
      // conversation (or a pending new-chat turn) is genuinely live. Clear
      // it and reattach; a live execution elsewhere keeps it true via its
      // own store.
      if (useChatStore.getState().isStreaming) {
        if (executionHub.listRunning().length > 0) return;
        useChatStore.getState().setStreaming(false);
      }
      if (executionHub.getFor(turnId)) return;

      // ── 1) DETACHED-RUN REATTACH — a sandbox run is still in flight. ──
      try {
        const { getDetachedRunForConversation, adoptDetachedRun, readStreamRef } =
          await import("@/lib/agent/detached-run");
        const row = await getDetachedRunForConversation(userId, turnId);
        const liveRow =
          row &&
          (row.status === "running" || row.status === "starting") &&
          !row.result_message_id
            ? row
            : null;
        // LOST-ROW FALLBACK (PRD §7): the Dexie row can be MISSING (its
        // write failed — quota, a locked DB, a failed upgrade; saveRunRow
        // swallows the error) or a STALE settled row from an older run can
        // survive while the new run's row write failed. The localStorage
        // stream ref — written at dispatch and on every streamed event,
        // independent of Dexie — still points at the live run. adopt from
        // it; without this the adoption silently no-op'd and the bubble
        // froze at its checkpoint forever (the reported "only a single
        // reasoning block survived the refresh").
        let fallbackRef: import("@/lib/agent/detached-run").BgStreamRef | null = null;
        if (!liveRow) {
          const ref = readStreamRef(turnId);
          const fresh =
            !!ref?.sandboxId &&
            Date.now() - ref.updatedAt < 30 * 60_000; // BG_STREAM_REF_MAX_AGE_MS
          // ALREADY-LANDED GUARD (the double-completion fix, 2026-12-09):
          // the settled row means that run's landing ALREADY happened —
          // its result_message_id is on the row and the landing cleared
          // the ref. A ref that nonetheless survived (written by the
          // event stream during a prior session's replay) and points at
          // the SAME run must not re-adopt it: the second landing appends
          // a DUPLICATE completed message (the reported "it showed
          // another completed progress — double completion"). Ref-based
          // adoption stays reserved for a run this row doesn't know (a
          // newer dispatch whose row write failed). The landed pointer is
          // dropped for good.
          const refPointsAtLandedRun = !!row && (!ref?.runId || ref.runId === row.id);
          if (fresh && !refPointsAtLandedRun) {
            fallbackRef = ref;
          } else if (ref && refPointsAtLandedRun) {
            try {
              const { clearStreamRef } = await import("@/lib/agent/detached-run");
              clearStreamRef(turnId);
            } catch {
              // best-effort — a stale pointer can never adopt again anyway
            }
          }
        }
        if (liveRow || fallbackRef) {
          // IMMEDIATE RESTORATION (PRD §5): parallelize the tail read, dynamic
          // imports, and optional bridge key lookup so persisted messages and
          // tool cards paint immediately and SSE reconnection starts without
          // waiting on a sequential waterfall.
          const [
            rows,
            { conversationMessageToChatMessage },
            { sandboxEventFeeder },
            { makeBridgeDispatcher },
            reattachAiKey,
          ] = await Promise.all([
            conversationService.getMessagesTail(turnId, 60, userId),
            import("@/lib/conversation-to-chat"),
            import("@/lib/agent/sandbox-stream-events"),
            import("@/lib/agent/bridge-dispatch"),
            Promise.race<string | null>([
              (async () => {
                try {
                  const providers = await listUsableProviders(userId);
                  const active = providers.find((p) => p.is_active) ?? providers[0];
                  return active ? ((await aiProviderService.getDecryptedApiKey(active.id)) ?? null) : null;
                } catch {
                  return null;
                }
              })(),
              new Promise<null>((r) => setTimeout(() => r(null), 200)),
            ]),
          ]);
          const streamingRows = rows.filter(
            (r) =>
              r.role === "assistant" &&
              (r as { is_streaming?: boolean }).is_streaming === true,
          );
          const bubble = streamingRows[streamingRows.length - 1] ?? null;

          // RESUME EXECUTION — register and seed immediately BEFORE opening
          // the background SSE bridge so the user sees persisted content +
          // active lifecycle status right away.
          const execution = executionHub.createExecution({
            conversationId: turnId,
            mode: "background",
            trigger: "resume",
          });
          // Resume adopts a LIVE turn — the isStreaming flag must reflect
          // that (see the foreground mirror above).
          useChatStore.getState().setStreaming(true);
          executionHub.setLifecycleState(execution.id, "RECONNECTING", "reconnecting");
          try {
            execution.store.getState().replaceAllMessages(
              rows.map((r) =>
                conversationMessageToChatMessage({
                  id: r.id,
                  conversation_id: r.conversation_id,
                  role: r.role,
                  content: r.content,
                  created_at: r.created_at,
                  tool_calls: r.tool_calls,
                  user_rating: r.user_rating,
                  rating_count: r.rating_count,
                  files: r.files,
                  thinking: (r as { thinking?: string | null }).thinking,
                  reasoning: (r as { reasoning?: string | null }).reasoning,
                  parts: (r as { parts?: unknown[] | null }).parts as
                    | import("@/types").MessagePart[]
                    | null
                    | undefined,
                  generation: (r as { generation?: ChatMessage["generation"] }).generation,
                  is_streaming: (r as { is_streaming?: boolean }).is_streaming,
                  exec_summary: (r as { exec_summary?: ChatMessage["execSummary"] }).exec_summary,
                }),
              ),
            );
          } catch {
            // best-effort — global store fallback remains active
          }
          // Non-blocking background sync of global rows (never delays SSE open)
          void refreshConversationRows(turnId, userId).catch(() => undefined);

          const resumeGenerationId =
            liveRow?.exec_id ?? liveRow?.id ?? fallbackRef?.runId ?? `resume_${turnId}`;
          if (bubble) {
            execution.processor.adoptStreamingMessage(bubble.id, resumeGenerationId, {
              hydrate: true,
            });
          }
          const feed = sandboxEventFeeder(execution.processor, resumeGenerationId);
          const checkpointStreamed = makeDetachedCheckpointer(execution.store, userId, turnId);
          const flushBeforeLand = async () => {
            execution.processor.flush();
            await checkpointStreamed.flushNow(bubble?.id ?? null);
          };
          const getLiveStreamedState = () => {
            const msgs = execution.store.getState().messages;
            const mine = [...msgs].reverse().find((m) => m.role === "assistant");
            if (!mine) return null;
            return {
              content: mine.content ?? "",
              thinking: mine.thinking ?? "",
              parts: (mine.parts ?? []) as import("@/types").MessagePart[],
            };
          };
          const bridgeDispatch = makeBridgeDispatcher({
            userId,
            conversationId: turnId,
            sandboxId: liveRow?.sandbox_id ?? fallbackRef?.sandboxId ?? null,
            processor: execution.processor,
            aiApiKey: reattachAiKey,
          });
          // OAR REATTACH (Onyx Agent Runtime PRD §10): rows dispatched to
          // the user's own runtime (run_config.oar_job_id) resume from the
          // runtime's event log at the last acknowledged sequence — the
          // SAME replay-then-live contract, through the runtime's SSE
          // instead of the app's serverless bridge. A reconnect NEVER
          // creates a second job.
          let oarSource: { openEventStream?: never } | {
            openEventStream: (onEvent: (ev: never) => void) => (() => void) | null;
          } = {};
          const oarJobId = (liveRow?.run_config as { oar_job_id?: string } | undefined)
            ?.oar_job_id;
          if (oarJobId) {
            try {
              const { settingsService } = await import("@/lib/services");
              const oarConn = await settingsService.getOarConnection(userId);
              const oarUrl = oarConn.serverUrl;
              const oarToken = oarConn.token;
              if (oarUrl && oarToken) {
                const oarAfterSeq =
                  (liveRow?.run_config as { oar_last_sequence?: number } | undefined)
                    ?.oar_last_sequence ?? 0;
                const { openOarEventStream } = await import("@/lib/oar/oar-run");
                oarSource = {
                  openEventStream: ((
                    onEvent: (ev: {
                      i: number;
                      type: string;
                      ts: number;
                      data: Record<string, unknown> | null;
                    }) => void,
                  ) => openOarEventStream(
                    { serverUrl: oarUrl, token: oarToken },
                    oarJobId,
                    oarAfterSeq,
                    onEvent,
                  )) as never,
                };
              }
            } catch {
              // fall back to the app's own SSE bridge below
            }
          }
          const result = await adoptDetachedRun({
            userId,
            conversationId: turnId,
            messageId: bubble?.id ?? null,
            sandboxId: liveRow?.sandbox_id ?? fallbackRef?.sandboxId ?? null,
            getLiveStreamedState,
            // HUB-OWNED CANCELLATION — NOT the effect closure's `cancelled`
            // flag. On a cold reload the conversation store hydrates AFTER
            // this effect first ran; the dep flip fires the cleanup (which
            // flips the closure flag) while the adopt loop is mid-flight —
            // the loop then returned "cancelled", NOTHING landed, and the
            // effect's second run bailed on the already-registered execution
            // (getFor(turnId)) → the run finished in the sandbox but the
            // bubble froze at its checkpoint forever (the reported
            // auto-stop). The loop now dies ONLY on an explicit user stop
            // (stopGeneration → stopExecution → status "stopped") or on its
            // own terminal landing; effect re-runs and unmounts (chat
            // switches never cancel a run — spec §7/§29/§30) re-subscribe
            // via the hub instead.
            isCancelled: () =>
              executionHub.getSummary(execution.id)?.status === "stopped",
            isPaused: () => isRunPaused(turnId),
            fallbackRef,
            flushBeforeLand,
            // OAR rows: the runtime's SSE replaces the app bridge (see the
            // oarSource resolution above); existing rows keep it.
            ...oarSource,
            // THE LIVE/REPLAY BRIDGE: mapped events land in the processor
            // (which owns the claimed bubble) — full-history replay first,
            // then the live tail. browser_tool_call events ALSO ride to the
            // bridge dispatcher (bridged registry tools execute here).
            onEvent: (ev) => {
              feed(ev);
              bridgeDispatch(ev);
              checkpointStreamed.checkpoint(bubble?.id ?? null);
            },
            onProgress: async (st) => {
              recordProofStatus(st);
              // ADOPTION HEARTBEAT (workspace-lock fix, MASTER PRD Part 10):
              // every poll tick re-confirms this run is alive so its
              // workspace lock lease stays fresh.
              useDetachedRunStore.getState().patchRun(turnId, {});
              // The poll NEVER rewrites the claimed bubble's parts (the
              // replay owns the timeline; the empty-bubble liveness line
              // above already covers the pre-replay window).
              await refreshConversationRows(turnId, userId);
            },
          });
          // NEVER-CLOBBER + PAINT CONSISTENCY (the bg-landing wipe fix):
          // stop the checkpointer and settle the exec store's bubble with
          // the LANDED row BEFORE finishExecution syncs the global store.
          checkpointStreamed.dispose();
          if (!result.cancelled) {
            await settleExecBubbleFromRow(execution, bubble?.id ?? null, turnId, userId);
          }
          if (!result.cancelled) {
            executionHub.finishExecution(
              execution.id,
              result.status === "completed" ? "completed" : "failed",
            );
          }
          await refreshConversationRows(turnId, userId);
          return;
        }
      } catch {
        // best-effort — fall through to the silent settle below
      }

      // ── 2) NO LIVE RUN — settle any interrupted streaming rows ────────
      // SILENTLY (user directive 2026-11-14 — the "This task was
      // interrupted…" commentary is gone from the product; the user just
      // continues with a new message).
      try {
        const settledIds = await conversationService.settleInterruptedMessages(turnId);
        // STRANDED-BUBBLE SWEEP (regenerate+refresh fix family, 2026-12-20):
        // after settling, delete settled assistant rows that carry NOTHING
        // (no content / parts / tool calls) — placeholders whose turn died
        // before dispatch. They would otherwise render as empty ghost
        // responses forever.
        const sweptIds = await conversationService.deleteEmptyAssistantRows(turnId);
        if (settledIds.length > 0 || sweptIds.length > 0) {
          await refreshConversationRows(turnId, userId);
        }
        // No live row and no fresh ref reached this point — the localStorage
        // recovery pointer (if any residue) is stale; drop it so it can never
        // trigger a bogus adoption later.
        try {
          const { clearStreamRef } = await import("@/lib/agent/detached-run");
          clearStreamRef(turnId);
        } catch {
          // best-effort
        }
      } catch {
        // best-effort — the rows settle on the next load instead
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentConversationIdFromStore, conversationId]);

  /**
   * Local-only todo action controls (unchanged).
   */
  const sendTodoAction = useCallback(
    (action: "dismiss" | "reset" | "snapshot") => {
      if (action === "dismiss") useResearchStore.getState().dismiss();
      if (action === "reset") {
        const turnId = useResearchStore.getState().currentTurnId ?? "default";
        useResearchStore.getState().reset(turnId);
      }
    },
    [],
  );

  // Stable setters for model / provider / temperature / thinking effort.
  const setModel = useCallback((model: string | null) => {
    modelRef.current = model;
    useChatStore.getState().setSelectedModel(model);
  }, []);
  const setProviderId = useCallback((providerId: string | null) => {
    providerIdRef.current = providerId;
    useChatStore.getState().setSelectedProviderId(providerId);
  }, []);
  const setTemperature = useCallback((temperature: number | null) => {
    temperatureRef.current = temperature;
  }, []);
  const setThinkingEffort = useCallback(
    (effort: "low" | "medium" | "high" | null) => {
      thinkingEffortRef.current = effort;
    },
    [],
  );

  // Drain message queue when processing finishes. Re-runs on the
  // isProcessing flip so a busy turn ending → drains the next one.
  useEffect(() => {
    if (!isProcessing && messageQueueRef.current.length > 0) {
      const next = messageQueueRef.current.shift();
      setQueuedMessages([...messageQueueRef.current]);
      if (next) {
        setTimeout(() => void doSendGuarded(next.content, next.fileIds, next.files), 100);
      }
    }
  }, [isProcessing, doSendGuarded]);

  // NOTE: there is deliberately NO unmount abort. The execution is owned by
  // the module-level hub — unmounting this hook only unsubscribes the UI.
  // Route changes, chat switches and settings navigation never cancel a
  // running agent (spec §7/§29/§30). The ONLY cancellation path is
  // stopGeneration → executionHub.stopExecution.

  const connect = useCallback(() => {}, []);
  const disconnect = useCallback(() => {}, []);

  return {
    messages,
    isConnected: true,
    isProcessing,
    connect,
    disconnect,
    sendMessage: sendChatMessage,
    regenerate,
    /** Edit a sent user message + re-run the turn from the edited prompt. */
    editUserMessage,
    /** Delete a message and everything after it (persists immediately). */
    deleteFromMessage,
    stopGeneration,
    clearMessages,
    queuedMessages,
    cancelQueued,
    clearQueued,
    setModel,
    setProviderId,
    setTemperature,
    setThinkingEffort,
    // Human-in-the-Loop support
    pendingQuestions: execPendingQuestions,
    sendAskUserResponses,
    /** Rate-limit backoff status (PRD §7) — non-null while retrying. */
    rateLimitStatus: execRateLimitStatus,
    // Todo tool: live plan panel control (local-only)
    sendTodoAction,
  };
}
