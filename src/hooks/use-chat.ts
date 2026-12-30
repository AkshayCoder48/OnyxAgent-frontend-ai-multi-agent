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
import { useRunnerStore } from "@/stores/runner-store";
import { messageOwnershipVerified, logChatIntegrity } from "@/lib/chat/integrity";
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


/** Rewrite the conversation's rows into the chat store — the live progress
 *  + landing refresh for agent runs (only when the user is viewing the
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
    // every run landing).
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
      // the turn runs in the browser through the streaming chat proxy.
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

  // ── VPS RUNNER TURN (Multi-Runner PRD §5/§7) ────────────────────────────
  // The user selected the VPS Runner and a connection exists: the turn
  // becomes a durable job on their VPS. Execution happens inside the runner
  // daemon (systemd-supervised, 24/7-capable) — this tab is only a live
  // viewer: the SSE bridge feeds the runner's events into the SAME
  // processor/UI the browser loop uses, and refresh/close/offline only
  // detach the viewer (the mount effect re-adopts from the durable
  // vps_runs row + stream ref, replaying the event log from the cursor).
  // Agent capabilities stay shared: providers, model, system prompt +
  // ONYX.md, tools and workspace rules.
  const runVpsTurn = useCallback(
    async (
      userId: string,
      convId: string,
      execution: ExecutionRecord,
      opts: AgentTurnOptions,
      fileIds?: string[],
      stored?: import("@/lib/runner/types").VpsStoredConfig | null,
    ) => {
      const { toast } = await import("sonner");
      const failTurn = (message: string) => {
        execution.processor.handle({ type: "error", data: { message } });
        executionHub.finishExecution(execution.id, "failed");
        void refreshConversationRows(convId, userId);
      };

      // The stored SSH config (vault) — without it this lane can't run.
      let vpsStored = stored ?? null;
      if (!vpsStored) {
        const { getVpsStoredConfig } = await import("@/lib/runner/vps-config");
        vpsStored = await getVpsStoredConfig(userId);
      }
      if (!vpsStored) {
        toast.warning("VPS Runner is not connected — running in this tab instead", {
          description: "Connect your VPS in Settings → Execution → Runner Service.",
        });
        execution.processor.handle({
          type: "model_request_start",
          data: { round: 1, generation_id: opts.generationId ?? nanoid() },
        });
        executionHub.runForeground(execution.id, opts);
        return;
      }

      // ONE live VPS job per conversation at a time.
      const { getVpsRunForConversation } = await import("@/lib/runner/vps-run");
      const activeRow = await getVpsRunForConversation(userId, convId);
      if (activeRow && activeRow.status === "running") {
        failTurn(
          "A VPS job is already active in this chat — wait for it to finish or press Stop, then send again.",
        );
        return;
      }

      // ── PROVIDER RESOLUTION — the user's BYOK provider, otherwise the
      // built-in anonymous gateway. The VPS runner calls whichever endpoint
      // from inside the VPS (no browser-CORS constraints).
      const provider = opts.provider;
      let chatUrl: string;
      let runApiKey: string;
      let runModel: string;
      let runFallbackModels: readonly string[] = [];
      if (opts.providerIsAnonymous || !provider.baseUrl?.trim()) {
        const kilo = kiloAnonProvider();
        chatUrl = chatCompletionsUrl(kilo.baseUrl);
        runApiKey = kilo.apiKey; // anonymous — no Authorization header
        runModel = kilo.model;
        runFallbackModels = kilo.fallbackModels;
      } else {
        chatUrl = chatCompletionsUrl(provider.baseUrl, provider.noPrefix);
        runApiKey = provider.apiKey ?? "";
        runModel = provider.model;
      }

      // ── THE SEED — the conversation tail (regenerate/edit turns stop at
      // the reused prompt: everything after it was already deleted).
      let history: Array<{ role: string; content: string }> = [];
      let userRowId: string | null =
        typeof opts.reuseUserMessageId === "string" ? opts.reuseUserMessageId : null;
      try {
        const rows = await conversationService.getMessagesTail(convId, 60, userId);
        history = rows
          .filter((r) => !userRowId || r.id !== userRowId)
          .map((r) => ({ role: r.role, content: r.content }));
      } catch {
        // empty seed (first message) — fine
      }
      if (!userRowId) {
        try {
          const added = await conversationService.addMessage(convId, userId, {
            role: "user",
            content: opts.userMessage,
            fileIds,
          });
          userRowId = added.id;
        } catch (err) {
          console.warn("[useChat] vps: failed to persist the user message", err);
        }
      }

      // ── INSTANT WORKING STATE: the placeholder bubble BEFORE dispatch.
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
        console.warn("[useChat] vps: placeholder bubble could not be persisted", err);
      }
      if (bubbleId) {
        execution.processor.adoptStreamingMessage(
          bubbleId,
          `pending_${convId}_${Date.now()}`,
        );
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

      // ── DISPATCH to the VPS runner daemon (durable job + event log).
      const { startVpsRun } = await import("@/lib/runner/vps-run");
      const started = await startVpsRun({
        userId,
        conversationId: convId,
        prompt: opts.userMessage,
        systemPrompt: opts.systemPrompt ?? "",
        chatUrl,
        apiKey: runApiKey,
        model: runModel,
        fallbackModels: runFallbackModels,
        temperature: opts.temperature ?? null,
        maxRounds: 400,
        history,
      });
      if (!started.ok) {
        await cleanupFailedPlaceholder();
        failTurn(`Failed to start the VPS job: ${started.error ?? "unknown error"}`);
        return;
      }
      const jobId = started.jobId;

      // Re-key the placeholder to the job's generation id — every streamed
      // round, tool card and token lands in THIS SAME message.
      if (bubbleId) {
        execution.processor.adoptStreamingMessage(bubbleId, jobId);
      }
      execution.processor.handle({
        type: "model_request_start",
        data: { round: 1, generation_id: jobId, model: runModel },
      });

      // ── LIVE EVENT BRIDGE — the runner emits the SAME event vocabulary
      // the retired E2B lane used, so the SAME mapper renders the turn:
      // reasoning blocks, streamed tool args, live text.
      const { sandboxEventFeeder } = await import("@/lib/agent/sandbox-stream-events");
      const feed = sandboxEventFeeder(execution.processor, jobId);

      // ── INCREMENTAL CHECKPOINTS — every ~2.5s the streamed state lands
      // in Dexie so a mid-run refresh renders the partial.
      let cpDisposed = false;
      let cpLastAt = 0;
      let cpChain: Promise<void> = Promise.resolve();
      const cpWrite = async () => {
        if (cpDisposed || !bubbleId) return;
        const msg = execution.store.getState().messages.find((m) => m.id === bubbleId);
        if (!msg || msg.isStreaming === false) return;
        try {
          const row = await conversationService.getMessageById(bubbleId).catch(() => null);
          if (!row || (row as { is_streaming?: boolean }).is_streaming !== true) return;
          await conversationService.saveAgentCheckpoint(convId, userId, bubbleId, {
            content: msg.content ?? "",
            thinking: msg.thinking || undefined,
            reasoning: msg.reasoning || undefined,
            parts: msg.parts ?? [],
            toolCalls: (msg.toolCalls ?? []).map((tc) => ({
              id: tc.id,
              name: tc.name,
              args: (tc.args ?? {}) as Record<string, unknown>,
              result: tc.result,
              status:
                tc.status === "running"
                  ? "running"
                  : tc.status === "error"
                    ? "error"
                    : "completed",
            })),
            isStreaming: true,
          });
        } catch {
          // non-fatal — the next tick retries
        }
      };
      const cpCheckpoint = () => {
        const now = Date.now();
        if (now - cpLastAt < 2_500) return;
        cpLastAt = now;
        cpChain = cpChain.then(() => cpWrite()).catch(() => undefined);
      };

      // ── THE VIEWER LOOP — adoptVpsRun reconnects from the event cursor
      // on drops; closing this tab never interrupts the job (PRD §5).
      const { adoptVpsRun } = await import("@/lib/runner/vps-run");
      const result = await adoptVpsRun({
        userId,
        conversationId: convId,
        messageId: bubbleId,
        jobId,
        stored: vpsStored,
        isCancelled: () => executionHub.getSummary(execution.id)?.status === "stopped",
        onEvent: (ev) => {
          feed(ev);
          cpCheckpoint();
        },
        onProgress: async () => {
          await refreshConversationRows(convId, userId);
        },
        flushBeforeLand: async () => {
          execution.processor.flush();
          cpDisposed = false;
          await cpWrite();
          cpDisposed = true;
        },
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
      });
      cpDisposed = true;
      // Settle the execution store's bubble with the landed row so the
      // live paint matches the database.
      if (bubbleId) {
        try {
          const landed = await conversationService.getMessageById(bubbleId).catch(() => null);
          if (landed) {
            const { conversationMessageToChatMessage } = await import(
              "@/lib/conversation-to-chat"
            );
            const finalMsg = conversationMessageToChatMessage({
              id: landed.id,
              conversation_id: landed.conversation_id,
              role: landed.role,
              content: landed.content,
              created_at: landed.created_at,
              tool_calls: landed.tool_calls,
              user_rating: landed.user_rating,
              rating_count: landed.rating_count,
              files: landed.files,
              thinking: (landed as { thinking?: string | null }).thinking,
              reasoning: (landed as { reasoning?: string | null }).reasoning,
              parts: (landed as { parts?: unknown[] | null }).parts as
                | import("@/types").MessagePart[]
                | null
                | undefined,
              is_streaming: (landed as { is_streaming?: boolean }).is_streaming,
              exec_summary: (landed as { exec_summary?: ChatMessage["execSummary"] }).exec_summary,
            } as never);
            execution.store.getState().updateMessage(bubbleId, () => finalMsg);
          }
        } catch {
          // best-effort — refreshConversationRows reconciles
        }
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
      // then gates EVERY tool call in the turn (the browser loop's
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

      // RESOLVE THE E2B SANDBOX KEY ONCE PER SEND (upload staging): ONE
      // promise starts now so the provider-options build below overlaps it
      // instead of serializing.
      const e2bKeyPromise: Promise<string | null> = import("@/lib/e2b/env-key").then(
        ({ getEffectiveE2BKey }) => getEffectiveE2BKey(userId),
      );

      // STAGE ATTACHED FILES INTO THE E2B SANDBOX BEFORE THE TURN: the
      // browser-owned agent loop's native file tools (read_file,
      // run_terminal, …) read from the shared E2B sandbox, so every attached
      // file must already be at uploads/<fileId>/<name> when the first
      // read_file runs. AWAIT (PRD §7.2): staging completes before the turn
      // starts (the old fire-and-forget mirror raced the first tool call),
      // bounded by a 45s timeout so a slow sandbox delays the reply by
      // seconds, never minutes. The canonical browser-side access path
      // (read_uploaded_file) still works without a sandbox.
      //
      // sandboxPaths records the EXACT verified path per file id — the
      // upload tag carries it as sandbox_path so the model never has to
      // re-search for a file it was just told about. A failed/missing
      // staging is NOT advertised (no sandbox_path in the tag).
      const sandboxPaths: Record<string, string | null> = {};
      if (fileIds && fileIds.length > 0) {
        try {
          const stageKey = await e2bKeyPromise;
          if (stageKey) {
            const { getUpload, mirrorUploadToSandbox, sandboxUploadPath } = await import(
              "@/lib/uploads/registry"
            );
            const withTimeout = <T,>(p: Promise<T>, ms: number) =>
              Promise.race([
                p,
                new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
              ]) as Promise<T | null>;
            await Promise.all(
              fileIds.map(async (fid) => {
                try {
                  const record = await getUpload(fid, userId);
                  if (!record) {
                    sandboxPaths[fid] = null;
                    return;
                  }
                  const staged = await withTimeout(
                    mirrorUploadToSandbox(record, stageKey),
                    45_000,
                  );
                  sandboxPaths[fid] = staged ? sandboxUploadPath(record) : null;
                  if (!staged) {
                    console.warn("[useChat] sandbox staging did not complete for", fid);
                  }
                } catch (err) {
                  console.warn("[useChat] sandbox mirror failed for", fid, err);
                  sandboxPaths[fid] = null;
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
      // A verified sandbox mirror adds sandbox_path="uploads/<name>" — the
      // EXACT path, so the model never re-searches for a known file.
      // The tag is NEVER shown to the user (message-item strips it).
      let aiContent = content;
      if (files && files.length > 0) {
        const { buildUploadTags } = await import("@/lib/uploads/registry");
        aiContent = `${content}\n\n${buildUploadTags(files, sandboxPaths)}`;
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

      // ── VPS RUNNER MODE (Multi-Runner PRD §5) — the user selected the VPS
      // Runner and a connection exists: the turn executes on the user's VPS
      // as a durable background job. The selection applies to NEW jobs only;
      // this tab becomes a live viewer — close/refresh just detaches it.
      let vpsStored: import("@/lib/runner/types").VpsStoredConfig | null = null;
      if (useRunnerStore.getState().mode === "vps") {
        const { getVpsStoredConfig } = await import("@/lib/runner/vps-config");
        vpsStored = await getVpsStoredConfig(userId);
        if (!vpsStored) {
          const { toast } = await import("sonner");
          toast.warning("VPS Runner is not connected — running in this tab instead", {
            description:
              "Connect your VPS in Settings → Execution → Runner Service to run jobs in the background.",
          });
        }
      }
      if (!vpsStored) {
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

      // ── VPS RUNNER DISPATCH — the turn executes on the user's VPS as a
      // persistent background job; this tab becomes a live viewer.
      if (vpsStored) {
        await runVpsTurn(userId, convId!, execution, opts, fileIds, vpsStored);
        return;
      }

      // ── BROWSER-OWNED EXECUTION (frontend-only architecture) ──────────
      // EVERY turn runs the full agent loop in this browser page: the
      // fetch lives here, owned by the hub. It survives route changes and
      // chat switches (nothing aborts it) and ends on completion or the
      // explicit Stop. Closing the app stops the turn — the interrupted
      // bubble is settled honestly on the next load (never a false
      // "completed"). The zero-config anonymous provider runs here too
      // (routed through the server-side streaming chat proxy).
      executionHub.runForeground(execution.id, opts);
    },
    [buildTurnOptions, conversationId, onConversationCreated, runVpsTurn],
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
      // the async preamble below (stops + Dexie deletes) can take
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

      // 2. Clear any legacy stream pointers + persist the replacement
      //    deletion BEFORE re-running, so prior run events/history can NEVER
      //    bleed into the regenerated response.
      void (async () => {
        try {
          if (typeof window !== "undefined" && window.localStorage) {
            window.localStorage.removeItem(`onyx-bg-stream:${convId}`);
          }
        } catch {
          // best-effort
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
        // Failed before the send (a stop or Dexie write threw):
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
      //    a run finishing after the delete must never recreate the deleted
      //    messages.
      if (isProcessing && convId) {
        executionHub.stopFor(convId);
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

  // ── STOP (explicit user action ONLY) ────────────────────────────────────────────────────────────────
  // The single authoritative cancellation path: the hub aborts the
  // browser-owned loop's fetch + tool executions and the interrupted
  // message settles with its honest partial state.
  const stopGeneration = useCallback(() => {
    const convId = currentConversationIdFromStore ?? conversationId ?? null;
    // 1. The execution this hook started (new-chat turns may not be keyed
    //    in the registry yet). 2. Otherwise whatever runs for the viewed
    //    conversation.
    const activeId = activeExecIdRef.current;
    if (activeId) {
      activeExecIdRef.current = null;
      setActiveExecId(null);
      executionHub.stopExecution(activeId);
    } else {
      executionHub.stopFor(convId);
    }
  }, [conversationId, currentConversationIdFromStore]);

  // ── ORPHANED-TURN SETTLE (reload / re-entry) ───────────────────────────────────────────────
  // Frontend-only architecture: agent execution lives in the browser page.
  // A reload / app-closure while a turn was streaming IS an interruption —
  // there is nothing running elsewhere to reattach to. On return:
  //   · any still-streaming assistant row is settled honestly (its live
  //     tool parts are marked interrupted, never "completed"),
  //   · empty placeholder rows (a turn that died before dispatch) are
  //     swept,
  //   · legacy background-runner localStorage pointers are dropped so
  //     they can never influence anything again.
  // No interruption notes are appended to the chat (user directive
  // 2026-11-14) — the interrupted tool state IS the honest marker.
  useEffect(() => {
    const turnId = currentConversationIdFromStore ?? conversationId ?? null;
    if (!turnId) return;
    if (executionHub.getFor(turnId)) return;
    let cancelled = false;
    void (async () => {
      // AUTH-HYDRATION WAIT: on a cold reload the persisted auth store may
      // not have rehydrated when this effect first runs — poll until the
      // store resolves (bounded).
      const userId = await waitForAuthUser(10_000);
      if (!userId || cancelled) return;
      // A stuck isStreaming (a turn that crashed without clearing it) is
      // stale by definition at this point — NO execution exists for this
      // conversation (checked above) and none elsewhere keeps the flag
      // true. Clear it so the composer works again.
      if (useChatStore.getState().isStreaming) {
        if (executionHub.listRunning().length > 0) return;
        useChatStore.getState().setStreaming(false);
      }
      if (executionHub.getFor(turnId)) return;

      // ── 0) VPS-RUN REATTACH — a VPS Runner job is still in flight ──────
      // (Multi-Runner PRD §7): the job kept executing on the VPS while the
      // app was closed; the durable vps_runs row (or the localStorage
      // stream ref) points at it. Re-adoption hydrate-adopts the streaming
      // bubble, replays the FULL event log into it (exactly-once — the
      // processor rebuilds the timeline from scratch, never duplicating)
      // and resumes the live stream from the cursor.
      try {
        const { getVpsRunForConversation, adoptVpsRun, readVpsStreamRef, clearVpsStreamRef } =
          await import("@/lib/runner/vps-run");
        const row = await getVpsRunForConversation(userId, turnId);
        const liveRow = row && row.status === "running" && !row.result_message_id ? row : null;
        // Ref fallback: the Dexie row write may have failed — the stream
        // ref (written at dispatch) still points at the job. ALREADY-LANDED
        // GUARD: a ref pointing at a run the settled row knows must never
        // re-adopt (double-completion).
        let fallbackJobId: string | null = null;
        if (!liveRow) {
          const ref = readVpsStreamRef(turnId);
          const fresh = !!ref?.jobId && Date.now() - ref.updatedAt < 60 * 60_000;
          const refPointsAtLandedRun = !!row && (!ref?.jobId || ref.jobId === row.id);
          if (fresh && !refPointsAtLandedRun) {
            fallbackJobId = ref?.jobId ?? null;
          } else if (ref && refPointsAtLandedRun) {
            clearVpsStreamRef(turnId);
          }
        }
        const jobId = liveRow?.id ?? fallbackJobId;
        if (jobId) {
          const { getVpsStoredConfig } = await import("@/lib/runner/vps-config");
          const stored = await getVpsStoredConfig(userId);
          if (stored) {
            const [rows, { conversationMessageToChatMessage }, { sandboxEventFeeder }] =
              await Promise.all([
                conversationService.getMessagesTail(turnId, 60, userId),
                import("@/lib/conversation-to-chat"),
                import("@/lib/agent/sandbox-stream-events"),
              ]);
            const streamingRows = rows.filter(
              (r) =>
                r.role === "assistant" &&
                (r as { is_streaming?: boolean }).is_streaming === true,
            );
            const bubble = streamingRows[streamingRows.length - 1] ?? null;

            // RESUME EXECUTION — register + seed BEFORE opening the stream
            // so persisted content paints immediately.
            const execution = executionHub.createExecution({
              conversationId: turnId,
              mode: "foreground",
              trigger: "resume",
            });
            useChatStore.getState().setStreaming(true);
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
                    is_streaming: (r as { is_streaming?: boolean }).is_streaming,
                    exec_summary: (r as { exec_summary?: ChatMessage["execSummary"] }).exec_summary,
                  } as never),
                ),
              );
            } catch {
              // best-effort — global store fallback remains active
            }
            void refreshConversationRows(turnId, userId).catch(() => undefined);

            // Hydrate-adopt: the FULL event replay rebuilds the bubble.
            if (bubble) {
              execution.processor.adoptStreamingMessage(bubble.id, jobId, {
                hydrate: true,
              });
            }
            const feed = sandboxEventFeeder(execution.processor, jobId);
            let cpLastAt = 0;
            const result = await adoptVpsRun({
              userId,
              conversationId: turnId,
              messageId: bubble?.id ?? null,
              jobId,
              stored,
              isCancelled: () =>
                executionHub.getSummary(execution.id)?.status === "stopped",
              onEvent: (ev) => {
                feed(ev);
                // sparse checkpoints on the replayed view
                const now = Date.now();
                if (now - cpLastAt > 2_500) {
                  cpLastAt = now;
                  const msgs = execution.store.getState().messages;
                  const mine = [...msgs].reverse().find((m) => m.role === "assistant");
                  if (bubble && mine) {
                    void conversationService
                      .saveAgentCheckpoint(turnId, userId, bubble.id, {
                        content: mine.content ?? "",
                        parts: mine.parts ?? [],
                        isStreaming: true,
                      })
                      .catch(() => undefined);
                  }
                }
              },
              onProgress: async () => {
                await refreshConversationRows(turnId, userId);
              },
              flushBeforeLand: async () => {
                execution.processor.flush();
              },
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
            });
            if (!result.cancelled) {
              // Sync the exec store's bubble with the landed row.
              if (bubble) {
                try {
                  const landed = await conversationService
                    .getMessageById(bubble.id)
                    .catch(() => null);
                  if (landed) {
                    const finalMsg = conversationMessageToChatMessage({
                      id: landed.id,
                      conversation_id: landed.conversation_id,
                      role: landed.role,
                      content: landed.content,
                      created_at: landed.created_at,
                      tool_calls: landed.tool_calls,
                      user_rating: landed.user_rating,
                      rating_count: landed.rating_count,
                      files: landed.files,
                      thinking: (landed as { thinking?: string | null }).thinking,
                      reasoning: (landed as { reasoning?: string | null }).reasoning,
                      parts: (landed as { parts?: unknown[] | null }).parts as
                        | import("@/types").MessagePart[]
                        | null
                        | undefined,
                      is_streaming: (landed as { is_streaming?: boolean }).is_streaming,
                      exec_summary: (landed as { exec_summary?: ChatMessage["execSummary"] })
                        .exec_summary,
                    } as never);
                    execution.store.getState().updateMessage(bubble.id, () => finalMsg);
                  }
                } catch {
                  // best-effort
                }
              }
              executionHub.finishExecution(
                execution.id,
                result.status === "completed" ? "completed" : "failed",
              );
            }
            await refreshConversationRows(turnId, userId);
            return;
          }
        }
      } catch {
        // best-effort — fall through to the interrupted-rows settle below
      }

      // ── SETTLE INTERRUPTED STREAMING ROWS ─────────────────────────────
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
      } catch {
        // best-effort — the rows settle on the next load instead
      }

      // ── LEGACY RUNNER-POINTER CLEANUP (one-time, safe) ────────────────
      // The retired background-runner architecture left stream/active
      // pointers in localStorage. They mean nothing now — drop them so no
      // stale pointer can ever resurface.
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          const legacyPrefixes = ["onyx-bg-stream:", "onyx-detached-active:", "onyx-sched-active:"];
          const doomed: string[] = [];
          for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i);
            if (k && legacyPrefixes.some((p) => k.startsWith(p))) doomed.push(k);
          }
          for (const k of doomed) window.localStorage.removeItem(k);
        }
      } catch {
        // private mode — nothing to clean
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
