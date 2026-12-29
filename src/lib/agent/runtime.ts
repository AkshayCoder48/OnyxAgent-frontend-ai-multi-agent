"use client";

/**
 * Agent runtime — the backendless replacement for the original Python-agent
 * (now superseded by Onyx AI, OnyxAgent's native agent framework) +
 * WebSocket backend.
 *
 * The runtime drives a custom agent loop:
 *   1. Build an OpenAI-compatible Chat Completions request (system prompt +
 *      conversation history + tools array from the registry).
 *   2. POST through `/api/chat-proxy` with the `x-target-url` header set to
 *      the user's AI provider endpoint. The proxy adds CORS headers and
 *      streams the SSE response back unchanged.
 *   3. Parse the SSE stream chunk-by-chunk, dispatching `text_delta`,
 *      `thinking_delta`, `reasoning_delta`, and `tool_call_delta` events as
 *      they arrive.
 *   4. After the stream ends, collect any `tool_calls` the model requested.
 *      For each, request HITL approval if the tool is flagged
 *      `requires_approval`. Execute the tool, emit `tool_result`, and loop.
 *   5. Continue until the model returns a final response with no tool calls
 *      (max 10 rounds).
 *   6. Emit `final_result` → `message_saved` → `complete`.
 *
 * Emits WSEvent-shaped objects via the supplied `emit` callback so the
 * cloned app's `use-chat.ts` hook (which was written to consume the original
 * WebSocket frames) keeps working unchanged.
 *
 * Provider quirks handled:
 *   - `reasoning_content` (DeepSeek / Moonshot / g4f.space) → `reasoning_delta`
 *   - `reasoning` (vLLM relays) → `reasoning_delta`
 *   - `thinking` (Anthropic / Claude via some relays) → `thinking_delta`
 *   - `stream_options: { include_usage: true }` → usage chunk parsed
 *   - `stop_reason` (vLLM) handled alongside OpenAI's `finish_reason`
 *   - Partial content saved on stream interruption (abort/network error)
 */

import { nanoid } from "nanoid";
import {
  parseToolCallArguments,
  wireSafeArguments,
} from "./tool-args";
import type {
  WSEvent,
  MessagePart,
  ToolCall,
  AskUserQuestion,
} from "@/types";
import { listTools, getTool, type ToolContext } from "@/lib/tools/registry";
import { filterToolsForRequest, priorToolUseAnnotation, usedToolNamesFromHistory } from "@/lib/tools/request-scoping";
import {
  executionRegistry,
  detectNoProgressLoop,
} from "@/lib/agent/execution-registry";
import "@/lib/tools"; // Side-effect: registers all built-in tools (datetime, chart, ask_user, e2b_*, etc.)
import { ONYX_MD_DIGEST, ONYX_MD_DIGEST_TOOLS } from "@/lib/agent/onyx-md-digest";
import { promptKb } from "@/lib/agent/tool-digest";
import { waitForAskUser, ASK_USER_RESPONSE_EVENT } from "@/lib/agent/ask-user-wait";
import { conversationService, settingsService } from "@/lib/services";
import { clearSkipWait, getSkipWaitRace } from "@/lib/agent/skip-wait";
import { getEffectiveE2BKey } from "@/lib/e2b/env-key";
import { streamingFetch } from "@/lib/net/streaming-fetch";
import { readChatTheme, genuiThemePromptBlock } from "@/lib/genui/theme";
import { normalizeGenUISentinels } from "@/lib/genui/stream-parser";
import {
  applyParamPolicy,
  learnParamBan,
  parseUnsupportedParam,
} from "@/lib/agent/param-policy";
import {
  buildWireMessages,
  beginTurnWireCompat,
  getWireCompat,
  nextStrictGatewayStep,
  wireAllowsTools,
} from "@/lib/agent/wire-compat";
import {
  TokenCalibration,
  buildCompactionInstruction,
  callCompactionModel,
  effectiveCompactionThreshold,
  estimateCompactedTokens,
  estimateTokensForMessages,
  measureContextTokens,
  rebuildContextAfterCompaction,
  validateCompactedMarkdown,
} from "@/lib/agent/context-compaction";
import { estimateTokens } from "@/lib/agent/context/token-counter";
import { logError, logWarn } from "@/lib/client-logger";
import { extractStreamError, isAbortLikeError } from "@/lib/agent/stream-guards";
import {
  normalizeToolCall,
  unknownToolResult,
  type NormalizedToolCall,
} from "@/lib/agent/tool-call-normalize";
import { manageContext } from "@/lib/agent/context/context-manager";
import { resolveModelContext } from "@/lib/agent/context/model-context";
import { maybeGateToolCall, recordApprovalOutcome } from "@/lib/agent/approval-gate";
import { maybeAskUserGate, withAskUserField, ASK_BEFORE_EXEC_PROMPT } from "@/lib/agent/ask-before-exec";
import { chatCompletionsUrl } from "@/lib/agent/provider-resolution";
import { useChatStore, type ManagedContextSnapshot } from "@/stores/chat-store";
import {
  classifyRouterError,
  pickCandidate,
  reportResult,
  type RouterCandidate,
} from "@/lib/auto-router";

// ---------------------------------------------------------------------------
// Public types.
// ---------------------------------------------------------------------------

export interface AgentTurnOptions {
  /** User id (used to scope Dexie queries + E2B sandbox). */
  userId: string;
  /** Existing conversation id, or null to create one on first turn. */
  conversationId: string | null;
  /** The user's prompt for this turn. */
  userMessage: string;
  /** File IDs already uploaded to the workspace — included as `file_ids`. */
  fileIds?: string[];
  /** AI provider config: base URL, decrypted API key, model name, tools flag. */
  provider: {
    baseUrl: string;
    apiKey: string;
    model: string;
    /** Some providers (Responses API) need a slightly different shape. */
    modelType?: "chat" | "responses";
    toolsEnabled?: boolean;
    /** When true, use the base URL as-is (no /chat/completions suffix). */
    noPrefix?: boolean;
    /** When true, sends `chat_template_kwargs: {"enable_thinking": true}` in
     *  the request body (for providers like Poolside). */
    thinkingEnabled?: boolean;
    /** Request parameters to EXCLUDE from the request body — for model
     *  routes that reject standard params (e.g. temperature) with HTTP 400
     *  unsupported_parameter. Managed in Settings → Config → Edit Provider;
     *  also auto-learned at runtime when a provider rejects a param. */
    disabledParams?: string[];
  };
  /**
   * ZERO-CONFIG FLAG: true when `provider` is the built-in anonymous Kilo
   * gateway default (the user has NO AI provider configured). The gateway
   * is not browser-CORS-callable, so such turns MUST execute inside the
   * E2B sandbox — doSend forces the detached lane for them whenever a
   * sandbox key exists (personal key or the server's managed E2B_API_KEY).
   */
  providerIsAnonymous?: boolean;
  /** System prompt (already includes skills/MCP/custom-tools/env sections). */
  systemPrompt: string;
  /** Optional sampling temperature override. */
  temperature?: number | null;
  /** Optional extended-thinking effort (some providers). */
  thinkingEffort?: "low" | "medium" | "high" | null;
  /** Emit a WSEvent to the consumer (replaces WebSocket send). */
  emit: (event: WSEvent) => void;
  /** Caller-supplied abort signal (e.g. user clicked Stop). */
  signal?: AbortSignal;
  /** Optional context the tools can read (vault key, E2B sandbox key, env vars…). */
  toolContext?: ToolContext;
  /** Caller-minted generation identity for this turn. When the caller emits
   *  turn-opening events (e.g. the early `model_request_start` during the
   *  chat-naming call) they stamp THIS id so the runtime's own events adopt
   *  the SAME generation — the processor then reuses the placeholder
   *  assistant message instead of creating a duplicate. */
  generationId?: string;
  /** AUTO ROUTER — per-round model routing. When this carries MORE THAN
   *  ONE candidate, `runAgentTurn` re-picks which provider+model serves
   *  EVERY LLM round of the turn (health-first + round-robin — see
   *  lib/auto-router.ts) instead of using one fixed provider. `provider`
   *  above is set to the FIRST candidate by the caller, so router-unaware
   *  code paths keep working unchanged. Undefined / ≤1 candidate = today's
   *  single-provider behavior, byte for byte. */
  providerCandidates?: RouterCandidate[];
  /** CHAT BRANCHES — fork an EXISTING user message instead of adding a new
   *  row (the regenerate flow: the new assistant lands as a sibling of the
   *  old reply, parented by this user message). Skips persistence of the
   *  user message entirely — the row already exists. */
  reuseUserMessageId?: string;
}

export interface AgentTurnResult {
  conversationId: string;
  assistantMessageId: string;
  /** Flat text content (no reasoning / tool calls). */
  content: string;
  /** Reasoning trace if any. */
  reasoning?: string;
  thinking?: string;
  /** Tool calls executed this turn. */
  toolCalls: ToolCall[];
  /** Token usage if the provider reported it. */
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  /** Why the loop ended. */
  stopReason:
    | "complete"
    | "max_rounds"
    | "loop_detected"
    | "aborted"
    | "error"
    | "no_provider"
    | "compaction_failed";
}

// ROUND BUDGET (Persistent Execution PRD §3): MAX_ROUNDS is a SOFT budget
// per extension window — hitting it NEVER ends the turn. The loop emits a
// visible notice, injects a continuation note, and extends the budget in
// ROUND_BUDGET_EXTEND_BY chunks up to the hard safety ceiling. This
// replaces the old "stopReason: max_rounds" termination, which silently
// abandoned unfinished tasks after 50 rounds (a top "AI stops
// automatically" cause). USER DIRECTIVE ("remove the limit of 24 rounds"):
// the budget starts high and the ceiling is far away — round limits are
// effectively gone; only the hard safety ceiling remains.
const MAX_ROUNDS = 400;
const ROUND_BUDGET_EXTEND_BY = 100;
const ROUND_HARD_CEILING = 5000;
/** STREAM IDLE TIMEOUT: no SSE chunk for this long → the read is abandoned
 *  as a transient transport error (see parseSSEStream). Generous enough for
 *  slow-thinking providers that pause before the first token; short enough
 *  that a dead gateway can't stick the UI "Writing" for minutes on end. */
const STREAM_IDLE_TIMEOUT_MS = 120_000;
// RATE-LIMIT WAIT LADDER (Persistent Execution PRD §8): 429/529 are
// transient provider throttling — the turn WAITS (bounded, 5s→120s
// exponential) and resumes the same round instead of dying mid-task. A
// productive round resets the ladder; only a provider that throttles
// through the ENTIRE bounded wait surfaces an honest terminal error.
const RATE_LIMIT_MAX_ATTEMPTS = 8;

/** COMPLETION HEURISTIC (Persistent Execution PRD §9): does this
 *  no-tool-call text read like a FINAL answer, or like a mid-task narration
 *  that lost its tool calls? Short blobs, text ending mid-thought, and
 *  forward-looking promises ("I'll now…", "next step…") look unfinished;
 *  substantive text without forward promises reads as finished. Used to
 *  decide whether to CHALLENGE the round before allowing the turn to end. */
import {
  auditExecutionClaims,
  collectIdentifiers,
  type ClaimAuditCorpus,
} from "./claim-audit";

function looksLikeFinalAnswer(content: string): boolean {
  const t = String(content || "").trim();
  if (!t) return false;
  // SUBSTANCE GATE (user report 2026-12-22: "AI makes the final answer 3+
  // times, each saying it follows the runtime-discipline rule"): a
  // substantive answer that reports completed work and merely ends with a
  // forward-looking sentence ("I'll continue if needed") is a FINAL
  // ANSWER — challenging it only made the model regenerate near-duplicate
  // final answers, each reciting rule compliance. When completed-work
  // markers outnumber future promises, the closing promise is benign.
  const pastMarkers = (
    t.match(
      /\b(?:done|completed|passed|verified|uploaded|created|wrote|installed|ran|executed|returned|succeeded|failed|finished|saved|built|deployed|retrieved|found)\b/gi,
    ) ?? []
  ).length;
  const futurePromises = (
    t.match(/\b(?:i['’]ll|i will|let me|next step|going to|proceed(?:ing)? to)\b/gi) ?? []
  ).length;
  const hasCode = t.includes("```");
  if ((pastMarkers > futurePromises && pastMarkers >= 2) || (hasCode && pastMarkers >= 1)) {
    return true; // reports work — accept the benign closing promise
  }
  const tail = t.slice(-240);
  // Forward-looking promises in the closing text = the model intended to
  // keep working (narration, not a final answer). The verb list is broad on
  // purpose (user report 2026-10-21: "…Let me type a request… and send it to
  // the AI helper." read as a FINAL answer because "type" was missing — the
  // model narrated forever while the user watched nothing happen).
  if (
    /I('| wi)ll (now )?(continue|proceed|do|run|check|verify|search|open|read|write|create|edit|fetch|install|build|type|ask|send|fill|enter|click|submit|call|use|generate|apply|select|press|scroll|interact|input|start|begin|attempt|retry|launch)|next step|moving on|let me (now )?(check|run|search|open|read|write|create|edit|try|type|ask|send|fill|enter|click|submit|call|use|generate|apply|select|press|interact|input|attempt)|one moment|coming up|stay tuned/i.test(
      tail,
    )
  ) {
    return false;
  }
  // Ends mid-sentence (trailing connective/punctuation) = truncated thought.
  if (/[,;:(\-\u2014]$/.test(t)) return false;
  // Very short non-conclusive text after tool work = suspicious.
  if (t.length < 80) {
    return /\b(all done|task complete|that'?s it|done[.!?]|complete[.!?]|finished[.!?])\b/i.test(t);
  }
  // Substantive text without forward promises reads as a final answer.
  return true;
}

/* ── REPETITION LOOP GUARD (user report 2026-10-21) ──────────────────────
 * The agent got stuck narrating the SAME sentence ("I can see the input
 * field… Let me type a request…") round after round — sometimes without
 * ever emitting the tool call, sometimes re-issuing the identical failing
 * call. The round loop alone never ended it (the soft budget auto-extends
 * and the completion challenge ping-pongs). The guard compares every
 * round's signature (normalized narration + the exact tool calls) with the
 * previous round's; identical consecutive rounds escalate: nudge once,
 * then stop the turn with an honest notice. */

/** Normalize narration for repetition comparison: lowercase, collapse
 * whitespace, strip edge punctuation — "I can see the field. Let me type…"
 * and "i can see the field. let me type…" compare equal. */
function normalizeNarration(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[.!?,;:\s]+/, "")
    .replace(/[.!?,;:\s]+$/, "")
    .trim();
}

// APPROACH-LEVEL NEAR-DUPLICATE (Anti-Repetition PRD §3, mirroring the
// sandbox runner's ApproachLoopController): re-worded "Let me try…"
// variants — "through a different approach / a different proxy / with
// different headers" — differ from the exact string, so the equality
// comparison above never fired on the reported failure class. Token-set
// CONTAINMENT catches it: one round's content tokens being a subset of
// the previous round's is the same intent with variation words added.
const NARRATION_STOPWORDS = new Set([
  "the", "a", "an", "this", "that", "it", "its", "i", "ill", "will",
  "we", "you", "me", "my", "our", "let", "lets", "try", "trying",
  "tried", "attempt", "attempting", "attempted", "different", "another",
  "alternative", "other", "again", "now", "next", "then", "also",
  "just", "simply", "please", "maybe", "look", "looking", "check",
  "checking", "see", "seeing", "fetch", "fetching", "get", "getting",
  "grab", "grabbing", "examine", "examining", "inspect", "inspecting",
  "read", "reading", "find", "finding", "search", "searching",
  "through", "via", "use", "using", "with", "without", "for", "to",
  "of", "on", "in", "at", "by", "from", "and", "or", "but", "so",
  "if", "when", "while", "approach", "method", "way", "strategy",
  "page", "site", "website", "source", "code", "token", "first",
  "more", "carefully", "one", "proxy", "proxies", "header", "headers",
  "setting", "settings", "route", "option", "variant", "once", "time",
  "new", "few", "moment",
]);

/** Content token set of a narration (stopwords stripped). */
export function narrationTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of String(text || "").toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
    if (w.length > 2 && !NARRATION_STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

/** Containment near-duplicate: |A∩B| / min(|A|,|B|) ≥ 0.6 — a subset
 * relation between the content token sets (same core, extra variation
 * words). NOT Jaccard: the re-worded variants score ~0.5 on Jaccard and
 * slip past; containment scores 1.0. */
export function narrationNearDuplicate(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter += 1;
  return inter / Math.min(a.size, b.size) >= 0.6;
}

/** Stable signature of a round's tool calls (name + args, long strings
 * capped so big payloads still compare equal). */
function roundToolSignature(
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>,
): string {
  try {
    return JSON.stringify(
      toolCalls.map((tc) => [tc.name, tc.args]),
      (_k, v) => (typeof v === "string" && v.length > 200 ? v.slice(0, 200) : v),
    );
  } catch {
    return String(toolCalls.length);
  }
}

/** Appended to the final message when the guard stops the turn. */
const LOOP_STOP_NOTICE =
  "_Stopped automatically: the agent repeated the same step without making progress. Send a follow-up message to continue._";

/** Injected once into the message history when repetition is first spotted. */
const LOOP_NUDGE_MESSAGE =
  "LOOP DETECTED: your last rounds repeated the exact same narration and tool calls with no progress. DO NOT repeat them. Either (a) take a genuinely DIFFERENT action — a different tool, different arguments, or a different approach to the obstacle — or (b) if the objective cannot be met, stop and clearly explain to the user what blocked you and what you already tried. Repeating the identical step again will end this run.";

const CHAT_PROXY_URL = "/api/chat-proxy";

// ---------------------------------------------------------------------------
// Token-saving truncation functions.
// When the AI writes a large file via create_file/write_file, the full file
// content is in the tool call arguments. If we send this back in the message
// history on the next round, the API charges for ALL those tokens again.
// These functions truncate large args/results before they go into `messages`.
// The FULL values are preserved in `allToolCalls` for the UI.
// ---------------------------------------------------------------------------

/** Tools where the args contain large content (files, code, etc). */
const LARGE_ARG_TOOLS = new Set([
  "create_file", "write_file", "edit_file", "create_custom_tool",
  "preview_image", "create_file_chunk",
  "ocr_image", "ocr_pdf", "ocr_document",
  "manage_skill", "manage_custom_tool",
]);

/** Max length of any single string value in tool args sent to the API. */
const MAX_ARG_LEN = 500;

/** NO truncation — the user requested all results be sent in full to the AI.
 *  Tool results are in the AI's workspace, not the context window, so there's
 *  no risk of maxing context. The previous per-tool budgets caused the AI to
 *  see truncated file content and get confused. */

function truncateToolArgs(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!LARGE_ARG_TOOLS.has(toolName)) return args;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && value.length > MAX_ARG_LEN) {
      // Truncate but ensure the string is properly terminated (no unterminated strings)
      out[key] = value.slice(0, MAX_ARG_LEN) + `... [truncated, ${value.length} chars total]`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Safely stringify tool call arguments as JSON. If the args contain
 * non-serializable values (undefined, functions, circular refs), or if
 * the JSON string would be malformed (unterminated strings from streaming
 * truncation), fall back to a safe representation.
 *
 * This fixes the "Unterminated string starting at: line 1 column 42" error
 * that occurs when streaming tool call args are truncated mid-string and
 * passed back to the API as malformed JSON.
 */
function safeStringifyArgs(args: Record<string, unknown>): string {
  try {
    // First, clean any _streaming sentinel values (they're not valid for the API)
    const cleanArgs: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (key === "_streaming") continue;
      if (key === "_raw") {
        cleanArgs["raw"] = value;
        continue;
      }
      // If value is a string that looks truncated (ends mid-escape), fix it
      if (typeof value === "string") {
        // Remove any trailing incomplete escape sequences
        const cleaned = value.replace(/\\+$/, (match) => {
          // If odd number of backslashes, the last one is an incomplete escape
          return match.length % 2 === 1 ? match.slice(0, -1) : match;
        });
        cleanArgs[key] = cleaned;
      } else {
        cleanArgs[key] = value;
      }
    }
    const result = JSON.stringify(cleanArgs);
    // Verify the JSON is valid by parsing it back
    JSON.parse(result);
    return result;
  } catch {
    // If JSON.stringify fails, return a minimal valid JSON
    return JSON.stringify({ error: "args could not be serialized" });
  }
}

/** Base64 payload redaction threshold — runs shorter than this stay (tiny
 *  inline icons/hashes are harmless); longer ones are binary blobs whose
 *  encoded form must never ride through model context. */
const BASE64_REDACT_THRESHOLD = 400;

/** data:…;base64,<payload> (very long) — keep the mime, drop the payload. */
const DATA_URL_RE = /data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=]{BASE64_REDACT_THRESHOLD,})/g;
/** A standalone long base64 run (no data: prefix — echoed args, previews). */
const LONG_B64_RE = /(?:[A-Za-z0-9+/]{400,})={0,2}/g;

/**
 * Redact encoded binary payloads from a MODEL-VISIBLE tool-result string:
 * data URLs and long base64 runs become short "[omitted]" markers with the
 * original length. The UI receives tool results through the separate
 * tool_result WSEvent (raw, unredacted) — this only affects what the MODEL
 * sees in its history, where a single 64 KB preview burned ~87k tokens and
 * taught the model to echo base64 back (the "AI writes full base64"
 * failure). Vision analysis happens server-side (/api/vision) and returns
 * a text description, so nothing functional depends on the encoded bytes.
 */
export function redactBase64Payloads(text: string): string {
  if (!text || text.length < BASE64_REDACT_THRESHOLD) return text;
  let out = text.replace(DATA_URL_RE, (_m, mime: string, payload: string) =>
    `data:${mime};base64,[${payload.length} chars omitted — binary payload]`,
  );
  if (out !== text) {
    // First pass already redacted data URLs; only rerun the bare-blob pass
    // when something still looks like an encoded blob.
    if (!LONG_B64_RE.test(out)) return out;
    LONG_B64_RE.lastIndex = 0;
  }
  out = out.replace(LONG_B64_RE, (m) =>
    `[${m.length} chars omitted — base64 payload]`,
  );
  return out;
}

function truncateResult(_toolName: string, result: string): string {
  // NO truncation of real results — the user requested all tool results be
  // sent in full to the AI without length limits. The ONE exception:
  // encoded binary payloads (data URLs / long base64 runs) are redacted to
  // short markers — they are pure context poison (tens of thousands of
  // tokens for zero information) and the PRD explicitly forbids them in
  // conversation history. The UI's copy of every result stays unredacted
  // (it flows through the tool_result event, not through this function).
  return redactBase64Payloads(result);
}

// ---------------------------------------------------------------------------
// Chat Completions message shape (what we send to the provider).
// ---------------------------------------------------------------------------

export interface ChatCompletionMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  /** For assistant messages that requested tools. */
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  /** For tool-result messages. */
  tool_call_id?: string;
  name?: string;
  /** DeepSeek/moonshot/g4f reasoning_content — some thinking-mode providers
   *  REQUIRE it on tool rounds. NOT sent by default (strict OpenAI-compatible
   *  validators reject unknown fields with a generic 400); streamRound's
   *  self-healing promotes the symbol-carried reasoning (see WIRE_REASONING)
   *  to this field when the provider explicitly demands it. */
  reasoning_content?: string;
}

/** Symbol-keyed sidecar for an assistant message's reasoning. Symbol keys
 *  are DROPPED by JSON.stringify, so the reasoning rides along in the
 *  message objects without ever reaching the wire — until the reasoning
 *  self-healing copies it onto `reasoning_content` for providers that
 *  demand the replay (LLM HTTP 400 fix). */
const WIRE_REASONING = Symbol("wireReasoning");
type WireReasoningCarrier = { [WIRE_REASONING]?: string };

/** Attach reasoning to a wire message under the invisible symbol key. */
function carryReasoning(msg: ChatCompletionMessage, reasoning: string | null | undefined): void {
  (msg as unknown as WireReasoningCarrier)[WIRE_REASONING] = reasoning ?? undefined;
}

/** The reasoning-replay decision, shared between runAgentTurn (which builds
 *  messages) and streamRound (which sees the provider's 400 and can flip
 *  it mid-turn). */
interface ReasoningReplayState {
  enabled: boolean;
}

interface ChatCompletionTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

// ---------------------------------------------------------------------------
// SSE parser — turns a ReadableStream<Uint8Array> into a stream of parsed
// JSON chunks. ROBUST EVENT FRAMING (Browser-Tool Reliability PRD §13):
//   1. Buffer incoming bytes; normalize CRLF → LF (some proxies rewrite
//      line endings — without this, "\r\n\r\n"-separated streams never
//      split and every event was silently lost).
//   2. Split COMPLETE events only (double newline) — partial tails stay
//      buffered until more bytes arrive.
//   3. Join multi-line `data:` fields with \n BEFORE parsing (a JSON payload
//      split across data lines is ONE event, not several broken ones).
//   4. Parse each event's JSON independently — a malformed payload is
//      logged as a transport error and DROPPED; it can never throw, never
//      break the loop, and never terminates the agent turn.
//   5. `data: [DONE]` flips the sawDone out-param (premature-EOF detection).
// ---------------------------------------------------------------------------

export async function* parseSSEStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
  /** Out-param: set to true when the provider's `data: [DONE]` marker
   *  arrives. Lets the caller distinguish a COMPLETED stream from one the
   *  gateway/proxy cut off mid-generation (premature-EOF detection). */
  meta?: { sawDone?: boolean },
): AsyncGenerator<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let buffer = "";
  /** Malformed-event accounting (PRD §13 §7: record, don't die). Only the
   *  FIRST few are logged in detail — a storm of them still counts. */
  let malformed = 0;

  // STREAM IDLE TIMEOUT (the "completely sticks for 1-2 minutes" fix): a
  // gateway/proxy that accepts the request and then goes SILENT used to
  // hang reader.read() FOREVER — the UI streamed, slowed, stuck with a
  // live "Writing" indicator and nothing else happened until the user
  // reloaded (losing the turn). Now: no chunk for STREAM_IDLE_TIMEOUT_MS
  // → cancel the body + throw an "idle timeout" transport error, which
  // the transient-retry classifier already routes into the bounded
  // rewind-and-retry ladder (the round re-streams; content never
  // duplicates).
  const readWithIdleTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `idle timeout — the provider stream sent nothing for ${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)}s`,
              ),
            ),
          STREAM_IDLE_TIMEOUT_MS,
        );
      });
      return await Promise.race([reader.read(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  /** Parse ONE complete SSE block → zero or more parsed JSON payloads. */
  const parseBlock = (rawEvent: string): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = [];
    const dataLines: string[] = [];
    for (const line of rawEvent.split("\n")) {
      const trimmedEnd = line.replace(/\r$/, "");
      if (trimmedEnd.startsWith("data:")) {
        dataLines.push(trimmedEnd.slice(5).replace(/^ /, ""));
      }
      // `event:` / `id:` / `: keepalive` comment lines are ignored — only
      // the data payload matters for the chat-completions wire format.
    }
    if (dataLines.length === 0) return out;
    const payload = dataLines.join("\n");
    const trimmed = payload.trim();
    if (!trimmed) return out;
    if (trimmed === "[DONE]") {
      if (meta) meta.sawDone = true;
      return out;
    }
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch {
      malformed += 1;
      if (malformed <= 3) {
        console.warn(
          "[agent] SSE transport: dropped a malformed event (stream continues)",
          trimmed.slice(0, 160),
        );
      }
      // PRD §13: reject the malformed individual event, keep the stream.
    }
    return out;
  };

  try {
    while (true) {
      if (signal?.aborted) return;
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await readWithIdleTimeout();
      } catch (idleErr) {
        // Abandon the dead body (cancels the download; releaseLock alone
        // cannot run with a read pending) — the idle-timeout error then
        // flows into the caller's transient-retry ladder.
        try {
          await reader.cancel();
        } catch {
          // already errored/closed — nothing to cancel
        }
        throw idleErr;
      }
      const { done, value } = readResult;
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      // SSE events are separated by a blank line.
      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const parsed of parseBlock(rawEvent)) {
          yield parsed;
        }
      }
    }
    // Flush any trailing complete-looking block (stream ended).
    const tail = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (tail) {
      for (const parsed of parseBlock(tail)) {
        yield parsed;
      }
    }
    if (malformed > 0) {
      logWarn("agent", `SSE transport recovered from ${malformed} malformed event(s) — the stream continued`, {
        context: { malformed_events: malformed },
      });
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

function nowISO(): string {
  return new Date().toISOString();
}

/** Pull `content` / `reasoning_content` / `reasoning` / `thinking` deltas
 *  out of a streamed chunk. Returns null if the chunk is a no-op. */
interface DeltaAccumulator {
  text?: string;
  thinking?: string;
  reasoning?: string;
  toolCalls?: Array<{
    index: number;
    id?: string;
    name?: string;
    arguments?: string;
  }>;
}

export function extractDelta(chunk: Record<string, unknown>): DeltaAccumulator | null {
  const choices = chunk.choices as
    | Array<{ delta?: Record<string, unknown>; finish_reason?: string | null; stop_reason?: string | null }>
    | undefined;
  if (!choices || choices.length === 0) {
    // Could still carry a `usage` chunk — caller handles that separately.
    if (chunk.usage) return {};
    return null;
  }
  const choice = choices[0];
  if (!choice) return null;
  const delta = (choice.delta ?? {}) as Record<string, unknown>;
  const out: DeltaAccumulator = {};
  if (typeof delta.content === "string" && delta.content.length > 0) {
    out.text = delta.content;
  }
  // Reasoning (DeepSeek/Moonshot/g4f) — `reasoning_content` is the canonical
  // field, some relays also expose `reasoning`.
  const reasoning =
    (delta.reasoning_content as string | undefined) ??
    (delta.reasoning as string | undefined);
  if (typeof reasoning === "string" && reasoning.length > 0) {
    out.reasoning = reasoning;
  }
  // Thinking (Anthropic-style native reasoning, relayed by some proxies).
  const thinking = delta.thinking as string | undefined;
  if (typeof thinking === "string" && thinking.length > 0) {
    out.thinking = thinking;
  }
  // Tool calls.
  const toolCalls = delta.tool_calls as
    | Array<{
        index: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>
    | undefined;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    out.toolCalls = toolCalls.map((tc) => ({
      index: tc.index,
      id: tc.id,
      name: tc.function?.name,
      arguments: tc.function?.arguments,
    }));
  } else {
    // LEGACY `function_call` (tool-reliability PRD §7.2 — "incorrect
    // handling of tool_calls and function_call"): pre-tools-API OpenAI-compat
    // providers stream a single call as delta.function_call {name, arguments}
    // with NO index and NO id. Normalize it to the modern tool_calls shape
    // (index 0 — the legacy protocol allows at most ONE call per message) so
    // the accumulator + executor handle it identically. Without this, the
    // call surfaced as visible text and never executed.
    const fc = delta.function_call as
      | { name?: string; arguments?: string }
      | undefined;
    if (fc && typeof fc === "object" && (fc.name || fc.arguments)) {
      out.toolCalls = [{ index: 0, name: fc.name, arguments: fc.arguments }];
    }
  }
  return out;
}

/** Pull the finish reason out of a chunk — handles both `finish_reason`
 *  (OpenAI standard) and `stop_reason` (vLLM). */
export function extractFinishReason(chunk: Record<string, unknown>): string | null {
  const choices = chunk.choices as
    | Array<{ finish_reason?: string | null; stop_reason?: string | null }>
    | undefined;
  if (!choices || choices.length === 0) return null;
  const choice = choices[0];
  if (!choice) return null;
  return choice.finish_reason ?? choice.stop_reason ?? null;
}

// ---------------------------------------------------------------------------
// Index-less tool-call delta resolution (tool-reliability PRD §7.2 — "tool
// calls split across multiple SSE chunks" / "tool-call IDs arriving in
// separate chunks").
//
// Standard OpenAI chunks key each streamed call by `index`. Some OpenAI-
// compatible providers OMIT it — keying purely on `tc.index` then merged
// every parallel call into ONE accumulator entry (Map key `undefined`),
// concatenating distinct JSON payloads into a malformed blob that then
// failed as MALFORMED_TOOL_ARGUMENTS instead of executing.
//
// Resolution order for a delta with no index:
//   1. an `id` that matches an existing entry → that entry's key (ids may
//      arrive on a separate chunk from the arguments);
//   2. a NAME delta that differs from the most recent entry's name WHILE
//      that entry is already accumulating arguments → a NEW call started →
//      allocate the next free slot;
//   3. otherwise → the most recently created entry (argument continuation);
//   4. empty accumulator → slot 0.
// ---------------------------------------------------------------------------

export interface AccumulatedToolCallEntry {
  key: number;
  id: string;
  name: string;
  args: string;
}

function nextFreeAccumulatorKey(entries: readonly AccumulatedToolCallEntry[]): number {
  let k = 0;
  while (entries.some((e) => e.key === k)) k++;
  return k;
}

/** Resolve which accumulator slot a streamed tool-call delta belongs to. */
export function resolveToolCallAccumulatorKey(
  tc: { index?: number; id?: string; name?: string; arguments?: string },
  entries: readonly AccumulatedToolCallEntry[],
): number {
  if (typeof tc.index === "number") return tc.index;
  if (tc.id) {
    const byId = entries.find((e) => e.id === tc.id);
    if (byId) return byId.key;
    // ID BACKFILL (tool-reliability PRD §7.2 — "ids arriving on separate
    // chunks"): some gateways emit the call's {name, arguments} first and
    // its id on a LATER chunk. When that id arrives WITH the name, match
    // the existing id-less entry with the same name instead of allocating
    // a stray slot — the stray left the real entry id-less, so the
    // executor minted a synthetic id the provider later rejected on
    // replay.
    if (tc.name) {
      const byName = entries.find((e) => !e.id && e.name === tc.name);
      if (byName) return byName.key;
    }
    return nextFreeAccumulatorKey(entries);
  }
  const last = entries[entries.length - 1];
  if (!last) return 0;
  if (
    tc.name &&
    last.args.length > 0 &&
    last.name &&
    last.name !== tc.name
  ) {
    return nextFreeAccumulatorKey(entries);
  }
  return last.key;
}

/**
 * Parse DSML (DeepSeek-style Markup Language) tool calls from text content.
 * Some providers (e.g. FreeGPT/freeaixyz4all) don't support the standard
 * OpenAI tool_calls API — instead, the model writes tool calls as XML-like
 * tags in the text:
 *
 *   <｜｜DSML｜｜tool_calls>
 *   <｜｜DSML｜｜invoke name="list_chats">
 *   </｜｜DSML｜｜invoke>
 *   <｜｜DSML｜｜invoke name="run_terminal">
 *   <｜｜DSML｜｜parameter name="command" string="true">ls -la</｜｜DSML｜｜parameter>
 *   </｜｜DSML｜｜invoke>
 *   </｜｜DSML｜｜tool_calls>
 *
 * This parser detects the pattern, extracts tool name + args, and returns
 * them as a tool_calls array (same format as the standard API). The caller
 * then strips the DSML tags from the visible text.
 *
 * Returns { toolCalls: [...], cleanText: "..." } or null if no DSML found.
 */
function parseDSMLToolCalls(text: string): {
  toolCalls: Array<{ index: number; id: string; name: string; arguments: string }>;
  cleanText: string;
} | null {
  // Quick check — if the DSML marker isn't in the text, skip.
  if (!text.includes("DSML")) return null;

  let cleanText = text;
  const toolCalls: Array<{ index: number; id: string; name: string; arguments: string }> = [];
  let index = 0;

  // Remove the entire <｜｜DSML｜｜tool_calls>...</｜｜DSML｜｜tool_calls> block.
  // The special character ｜ (U+FF5C) is used by DeepSeek.
  const dsmlBlockRe = /<｜｜DSML｜｜tool_calls>([\s\S]*?)<\/｜｜DSML｜｜tool_calls>/g;
  const dsmlBlockMatch = dsmlBlockRe.exec(text);

  if (!dsmlBlockMatch) {
    // Also try without closing tag (streaming — may be incomplete).
    const openTag = "<｜｜DSML｜｜tool_calls>";
    const openIdx = text.indexOf(openTag);
    if (openIdx === -1) return null;
    // Has open tag but no close — extract from open tag to end.
    const block = text.slice(openIdx + openTag.length);
    cleanText = text.slice(0, openIdx).trim();

    // Parse invoke tags from the block.
    const invokeRe = /<｜｜DSML｜｜invoke\s+name="([^"]+)">([\s\S]*?)(?:<\/｜｜DSML｜｜invoke>|$)/g;
    let invokeMatch;
    while ((invokeMatch = invokeRe.exec(block)) !== null) {
      const name = invokeMatch[1]!;
      const body = invokeMatch[2] ?? "";
      const args: Record<string, unknown> = {};

      // Parse <｜｜DSML｜｜parameter name="X" string="true">VALUE</｜｜DSML｜｜parameter>
      const paramRe = /<｜｜DSML｜｜parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/｜｜DSML｜｜parameter>/g;
      let paramMatch;
      while ((paramMatch = paramRe.exec(body)) !== null) {
        const paramName = paramMatch[1]!;
        const paramValue = paramMatch[2]!.trim();
        args[paramName] = paramValue;
      }

      toolCalls.push({
        index: index++,
        id: `dsml_${Date.now()}_${index}`,
        name,
        arguments: JSON.stringify(args),
      });
    }
  } else {
    // Has both open and close tags.
    cleanText = (text.slice(0, dsmlBlockMatch.index) + text.slice(dsmlBlockRe.lastIndex)).trim();
    const block = dsmlBlockMatch[1] ?? "";

    const invokeRe = /<｜｜DSML｜｜invoke\s+name="([^"]+)">([\s\S]*?)<\/｜｜DSML｜｜invoke>/g;
    let invokeMatch;
    while ((invokeMatch = invokeRe.exec(block)) !== null) {
      const name = invokeMatch[1]!;
      const body = invokeMatch[2] ?? "";
      const args: Record<string, unknown> = {};

      const paramRe = /<｜｜DSML｜｜parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/｜｜DSML｜｜parameter>/g;
      let paramMatch;
      while ((paramMatch = paramRe.exec(body)) !== null) {
        const paramName = paramMatch[1]!;
        const paramValue = paramMatch[2]!.trim();
        args[paramName] = paramValue;
      }

      toolCalls.push({
        index: index++,
        id: `dsml_${Date.now()}_${index}`,
        name,
        arguments: JSON.stringify(args),
      });
    }
  }

  if (toolCalls.length === 0 && !dsmlBlockMatch) return null;

  return { toolCalls, cleanText };
}

// ---------------------------------------------------------------------------
// Fenced tool-call parser (```tool_call JSON blocks in TEXT content).
//
// Several free-gateway upstreams (freeaixyz4all's toolbaz/ua providers, other
// OpenAI-compatible gateways) do NOT emit the standard delta.tool_calls SSE
// chunks. Instead the model writes the tool call as a fenced code block in
// the plain text stream:
//
//   ```tool_call
//   [{"name":"get_weather","arguments":{"city":"Tokyo"}}]
//   ```
//
// This parser detects the block, converts it into the standard tool_calls
// shape (arguments stringified like the API would), and strips the block
// from the visible text. Handles: JSON array or single object, arguments
// as object OR string, multiple fences, and an unterminated fence (mid-
// streaming) — everything after the opener is treated as the body.
// ---------------------------------------------------------------------------

/** A complete fence opener: ```tool_call / ```tool_calls / ```tool-call /
 *  ```function_call (case-insensitive, optional trailing newline). */
const FENCE_OPEN_RE = /```(?:tool_calls?|tool-calls?|function[_\s-]*calls?)\s*\n?/i;
/** All complete fence blocks (opener … closing ```). */
const FENCE_FULL_RE = /```(?:tool_calls?|tool-calls?|function[_\s-]*calls?)\s*\n?([\s\S]*?)```/gi;

function parseFencedToolCalls(text: string): {
  toolCalls: Array<{ index: number; id: string; name: string; arguments: string }>;
  cleanText: string;
} | null {
  if (!FENCE_OPEN_RE.test(text)) return null;

  const toolCalls: Array<{ index: number; id: string; name: string; arguments: string }> = [];
  let index = 0;

  const consume = (body: string): void => {
    const trimmed = body.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return; // incomplete/malformed JSON — ignore
    }
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as {
        name?: string;
        arguments?: unknown;
        function?: { name?: string; arguments?: unknown };
      };
      const name = obj.name ?? obj.function?.name;
      if (typeof name !== "string" || !name) continue;
      const rawArgs = obj.arguments ?? obj.function?.arguments ?? {};
      const argumentsStr =
        typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
      toolCalls.push({
        index: index++,
        id: `fence_${Date.now()}_${index}`,
        name,
        arguments: argumentsStr,
      });
    }
  };

  const fullMatches = [...text.matchAll(FENCE_FULL_RE)];
  let cleanText: string;
  if (fullMatches.length > 0) {
    for (const m of fullMatches) consume(m[1] ?? "");
    cleanText = text.replace(FENCE_FULL_RE, "").trim();
  } else {
    // Unterminated fence (streaming or a provider that never closes it):
    // the body runs from just after the opener to the end of the text.
    const open = FENCE_OPEN_RE.exec(text);
    if (!open || open.index < 0) return null;
    consume(text.slice(open.index + open[0].length));
    cleanText = text.slice(0, open.index).trim();
  }

  if (toolCalls.length === 0) {
    // A fence exists but nothing parsed yet — report the cleaned text with
    // zero calls so callers can still strip the raw block from the UI.
    return { toolCalls, cleanText };
  }
  return { toolCalls, cleanText };
}

// ---------------------------------------------------------------------------
// Qwen-style XML tool-call parser (tool-reliability PRD §7.2 — provider-
// specific streaming formats). Qwen models served through gateways without
// native tool-calling write calls as XML tags in the plain TEXT stream:
//
//   <tool_call>
//   {"name": "get_current_weather", "arguments": {"location": "Paris"}}
//   

/**
 * While streaming, hold back the tail of the accumulated text if it could be
 * the START of a tool-call fence opener — e.g. "…answer. ``" or "…```tool_ca".
 * Returns the index up to which text is safe to render immediately.
 */
function fenceSafeEmitIndex(s: string, from: number): number {
  const lastTick = s.lastIndexOf("```", s.length - 1);
  if (lastTick === -1 || lastTick < from) return s.length;
  const tail = s.slice(lastTick + 3).toLowerCase();
  if (tail === "") return lastTick; // bare "```" — might be the opener start
  const openers = ["tool_call", "tool_calls", "tool-call", "tool-calls", "function_call", "function_calls"];
  for (const op of openers) {
    if (op.startsWith(tail)) return lastTick; // partial keyword match
  }
  return s.length; // normal markdown fence (```python etc.) — safe to emit
}

// ---------------------------------------------------------------------------
// Bracket text-mode tool calls — "[Calling <name> with <json>]".
//
// wire-compat's toolText downgrade teaches models (via their own history)
// to write tool calls as plain-text bracket lines. Strict gateways that 400
// on native tool structures leave the model no other channel, so it echoes
// the bracket format back as TEXT. Before these parsers that echo was
// treated as ordinary assistant content: raw JSON leaked into the bubble
// (worst on auto-stop, where the partial line was persisted verbatim) and
// no tool ever executed — the "AI never uses writing tools, just dumps
// [Calling web_fetch with {...}]" failure. The bracket parsers convert the
// echo into REAL tool calls (same contract as the DSML/fence parsers) and
// strip the lines from the visible text, with a streaming holdback so the
// payload never even flashes while it is being generated.
// ---------------------------------------------------------------------------

/** The bracket call opener, exactly as wire-compat's toolCallsAsText writes it. */
const BRACKET_CALL_OPEN = "[Calling ";
/** Complete bracket call line: [Calling <name> with <args>] (single line —
 *  toolCallsAsText stringifies args with JSON.stringify, no raw newlines). */
const BRACKET_CALL_LINE_RE = /^\[Calling ([A-Za-z0-9_.\-]+) with (.+)\]\s*$/;
/** A line that has begun a bracket call but never closed it (stream cut
 *  mid-args, or an echo of the 2000-char truncated wire format). */
const BRACKET_CALL_PARTIAL_RE = /^\[Calling ([A-Za-z0-9_.\-]+) with /;
/** Live (streaming) match for a call whose NAME is already complete. */
const BRACKET_CALL_HEAD_RE = /\[Calling ([A-Za-z0-9_.\-]+) with /g;

/**
 * Parse bracket-format tool calls out of TEXT content. Returns null when no
 * bracket opener exists at all. Every line that starts an opener is stripped
 * from cleanText regardless of whether it yields an executable call — the
 * raw internal payload must never surface as assistant text. Exported for
 * the subagent runtime (same wire-compat echo affects subagent streams).
 */
export function parseBracketToolCalls(
  text: string,
  knownToolNames?: ReadonlySet<string>,
): {
  toolCalls: Array<{ index: number; id: string; name: string; arguments: string }>;
  cleanText: string;
} | null {
  if (!text.includes(BRACKET_CALL_OPEN)) return null;

  const toolCalls: Array<{ index: number; id: string; name: string; arguments: string }> = [];
  const kept: string[] = [];
  let index = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const complete = BRACKET_CALL_LINE_RE.exec(trimmed);
    const partial = complete ? null : BRACKET_CALL_PARTIAL_RE.exec(trimmed);
    if (complete || partial) {
      const name = (complete ?? partial)![1]!;
      const rawArgs = complete ? (complete[2] ?? "") : trimmed.slice((partial ?? complete)![0].length);
      // Only materialize a tool call when the name is a real tool in this
      // round's registry AND the args are usable JSON (or repairable —
      // parseToolCallArguments handles truncation downstream and the
      // premature-cut guard drops unrepairable ones). A prose line that
      // happens to match ("[Calling your bluff with {nothing}]") is not a
      // call: it is stripped but never executed.
      if (!knownToolNames || knownToolNames.has(name)) {
        const parsed = parseToolCallArguments(rawArgs);
        if (!parsed.malformed || partial) {
          toolCalls.push({
            index,
            id: `bracket_${index}`,
            name,
            arguments: rawArgs,
          });
          index++;
          continue;
        }
      }
      // Stripped, not executed (unknown tool / prose echo).
      continue;
    }
    // Bare opener stub ("[Calling", "[Calling web_fetch…") — internal echo
    // text; strip so it can never reach the bubble.
    if (trimmed.startsWith(BRACKET_CALL_OPEN) || trimmed === "[Calling") {
      continue;
    }
    kept.push(line);
  }
  if (toolCalls.length === 0 && kept.length === text.split("\n").length) return null;
  return { toolCalls, cleanText: kept.join("\n") };
}

/**
 * While streaming, hold back the tail of the accumulated text if it could
 * be the START of a bracket opener — "[", "[C", "[Callin"… — or if a full
 * opener already exists at/after `from` (the whole call line from there on
 * is internal payload text). Returns the index up to which text is safe to
 * render immediately.
 */
function bracketSafeEmitIndex(s: string, from: number): number {
  const open = s.indexOf(BRACKET_CALL_OPEN, from);
  if (open >= 0) return open;
  const tailStart = Math.max(from, s.length - BRACKET_CALL_OPEN.length);
  const tail = s.slice(tailStart);
  const lb = tail.lastIndexOf("[");
  if (lb !== -1 && BRACKET_CALL_OPEN.startsWith(tail.slice(lb))) {
    return tailStart + lb;
  }
  return s.length;
}

function extractUsage(chunk: Record<string, unknown>): {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
} | null {
  const usage = chunk.usage as
    | {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      }
    | undefined;
  if (!usage) return null;
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
  };
}

// ---------------------------------------------------------------------------
// Stream a single round of Chat Completions.
// ---------------------------------------------------------------------------

interface RoundResult {
  content: string;
  /** Text that was generated BEFORE the first tool call in this round.
   *  Used by buildAssistantParts to place pre-tool text above the tool card. */
  textBeforeTools?: string;
  thinking: string;
  reasoning: string;
  toolCalls: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    /** True when the streamed argument JSON was invalid. When `true` and
     *  the payload could not be repaired, the tool is NEVER executed —
     *  the runtime resolves it to a structured MALFORMED_TOOL_ARGUMENTS
     *  tool result instead (tool errors stay tool errors; they never
     *  escalate into provider errors/retries). */
    malformed?: boolean;
    /** The RAW argument string as accumulated from the stream — the wire
     *  replay goes through `wireSafeArguments(rawArgs)` so a truncated
     *  payload is NEVER sent back to the provider verbatim. */
    rawArgs?: string;
  }>;
  finishReason: string | null;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  aborted: boolean;
}

async function streamRound(
  opts: {
    messages: ChatCompletionMessage[];
    tools: ChatCompletionTool[];
    provider: AgentTurnOptions["provider"];
    temperature?: number | null;
    thinkingEffort?: "low" | "medium" | "high" | null;
    emit: (e: WSEvent) => void;
    signal?: AbortSignal;
    /** 1-based agent round number — stamped into the model_request_start
     *  event so the UI can create a separate reasoning panel per round. */
    roundNumber?: number;
    /** Shared reasoning-replay decision (see ReasoningReplayState). */
    reasoningReplay?: ReasoningReplayState;
    /** STREAMING CHECKPOINT HOOK (the "partial content vanishes on refresh"
     *  fix): called as the round's text/thinking/reasoning accumulates so
     *  the caller can persist a throttled is_streaming checkpoint — a
     *  refresh mid-stream then always finds a settle-able assistant row. */
    onStreamProgress?: (state: {
      content: string;
      thinking: string;
      reasoning: string;
    }) => void;
    /** TURN-SCOPED ID DEDUPE (see runAgentTurn's seenToolCallIds block):
     *  maps a raw provider tool-call id to the unique id THIS turn uses.
     *  Called at the finalization of the round's accumulated tool calls.
     *  Absent (older callers) → ids pass through untouched. */
    dedupeToolCallId?: (raw: string) => string;
    /** Same dedupe for the MID-STREAM PRE-EMIT card id (must agree with the
     *  finalization id so the processor adopts the same placeholder).
     *  Absent → the raw id is used. */
    preemitToolCallId?: (raw: string) => string;
  },
): Promise<RoundResult> {
  const {
    messages,
    tools,
    provider,
    temperature,
    thinkingEffort,
    emit,
    signal,
    roundNumber,
    reasoningReplay,
    onStreamProgress,
    dedupeToolCallId,
    preemitToolCallId,
  } = opts;

  // Bracket text-mode echoes are only executed when the echoed name is a
  // REAL tool in this round's registry (kills prose false positives).
  const knownToolNames = new Set<string>(
    tools.map((t) => t?.function?.name).filter((n): n is string => !!n),
  );

  // Target URL — the ONE shared construction (provider-resolution): the
  // provider's base URL + the standard /chat/completions suffix, unless the
  // row's no_prefix flag says to use the base as-is.
  const targetUrl = chatCompletionsUrl(provider.baseUrl, provider.noPrefix);

  // STRICT-GATEWAY WIRE COMPAT (LLM HTTP 400 fix): the wire copy of the
  // messages is rebuilt through buildWireMessages on EVERY request (and
  // re-rebuilt by each self-healing retry) so the runtime's own `messages`
  // array — which persistence and later rounds still read in NATIVE form —
  // is never mutated by a downgrade. `wireMode` is a live reference into the
  // session-scoped registry: steps learned by nextStrictGatewayStep below
  // are honored by the next buildBody() call.
  //
  // BEGIN-OF-TURN RESET: a noTools step learned on an earlier turn's generic
  // 400 (content-filter false positive) must NOT strip this turn's tools —
  // use_browser et al. get a fresh chance every turn ("browser tool isn't
  // available in this mode" fix).
  beginTurnWireCompat(provider.baseUrl, provider.model);
  const wireMode = getWireCompat(provider.baseUrl, provider.model);
  const buildBody = (): Record<string, unknown> => {
    const b: Record<string, unknown> = {
      model: provider.model,
      messages: buildWireMessages(messages, wireMode),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (
      tools.length > 0 &&
      provider.toolsEnabled !== false &&
      wireAllowsTools(provider.baseUrl, provider.model)
    ) {
      b.tools = tools;
      b.tool_choice = "auto";
    }
    if (typeof temperature === "number") b.temperature = temperature;
    // Provider-specific thinking toggle (e.g. Poolside's chat_template_kwargs).
    if (provider.thinkingEnabled) {
      b.chat_template_kwargs = { enable_thinking: true };
    }
    if (thinkingEffort) {
      // OpenAI reasoning effort hint + DeepSeek-style `thinking` flag — the
      // proxy passes both through; the provider ignores whichever it doesn't
      // recognise.
      b.reasoning_effort = thinkingEffort;
      b.thinking = { type: "enabled", effort: thinkingEffort };
    }
    applyParamPolicy(b, {
      baseUrl: provider.baseUrl,
      model: provider.model,
      disabledParams: provider.disabledParams,
    });
    return b;
  };
  let body = buildBody();
  // Self-healing bookkeeping: params stripped below land here so the loop
  // can't strip forever.
  const strippedParams = new Set<string>();

  emit({ type: "llm_started", timestamp: nowISO() });

  // RATE-LIMIT POLICY (user-requested change): NO automatic retries on
  // 429/529/rate-limit — the old backoff loop silently burned 3+ extra
  // requests per failure (devouring rate-limited providers' quotas) while
  // the UI showed "retrying automatically". A rate limit now FAILS FAST
  // with a clear, actionable message + full provider body in the Logs
  // panel. Two narrow exceptions still retry because they never reach the
  // model (zero quota cost): the 400 self-healing ladder (it FIXES the
  // request, not just re-sends it) and the transient-gateway retry below.
  let response: Response;
  // ERROR-BODY ACCUMULATOR (single-consumption semantics): the 400 branch
  // reads the body ONCE — no clone() — and the !ok error branch below REUSES
  // that text instead of touching the body again. `response.clone()` on a
  // browser Response is spec-legal before any read, but it tees the body and
  // any later read of the original runs on a half-consumed tee branch — on
  // Firefox/undici that surfaces as "Response body object should not be
  // disturbed or locked". One read, one owner, zero clones.
  let errorBodyText = "";
  // TRANSIENT GATEWAY RETRY (HTTP 502 fix): 502/503/504 blips get up to 2
  // quick retries inside this loop — see the retry block below.
  let gatewayRetries = 0;
  // Set when a 400 exhausted the self-healing ladder — the failure is NOT
  // structural, so the error branch surfaces the honest content-filter
  // explanation instead of the provider's cryptic generic body.
  let ladderExhausted = false;
  // Pass the target URL via ?url= query param — Vercel can't strip query
  // params. Use Accept: text/event-stream to signal streaming intent to
  // all proxies.
  const requestUrl = `${CHAT_PROXY_URL}?url=${encodeURIComponent(targetUrl)}`;
  // ANDROID WEBVIEW STREAMING FIX: streamingFetch runs this POST over
  // XHR-onprogress inside WebViews — the WebView's fetch() buffers response
  // bodies, which turned every foreground turn into "the whole answer
  // arrives at once" on Android.
  for (;;) {
    response = await streamingFetch(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-target-url": targetUrl,
        // ANONYMOUS-PROVIDER COMPAT: an EMPTY key must mean NO header — the
        // kilo anonymous gateway 401s on "Bearer " (empty token) while
        // serving the same :free models fine with no Authorization at all.
        ...(provider.apiKey
          ? { Authorization: `Bearer ${provider.apiKey}` }
          : {}),
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal,
      // Prevent browser/proxy from buffering the response.
      cache: "no-store",
    });
    // Per-response scoping: a stale body text from a previous attempt must
    // never leak into the next response's error reporting.
    errorBodyText = "";

    // PARAMETER SELF-HEALING: a 400 `unsupported_parameter` names the exact
    // offending field — strip it from the body, remember the ban for this
    // session, and retry immediately (does NOT consume a rate-limit attempt,
    // capped at 5 unique params per round).
    if (response.status === 400) {
      const errText = await response.text().catch(() => "");
      errorBodyText = errText;
      const badParam = parseUnsupportedParam(errText);
      if (badParam && !strippedParams.has(badParam) && body[badParam] !== undefined) {
        strippedParams.add(badParam);
        // TOOL PARAMS (tools / tool_choice): strip + retry ONE-SHOT only —
        // never learned, never persisted (param-policy refuses them; see
        // isToolParam). A 400 naming tools is too often a content-filter
        // false positive; the next turn re-attempts with the full tool
        // surface (use_browser included). This was the root cause of the
        // "browser tool isn't available in this mode" regression.
        learnParamBan(provider.baseUrl, provider.model, badParam); // no-op for tool params
        delete body[badParam];
        if (badParam === "reasoning_effort") delete body.thinking; // paired
        if (badParam === "thinking") delete body.reasoning_effort; // paired
        console.warn(`[agent] provider rejected '${badParam}' — stripped it and retrying`);
        logWarn("llm", `Provider rejected parameter '${badParam}' — stripped it and retrying`, {
          detail: errText,
          context: { model: provider.model, status: 400, fix: `removed '${badParam}'` },
        });
        continue;
      }
      // REASONING-REPLAY SELF-HEALING (LLM HTTP 400 fix): DeepSeek-style
      // thinking endpoints require reasoning_content on assistant tool-round
      // messages. It is withheld by default (strict-gateway compatibility);
      // when the provider's 400 explicitly demands it, promote every
      // symbol-carried reasoning onto the wire and retry the same request.
      if (
        reasoningReplay &&
        !reasoningReplay.enabled &&
        /reasoning_content/i.test(errText) &&
        /must be passed|required|pass(ed)? back|include/i.test(errText)
      ) {
        reasoningReplay.enabled = true;
        for (const m of messages) {
          if (m && m.role === "assistant") {
            const r = (m as unknown as WireReasoningCarrier)[WIRE_REASONING];
            if (typeof r === "string" && r) m.reasoning_content = r;
          }
        }
        console.warn("[agent] provider requires reasoning_content replay — restoring it and retrying");
        logWarn("llm", "Provider requires reasoning_content replay — restoring it and retrying", {
          detail: errText,
          context: { model: provider.model, status: 400 },
        });
        continue;
      }
      // STRICT-GATEWAY LADDER (LLM HTTP 400 fix, 2026-09-26): providers like
      // the gen.pollinations.ai community routes reject — with a GENERIC 400
      // "Something was wrong with the input data" — (a) role:"tool" result
      // messages, (b) assistant.tool_calls fields while a system message is
      // present, and (c) system prompts containing agent-workload wording
      // ("assistant", "directive", tool-USE instructions). Each ladder step
      // is learned per provider+model for the session and the body is
      // rebuilt; when the ladder is exhausted the original error surfaces.
      const healReason = nextStrictGatewayStep({
        baseUrl: provider.baseUrl,
        model: provider.model,
        messages,
        hasToolsParam: body.tools !== undefined,
        errorText: errText,
      });
      if (healReason) {
        console.warn(`[agent] 400 self-healing: ${healReason} — retrying`);
        logWarn("llm", `HTTP 400 self-healing: ${healReason} — retrying`, {
          detail: errText,
          context: { model: provider.model, status: 400 },
        });
        body = buildBody();
        continue;
      }
      // Ladder exhausted: every structural downgrade has been tried and the
      // provider still rejects the request — this is NOT a shape problem.
      // Verified live failure mode: the gen.pollinations.ai community routes
      // CONTENT-FILTER USER MESSAGES that mention tools/MCP/agent workloads
      // (benign messages with the same request shape pass) — no downgrade
      // can fix the user's own words.
      ladderExhausted = true;
    }

    // TRANSIENT GATEWAY RETRY (HTTP 502 fix): 502/503/504 come from the
    // provider's load balancer (e.g. the AWS ALB "502 Bad Gateway" HTML
    // page) when its upstream briefly hiccups — the request was NEVER
    // processed, so an immediate retry costs no quota and almost always
    // succeeds. Deliberately NOT rate-limit retrying (429/529 stay
    // fail-fast): the model never saw this request. Max 2 quick retries;
    // a failure that survives them surfaces below with the full body + an
    // honest explanation.
    if (
      (response.status === 502 || response.status === 503 || response.status === 504) &&
      gatewayRetries < 2
    ) {
      gatewayRetries += 1;
      const delayMs = gatewayRetries === 1 ? 700 : 1600;
      console.warn(
        `[agent] provider gateway hiccup (HTTP ${response.status}) — retrying in ${delayMs}ms (${gatewayRetries}/2)`,
      );
      logWarn("llm", `Provider gateway hiccup (HTTP ${response.status}) — retrying in ${delayMs}ms (${gatewayRetries}/2)`, {
        context: { model: provider.model, status: response.status, retry_in_ms: delayMs },
      });
      // Sleep, but wake early if the user aborts — the next fetch then
      // throws AbortError immediately, which keeps the clean user-stop path.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        if (signal) {
          if (signal.aborted) {
            clearTimeout(timer);
            resolve();
            return;
          }
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        }
      });
      continue;
    }

    // No rate-limit auto-retry (removed per user request) — fall through;
    // the !response.ok branch below surfaces a clear error.
    break;
  }

  if (!response.ok || !response.body) {
    let detail = `Provider returned ${response.status}`;
    // SINGLE-CONSUMPTION REUSE: a 400 body was already read once by the
    // self-heal branch — replay that text here instead of touching the
    // response body a second time (the disturbed-or-locked bug). Only a
    // response whose body was never read gets read now — exactly once.
    let rawBody = errorBodyText;
    if (!rawBody) {
      try {
        rawBody = await response.text();
      } catch {
        rawBody = "";
      }
    }
    if (rawBody) {
      try {
        const obj = JSON.parse(rawBody);
        const err = obj.error ?? obj.detail ?? obj.message;
        if (typeof err === "string") detail = err;
        else if (err && typeof err === "object") {
          detail = (err as { message?: string }).message ?? JSON.stringify(err);
        } else {
          detail = rawBody.slice(0, 500);
        }
      } catch {
        detail = rawBody.slice(0, 500);
      }
    }
    // A 404 from an HTML page almost always means the Base URL points at the
    // site root instead of the API root (the app appends /chat/completions).
    // Give the user an actionable hint instead of a wall of HTML.
    if (response.status === 404) {
      detail = `${detail.slice(0, 200)} — endpoint not found. Check the provider Base URL: the app calls {base}/chat/completions, so gateways like freeaixyz4all need the base "https://freeaixyz4all.vercel.app/api/v1" (not the site root).`;
    }
    // RATE-LIMIT fast-fail message (no auto-retry): make the next step
    // obvious instead of a cryptic provider string.
    if (response.status === 429 || response.status === 529 || /rate.?limit|too many requests|quota exceeded|resource_exhausted/i.test(rawBody)) {
      detail = `Rate limit reached (HTTP ${response.status}) — the provider is throttling requests. Wait a moment and send again, or switch model/provider. ${detail.slice(0, 200)}`;
    }
    // HONEST GATEWAY-DOWN ERROR (HTTP 502 fix): a 502/503/504 that survived
    // both quick retries means the provider's server is genuinely
    // unreachable right now — their load balancer answers with an HTML
    // error page ("502 Bad Gateway … alb") and the request was never
    // processed. Replace the wall of HTML with what actually happened +
    // the next step; the raw body stays in the Logs panel detail below.
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      detail =
        `Provider gateway is down (HTTP ${response.status}) — the provider's server is temporarily unreachable ` +
        `(their load balancer returned an error page; the request was never processed, so no quota was used). ` +
        `This is transient on the provider's side — wait a moment and send again, or switch model/provider.`;
    }
    // HONEST CONTENT-FILTER ERROR (ladder exhausted): a 400 that survived
    // every structural downgrade is almost always a provider-side content
    // filter on the CONVERSATION itself. Say so — the provider's generic
    // "Something was wrong with the input data" string explains nothing.
    if (response.status === 400 && ladderExhausted) {
      detail =
        `Provider rejected this request even in its most compatible form (HTTP 400). ` +
        `This is usually a provider-side CONTENT FILTER — some gateways (e.g. the gen.pollinations.ai community routes) reject messages that mention tools/MCP/agent workloads, which no request downgrade can fix. ` +
        `Rephrase your message (avoid words like "MCP", "tool", "Slack"), or switch model/provider. ` +
        `Raw: ${detail.slice(0, 150)}`;
    }
    // IN-APP ERROR LOG: the full provider error body + request context so
    // ANY provider failure is diagnosable from the Logs panel without
    // devtools. Secrets are redacted inside the logger.
    logError(
      "llm",
      `LLM request failed (HTTP ${response.status}${response.ok ? ", empty response body" : ""}): ${detail.slice(0, 300)}`,
      {
        detail: rawBody || undefined,
        context: {
          model: provider.model,
          endpoint: provider.noPrefix ? provider.baseUrl : targetUrl,
          status: response.status,
          stripped_params: Array.from(strippedParams).join(", ") || "none",
        },
      },
    );
    throw new Error(detail);
  }

  emit({
    type: "model_request_start",
    // `model` = the model actually serving THIS round (with the Auto
    // Router it can differ round to round; the event-processor stamps it
    // onto the assistant message so the UI badge shows the served model).
    // TOOL OBSERVABILITY (tool-reliability Part B): `tools` = how many tool
    // definitions ride this request; `wire` = the active strict-gateway
    // wire-compat mode — so "were tools even attached?" is answerable from
    // the Logs panel without devtools.
    data: {
      round: roundNumber ?? 1,
      model: provider.model,
      tools: tools.length,
      wire: `${wireMode.system}${wireMode.toolText ? "+toolText" : ""}${wireMode.noTools ? "+noTools" : ""}`,
    },
    timestamp: nowISO(),
  });

  // Accumulators — built up as deltas arrive.
  let content = "";
  let thinking = "";
  let reasoning = "";
  // Track text that came BEFORE the first tool call. When the AI generates
  // text → tool call → more text in the same round, we need to know which
  // text was "pre-tool" so buildAssistantParts can put it BEFORE the tool
  // card (not after). Without this, ALL text gets concatenated and placed
  // after the tool calls, making the response look cut/split.
  let textBeforeTools = "";
  const toolCallAccumulator = new Map<
    number,
    { id: string; name: string; args: string }
  >();
  // Track which tool call indices we've already pre-emitted (so we don't
  // emit duplicate tool_call events during streaming).
  const preEmittedToolCalls = new Set<number>();
  // Track whether we've already pre-emitted DSML tool calls (from FreeGPT
  // providers that send tool calls as XML text instead of delta.tool_calls).
  let dsmlPreEmitted = false;
  // FENCE (```tool_call) streaming state — free-gateway upstreams (e.g.
  // freeaixyz4all's toolbaz/ua providers) write tool calls as fenced JSON in
  // the TEXT stream. Once the opener is detected, all text from it onward is
  // swallowed here and parsed into real tool calls after the stream ends.
  let fenceMode = false;
  let fencePreEmitted = false;
  // BRACKET ("[Calling x with {…}]") streaming state — same swallow
  // machinery as fenceMode, but for wire-compat toolText echoes. The call
  // text never renders; a pending card is pre-emitted as soon as the tool
  // NAME is complete and the raw args stream into it live (below), so the
  // user sees writing tools working in real time.
  let bracketMode = false;
  let bracketStart = -1;
  const bracketPreEmitted = new Set<number>();
  const bracketArgLen = new Map<number, number>();
  let emittedTextLen = 0; // how much of `content` has been emitted as text_delta
  let finishReason: string | null = null;
  let usage: RoundResult["usage"];
  let aborted = false;
  const roundIndex = 0; // monotonically increasing part index for the UI.
  // PREMATURE-EOF DETECTION (auto-stop fix): a stream that ends without
  // `data: [DONE]`, without any finish_reason, and without a usage chunk
  // was CUT OFF (provider worker died / proxy closed early / Vercel
  // function limit) — not completed. Without this, a mid-generation cut
  // was treated as a normal final answer: the AI "auto stopped" with
  // partial text, no error, and nothing in the Logs panel.
  const streamMeta: { sawDone?: boolean } = {};

  // SILENT-STOP DIAGNOSTICS (auto-stop fix): providers that fail AFTER a
  // 200 (error payload inside the SSE stream, or a clean-but-empty stream)
  // used to end the turn as a "normal" empty final answer — the AI just
  // stopped with no error anywhere. These give every stop a visible reason.
  let chunksReceived = 0;
  let streamError: string | null = null;
  const rawTail: string[] = []; // last few raw chunks — the "why" for the Logs panel

  const reader = response.body.getReader();
  try {
    for await (const chunk of parseSSEStream(reader, signal, streamMeta)) {
      chunksReceived += 1;
      const raw = JSON.stringify(chunk);
      rawTail.push(raw.length > 400 ? `${raw.slice(0, 400)}…` : raw);
      if (rawTail.length > 6) rawTail.shift();
      const se = extractStreamError(chunk);
      if (se && !streamError) streamError = se; // remember; keep streaming in case content still arrives
      const delta = extractDelta(chunk);
      if (delta) {
        let progressDirty = false;
        if (delta.text) {
          content += delta.text;
          progressDirty = true;
          if (fenceMode && !bracketMode) {
            // Inside a ```tool_call block — swallow the text; the block is
            // parsed into tool calls after the stream ends.
            emittedTextLen = content.length;
          } else if (bracketMode) {
            // Inside a bracket call region — same swallow (parsed at end).
            emittedTextLen = content.length;
          } else {
            // Check whether the ACCUMULATED content now contains a complete
            // fence opener (it can span multiple deltas).
            const fenceOpen = FENCE_OPEN_RE.exec(content);
            const fenceIdx =
              fenceOpen && fenceOpen.index >= emittedTextLen ? fenceOpen.index : -1;
            // BRACKET TEXT-MODE DETECTION (wire-compat toolText echo): the
            // model starts writing "[Calling web_fetch with …" as TEXT.
            // Everything from the opener on is internal payload — swallow
            // it (never rendered) and parse it into real tool calls at
            // stream end. Whichever opener came FIRST owns the swallow.
            const bracketIdx = content.indexOf(BRACKET_CALL_OPEN, emittedTextLen);
            if (fenceIdx >= 0 && (bracketIdx === -1 || fenceIdx <= bracketIdx)) {
              // Emit the visible text between what we've emitted and the
              // opener start (strip DSML tags like before).
              const before = content
                .slice(emittedTextLen, fenceIdx)
                .replace(/<｜｜DSML｜｜[^>]*>/g, "")
                .replace(/<\/｜｜DSML｜｜[^>]*>/g, "");
              if (before) {
                emit({
                  type: "text_delta",
                  data: { index: roundIndex, content: before },
                  timestamp: nowISO(),
                });
              }
              emittedTextLen = fenceIdx;
              fenceMode = true;
              // Pre-emit a composing card so the user sees tool activity
              // immediately (same UX as the DSML path).
              if (!fencePreEmitted) {
                fencePreEmitted = true;
                emit({
                  type: "tool_call",
                  data: {
                    tool_name: "tool",
                    args: { _streaming: "Composing tool call…" } as Record<string, unknown>,
                    tool_call_id: `fence_composing_${Date.now()}`,
                    _preemit: true,
                  },
                  timestamp: nowISO(),
                });
              }
            } else if (bracketIdx >= 0) {
              const before = content.slice(emittedTextLen, bracketIdx);
              if (before) {
                emit({
                  type: "text_delta",
                  data: { index: roundIndex, content: before },
                  timestamp: nowISO(),
                });
              }
              emittedTextLen = bracketIdx;
              bracketMode = true;
              bracketStart = bracketIdx;
            } else {
              // No opener yet — emit the safe prefix, holding back a tail that
              // could be the START of a fence opener ("``", "```tool_ca"…) or
              // a bracket opener ("[", "[C", "[Callin"…).
              const safe = Math.min(
                fenceSafeEmitIndex(content, emittedTextLen),
                bracketSafeEmitIndex(content, emittedTextLen),
              );
              if (safe > emittedTextLen) {
                const chunkText = content
                  .slice(emittedTextLen, safe)
                  .replace(/<｜｜DSML｜｜[^>]*>/g, "")
                  .replace(/<\/｜｜DSML｜｜[^>]*>/g, "");
                if (chunkText) {
                  emit({
                    type: "text_delta",
                    data: { index: roundIndex, content: chunkText },
                    timestamp: nowISO(),
                  });
                }
                emittedTextLen = safe;
              }
            }
          }
          // BRACKET LIVE PRE-EMIT (real-time writing tools): as soon as a
          // bracket call's NAME is complete ("[Calling create_file with …"),
          // pre-emit a pending tool card for it, then keep streaming the raw
          // args into that card via tool_call_delta — the user watches the
          // AI write the file WHILE it writes, instead of after the stream
          // ends. One card per bracket call (stable `bracket_<n>` ids that
          // the post-stream parser reuses, so the final tool_call event
          // updates the same card into execution).
          if (bracketMode && bracketStart >= 0) {
            BRACKET_CALL_HEAD_RE.lastIndex = 0;
            const region = content.slice(bracketStart);
            let m: RegExpExecArray | null;
            let matchOrdinal = 0;
            while ((m = BRACKET_CALL_HEAD_RE.exec(region)) !== null) {
              const ordinal = matchOrdinal++;
              if (!bracketPreEmitted.has(ordinal)) {
                bracketPreEmitted.add(ordinal);
                emit({
                  type: "tool_call",
                  data: {
                    tool_name: m[1]!,
                    args: { _streaming: "" } as Record<string, unknown>,
                    tool_call_id: `bracket_${ordinal}`,
                    _preemit: true,
                  },
                  timestamp: nowISO(),
                });
                bracketArgLen.set(ordinal, 0);
              }
              // Stream the args-so-far suffix into the live card (only the
              // last, still-growing call gets delta updates).
              if (ordinal === bracketPreEmitted.size - 1) {
                const argsStart = m.index + m[0].length;
                const argsSoFar = region.slice(argsStart);
                const already = bracketArgLen.get(ordinal) ?? 0;
                if (argsSoFar.length > already) {
                  emit({
                    type: "tool_call_delta",
                    data: {
                      tool_calls: [
                        {
                          index: ordinal,
                          id: `bracket_${ordinal}`,
                          name: m[1]!,
                          arguments: argsSoFar.slice(already),
                        },
                      ],
                    },
                    timestamp: nowISO(),
                  });
                  bracketArgLen.set(ordinal, argsSoFar.length);
                }
              }
            }
          }
          // REAL-TIME DSML DETECTION: When we detect the DSML tool_calls
          // open tag in the accumulated content, try to parse any complete
          // invoke tags and pre-emit tool_call events so the UI shows the
          // tool card DURING streaming (not after). This is critical for
          // FreeGPT providers that send tool calls as DSML text — without
          // this, the tool card only appears after the stream ends.
          // We retry on every text delta because the DSML tags might be
          // incomplete on the first check (streaming — tags arrive in pieces).
          if (content.includes("DSML") && !dsmlPreEmitted) {
            const dsmlResult = parseDSMLToolCalls(content);
            if (dsmlResult && dsmlResult.toolCalls.length > 0) {
              for (const tc of dsmlResult.toolCalls) {
                emit({
                  type: "tool_call",
                  data: {
                    tool_name: tc.name,
                    args: { _streaming: tc.arguments } as Record<string, unknown>,
                    tool_call_id: tc.id,
                    _preemit: true,
                  },
                  timestamp: nowISO(),
                });
              }
              dsmlPreEmitted = true;
            }
            // If DSML tag detected but no complete invoke tags yet, emit a
            // "composing" tool_call so the user sees a card immediately.
            // The card will be updated when the invoke tags complete.
            if (!dsmlPreEmitted && content.includes("tool_calls")) {
              dsmlPreEmitted = true;
              emit({
                type: "tool_call",
                data: {
                  tool_name: "tool",
                  args: { _streaming: "Composing tool call…" } as Record<string, unknown>,
                  tool_call_id: `dsml_composing_${Date.now()}`,
                  _preemit: true,
                },
                timestamp: nowISO(),
              });
            }
          }
        }
        if (delta.thinking) {
          thinking += delta.thinking;
          progressDirty = true;
          emit({
            type: "thinking_delta",
            data: { index: roundIndex, content: delta.thinking },
            timestamp: nowISO(),
          });
        }
        if (delta.reasoning) {
          reasoning += delta.reasoning;
          progressDirty = true;
          emit({
            type: "reasoning_delta",
            data: { index: roundIndex, content: delta.reasoning },
            timestamp: nowISO(),
          });
        }
        // STREAMING CHECKPOINT HOOK: report the accumulated state so the
        // caller's throttled saver can persist an is_streaming row (the
        // "partial content vanishes on refresh" fix — see the runtime loop).
        // Bracket-format tool-call text is stripped from the checkpointed
        // content so an auto-stop mid-call can never persist the raw
        // internal payload into the transcript.
        if (progressDirty && onStreamProgress) {
          try {
            const checkpointContent =
              bracketMode || content.includes(BRACKET_CALL_OPEN)
                ? (parseBracketToolCalls(content)?.cleanText ?? content)
                : content;
            onStreamProgress({ content: checkpointContent, thinking, reasoning });
          } catch {
            // non-fatal — checkpointing must never break the stream
          }
        }
        if (delta.toolCalls) {
          // Capture text that came before the first tool call. This lets
          // buildAssistantParts place pre-tool text ABOVE the tool card.
          if (toolCallAccumulator.size === 0 && content) {
            textBeforeTools = content;
          }
          for (const tc of delta.toolCalls) {
            // INDEX-LESS DELTA FIX (tool-reliability PRD §7.2): resolve the
            // accumulator slot via resolveToolCallAccumulatorKey — providers
            // that omit `index` previously merged every parallel call into
            // ONE malformed entry (Map key `undefined`).
            const snapshot = Array.from(toolCallAccumulator.entries()).map(
              ([key, v]) => ({ key, id: v.id, name: v.name, args: v.args }),
            );
            const slot = resolveToolCallAccumulatorKey(tc, snapshot);
            // Empty id until a real one streams in (a synthetic nanoid
            // here would defeat resolveToolCallAccumulatorKey's id-backfill
            // name-match — it keys "no id yet" off empty). Fallbacks are
            // minted at pre-emit / finalization instead.
            const existing = toolCallAccumulator.get(slot) ?? {
              id: tc.id ?? "",
              name: tc.name ?? "",
              args: "",
            };
            if (tc.id) existing.id = tc.id;
            if (tc.name) existing.name = tc.name;
            if (tc.arguments) existing.args += tc.arguments;
            toolCallAccumulator.set(slot, existing);
          }
          // Emit tool_call_delta so the UI can show streaming tool call
          // arguments in realtime (the user sees the AI "writing" the file
          // content as it streams, instead of waiting for the full call to
          // complete before anything appears).
          emit({
            type: "tool_call_delta",
            data: { tool_calls: delta.toolCalls },
            timestamp: nowISO(),
          });
          // ALSO: Pre-emit a tool_call event as soon as we know the tool
          // name — even before the stream ends. Many LLM providers (g4f,
          // some OpenAI-compatible) send the entire tool call in one chunk
          // at the END of the stream, so tool_call_delta never fires during
          // streaming. By pre-emitting tool_call here (with status "pending"),
          // the UI shows the tool call card DURING streaming, not after.
          // The final tool_call event (after stream ends) will update it.
          for (const [index, tc] of toolCallAccumulator) {
            // Pre-emit as soon as we have EITHER a name OR an id. Even if
            // the name hasn't arrived yet, the card will show "Composing…"
            // and update when the name arrives.
            if ((tc.name || tc.id) && !preEmittedToolCalls.has(index)) {
              preEmittedToolCalls.add(index);
              // DEDUPED pre-emit id (turn-scoped) — must match the
              // finalization's id so the processor adopts THIS card.
              const preemitId = tc.id
                ? (preemitToolCallId?.(tc.id) ?? tc.id)
                : `pre-${roundIndex}-${index}`;
              emit({
                type: "tool_call",
                data: {
                  tool_name: tc.name || `pending-${index}`,
                  args: { _streaming: tc.args } as Record<string, unknown>,
                  // Stable UI id even while the real id hasn't streamed in
                  // yet (id-backfill accumulators keep id empty until the
                  // id chunk arrives; the final tool_call event re-keys).
                  tool_call_id: preemitId,
                  _preemit: true,
                },
                timestamp: nowISO(),
              });
            }
          }
        }
      }
      const fr = extractFinishReason(chunk);
      if (fr) finishReason = fr;
      const u = extractUsage(chunk);
      if (u) usage = u;
    }
  } catch (err) {
    if (signal?.aborted) {
      aborted = true;
      // Partial content is preserved — the caller will save it.
    } else if (isAbortLikeError(err)) {
      // The body stream was aborted WITHOUT the user stopping — the
      // proxy/gateway severed the connection or the browser suspended
      // the tab. That is a TRANSIENT transport failure, never a terminal
      // error: normalize it so the main loop's transient-retry path
      // re-streams this round (previously this surfaced as
      // "❌ Error: AbortError: BodyStreamBuffer was aborted" and killed
      // the turn — the AbortError auto-stop bug).
      throw new Error(
        "stream aborted by the network/proxy (BodyStreamBuffer was aborted) — auto-retrying",
      );
    } else {
      // Network blip mid-stream — keep what we have and re-throw so the
      // outer loop can emit an error event.
      throw err;
    }
  }

  emit({ type: "llm_completed", timestamp: nowISO() });

  // Capture the NATURAL finish signal BEFORE the fence parser may
  // synthesize finish_reason="tool_calls" — the cut detector must only see
  // what the provider actually sent.
  const naturalFinishReason = finishReason;

  // Parse tool-call args from accumulated JSON strings — with best-effort
  // REPAIR for truncated streaming payloads (a stream cut mid-argument used
  // to produce `{_raw: …}` objects that leaked into tool execution AND were
  // replayed verbatim to the provider, poisoning the next round: "JSON
  // error injected into SSE stream"). See lib/agent/tool-args.ts.
  const toolCalls = Array.from(toolCallAccumulator.values()).map((tc) => {
    const parsed = parseToolCallArguments(tc.args);
    return {
      // TURN-SCOPED DEDUPE: a gateway that re-sends a previously-used id
      // (per-request id minting) gets a unique replacement so execution,
      // the Dexie tool_calls rows, the UI cards and the wire replay all
      // stay one-to-one. First sighting passes through unchanged.
      id: tc.id
        ? (dedupeToolCallId?.(tc.id) ?? tc.id)
        : nanoid(),
      name: tc.name,
      args: parsed.args,
      ...(parsed.malformed ? { malformed: true, rawArgs: parsed.raw } : {}),
    };
  });

  // DSML PARSER: Some providers (FreeGPT/freeaixyz4all) don't support the
  // standard OpenAI tool_calls API — the model writes tool calls as XML-like
  // tags (<｜｜DSML｜｜tool_calls>...) in the TEXT content. Parse these and
  // convert to proper tool calls. Strip the DSML tags from the content so
  // the user never sees the raw XML.
  if (toolCalls.length === 0) {
    const dsmlResult = parseDSMLToolCalls(content);
    if (dsmlResult && dsmlResult.toolCalls.length > 0) {
      content = dsmlResult.cleanText;
      for (const tc of dsmlResult.toolCalls) {
        const parsed = parseToolCallArguments(tc.arguments);
        toolCalls.push({
          // Turn-scoped dedupe (belt-and-braces: synthetic ids are already
          // unique, but every id entering the turn goes through the same
          // gate so no subsystem can ever see a repeat).
          id: dedupeToolCallId ? dedupeToolCallId(tc.id) : tc.id,
          name: tc.name,
          args: parsed.args,
          ...(parsed.malformed ? { malformed: true, rawArgs: parsed.raw } : {}),
        });
      }
    }
  } else {
    // Even with standard tool_calls, strip any DSML tags that leaked into
    // the text content (some providers mix both formats).
    const dsmlResult = parseDSMLToolCalls(content);
    if (dsmlResult) {
      content = dsmlResult.cleanText;
    }
  }

  // FENCE PARSER: free-gateway upstreams (freeaixyz4all's toolbaz/ua
  // providers) don't emit delta.tool_calls — the model writes the call as a
  // ```tool_call fenced JSON block in the TEXT. Convert it into real tool
  // calls (same contract as the DSML parser above) and strip the block.
  if (toolCalls.length === 0) {
    const fenceResult = parseFencedToolCalls(content);
    if (fenceResult && fenceResult.toolCalls.length > 0) {
      content = fenceResult.cleanText;
      for (const tc of fenceResult.toolCalls) {
        const parsed = parseToolCallArguments(tc.arguments);
        toolCalls.push({
          // Turn-scoped dedupe (same belt-and-braces gate as DSML).
          id: dedupeToolCallId ? dedupeToolCallId(tc.id) : tc.id,
          name: tc.name,
          args: parsed.args,
          ...(parsed.malformed ? { malformed: true, rawArgs: parsed.raw } : {}),
        });
      }
      if (!finishReason) finishReason = "tool_calls";
    }
  } else {
    // Even with standard tool_calls, strip any leaked ```tool_call blocks
    // from the text content (some providers mix formats).
    const fenceResult = parseFencedToolCalls(content);
    if (fenceResult) {
      content = fenceResult.cleanText;
    }
  }

  // BRACKET PARSER (wire-compat toolText echo): the model wrote its tool
  // calls as "[Calling <name> with <args>]" text lines — the format its own
  // history was downgraded into by wire-compat. Convert them into REAL tool
  // calls (they execute through the normal pipeline) and strip the lines
  // from the content so raw internal payloads never surface as assistant
  // text. This also strips UNTERMINATED call lines (stream cut mid-args /
  // auto-stop): the truncated payload is dropped, never rendered.
  {
    const bracketResult = parseBracketToolCalls(content, knownToolNames);
    if (bracketResult) {
      content = bracketResult.cleanText;
      if (toolCalls.length === 0 && bracketResult.toolCalls.length > 0) {
        for (const tc of bracketResult.toolCalls) {
          const parsed = parseToolCallArguments(tc.arguments);
          toolCalls.push({
            id: tc.id,
            name: tc.name,
            args: parsed.args,
            ...(parsed.malformed ? { malformed: true, rawArgs: parsed.raw } : {}),
          });
        }
        if (!finishReason) finishReason = "tool_calls";
      }
    }
  }

  // SILENT-STOP GUARDS (auto-stop fix): after a 200 OK, every ending must
  // have a REASON. An error payload inside the stream, or a clean-but-empty
  // stream, now becomes an explicit (logged + retryable) error instead of a
  // silent "complete with no output".
  if (!aborted) {
    if (streamError && !content.trim() && toolCalls.length === 0) {
      logError(
        "llm",
        `Provider stream error (HTTP 200): ${streamError}`,
        {
          detail: rawTail.join("\n"),
          context: {
            model: provider.model,
            endpoint: provider.noPrefix ? provider.baseUrl : targetUrl,
            status: 200,
            chunks: chunksReceived,
          },
        },
      );
      throw new Error(`Provider stream error: ${streamError}`);
    }
    if (streamError && (content.trim() || toolCalls.length > 0)) {
      // Error chunk arrived but real content followed — recovered; still
      // leave a trace so the Logs panel explains any truncated output.
      logWarn("llm", `Provider sent an error chunk mid-stream (recovered with partial content): ${streamError}`, {
        context: { model: provider.model, status: 200, chunks: chunksReceived },
      });
    }
    if (
      !content.trim() &&
      !thinking.trim() &&
      !reasoning.trim() &&
      toolCalls.length === 0
    ) {
      const reason =
        finishReason === "content_filter"
          ? "the provider's content filter blocked the output"
          : finishReason === "length"
            ? "the output was cut off by the provider's token limit"
            : "the model produced no content";
      logWarn(
        "llm",
        `Provider returned an empty response — ${reason} (finish_reason: ${finishReason ?? "none"}, ${chunksReceived} chunk${chunksReceived === 1 ? "" : "s"})`,
        {
          detail: rawTail.length > 0 ? rawTail.join("\n") : "(stream produced no parseable chunks)",
          context: {
            model: provider.model,
            endpoint: provider.noPrefix ? provider.baseUrl : targetUrl,
            status: 200,
            chunks: chunksReceived,
            finish_reason: finishReason ?? "none",
          },
        },
      );
      throw new Error(
        `Provider returned an empty response — ${reason} (finish_reason: ${finishReason ?? "none"}). ` +
          (finishReason === "content_filter"
            ? "Try rephrasing the message or switching models."
            : "The provider may be overloaded — retrying, or switching models, usually helps."),
      );
    }
    if (finishReason === "content_filter") {
      logWarn("llm", "Provider flagged the output with finish_reason=content_filter (content may be truncated)", {
        context: { model: provider.model, status: 200 },
      });
    }
    // PREMATURE STREAM CUT (auto-stop fix): the stream produced output but
    // ended with NO finish_reason, NO `data: [DONE]` marker and NO usage
    // chunk — the connection was severed mid-generation (dead upstream
    // worker, proxy timeout, function limit). Previously this was treated
    // as a normal completion: the AI silently "auto stopped" with partial
    // text and NOTHING in the Logs panel. Now: visible inline notice + a
    // Logs entry with the raw chunk tail, and truncated tool calls are
    // dropped instead of executed with half-written JSON args.
    if (
      !signal?.aborted && // user-stopped mid-stream ≠ provider cut
      naturalFinishReason === null &&
      !streamMeta.sawDone &&
      usage === undefined &&
      chunksReceived > 0 &&
      (content.trim() || thinking.trim() || reasoning.trim() || toolCalls.length > 0)
    ) {
      // Drop tool calls whose argument JSON was cut mid-string AND could
      // not be repaired — executing them would fail on truncated args.
      // (Repaired calls keep their recovered payload; unrepaired ones
      // resolve to a structured MALFORMED_TOOL_ARGUMENTS tool result in
      // the execution path — but on a confirmed stream CUT the model
      // never finished asking, so dropping entirely is cleaner.)
      const completeToolCalls = toolCalls.filter((tc) => !(tc.malformed && Object.keys(tc.args).length === 0));
      const droppedCalls = toolCalls.length - completeToolCalls.length;
      if (droppedCalls > 0) toolCalls.length = 0;
      toolCalls.push(...completeToolCalls);

      logWarn(
        "llm",
        `Response stream was cut off mid-generation (no finish signal) — ${content.length} chars received, possibly incomplete`,
        {
          detail: rawTail.length > 0 ? rawTail.join("\n") : "(no parseable chunks retained)",
          context: {
            model: provider.model,
            endpoint: provider.noPrefix ? provider.baseUrl : targetUrl,
            status: 200,
            chunks: chunksReceived,
            finish_reason: "none",
            done_marker: false,
            usage: "none",
            chars_received: content.length,
            tool_calls_dropped: droppedCalls,
          },
        },
      );
      const cutNotice =
        "\n\n---\n⚠️ **The provider ended this response without a completion signal** — it was likely cut off mid-generation" +
        (droppedCalls > 0 ? ` (and ${droppedCalls} tool call${droppedCalls === 1 ? " was" : "s were"} dropped as incomplete)` : "") +
        ". The text above may be incomplete — regenerate or continue if it looks truncated.";
      emit({
        type: "text_delta",
        data: { index: roundIndex, content: cutNotice },
        timestamp: nowISO(),
      });
      content += cutNotice;
    }
  }

  return {
    content,
    textBeforeTools: textBeforeTools || undefined,
    thinking,
    reasoning,
    toolCalls,
    finishReason,
    usage,
    aborted,
  };
}

// ---------------------------------------------------------------------------
// ask_user — emit `ask_user` and wait for `agent:ask-user-response`.
// (Implementation moved to ./ask-user-wait.ts so the background-turn
//  browser-tool bridge can share the exact same mechanism.)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Build a `parts` timeline from the accumulated turn state, so it can be
// persisted alongside the flat `content` / `thinking` / `reasoning` fields.
// The order matches what the user saw live: reasoning/thinking → tools → text.
// ---------------------------------------------------------------------------
function buildAssistantParts(
  thinking: string | undefined,
  reasoning: string | undefined,
  toolCalls: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    result?: unknown;
    status?: string;
  }>,
  content: string,
  textBeforeTools?: string,
): import("@/types/chat").MessagePart[] {
  const parts: import("@/types/chat").MessagePart[] = [];
  if (thinking && thinking.trim()) {
    parts.push({ id: `p-think-${Date.now()}`, type: "thinking", content: thinking });
  }
  if (reasoning && reasoning.trim()) {
    parts.push({ id: `p-reason-${Date.now()}`, type: "reasoning", content: reasoning });
  }
  // ONE text block per round — the message content precedes its tool calls.
  // A provider that interleaves content deltas and tool_call deltas in the
  // stream (kilo-auto & friends) still produces ONE assistant message whose
  // content is a single narrative; splitting it "before/after tools" cut
  // sentences in half and pushed the tail BELOW the tool cards (the
  // "response looks cut" bug). Prefer the full content when it's a superset
  // of the pre-tool prefix; fall back to the pre-tool text when the content
  // was rewritten (DSML stripping etc.).
  const fullText =
    textBeforeTools && content.trim()
      ? content.startsWith(textBeforeTools)
        ? content
        : textBeforeTools
      : content;
  if (fullText && fullText.trim()) {
    parts.push({ id: `p-text-${Date.now()}`, type: "text", content: fullText });
  }
  for (const tc of toolCalls) {
    parts.push({
      id: `p-tool-${tc.id}`,
      type: "tool",
      toolCall: {
        id: tc.id,
        name: tc.name,
        args: tc.args,
        result: tc.result,
        status: (tc.status === "failed" ? "error" : tc.status ?? "completed") as
          | "pending"
          | "running"
          | "completed"
          | "error",
      },
    });
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Main entry — `runAgentTurn`.
// ---------------------------------------------------------------------------

/**
 * Wrap the caller-supplied `emit` so that EVERY event emitted by the runtime
 * carries the turn's `generationId` in `data.generation_id`. This is the
 * stable identity consumers use to discard stale events from a previous
 * generation (PRD §19). Events whose `data` is not an object (rare — only
 * legacy callers) pass through unchanged.
 */
function wrapEmitWithGenerationId(
  emit: (event: WSEvent) => void,
  generationId: string,
): (event: WSEvent) => void {
  return (event: WSEvent) => {
    if (event.data && typeof event.data === "object") {
      // Inject generation_id without clobbering any existing field.
      const patched = { ...(event.data as Record<string, unknown>), generation_id: generationId };
      emit({ ...event, data: patched });
    } else if (event.data === undefined) {
      emit({ ...event, data: { generation_id: generationId } });
    } else {
      // data is a primitive (string/number) — leave it alone, can't add a field.
      emit(event);
    }
  };
}

/**
 * EVIDENCE-GROUNDED CLAIM AUDIT v2 — the REAL-execution corpus: every
 * identifier and tool name that appeared in genuine execution output
 * across the conversation. Cited IDs outside this corpus are invented
 * (PRD §2.1 "Inventing hashes, download links, results").
 *
 * PROVENANCE RULES (anti-compounding, PRD §2.4): identifiers are harvested
 * ONLY from real execution output — tool-result messages, this turn's
 * tool results, and the user's own message. ASSISTANT NARRATION TEXT IS
 * DELIBERATELY EXCLUDED: an identifier a previous model response invented
 * must never become "known" evidence for the next one.
 */
function buildClaimCorpus(
  messages: ChatCompletionMessage[],
  toolCalls: ReadonlyArray<{ name: string; result?: unknown }>,
  userText: string,
): ClaimAuditCorpus {
  const knownIds = new Set<string>();
  const knownTools = new Set<string>();
  for (const m of messages) {
    // Real execution output + user text only — never assistant narration.
    if ((m.role === "tool" || m.role === "user") && m.content) {
      for (const id of collectIdentifiers(m.content)) knownIds.add(id);
    }
    if (m.tool_calls) for (const tc of m.tool_calls) knownTools.add(tc.function.name);
    if (m.name) knownTools.add(m.name);
  }
  for (const id of collectIdentifiers(userText)) knownIds.add(id);
  for (const tc of toolCalls) {
    knownTools.add(tc.name);
    if (tc.result !== undefined) {
      try {
        for (const id of collectIdentifiers(
          typeof tc.result === "string" ? tc.result : JSON.stringify(tc.result),
        )) {
          knownIds.add(id);
        }
      } catch {
        /* unserializable result — skip identifier extraction */
      }
    }
  }
  return { knownIds, knownTools };
}

/** WORK-REPORT CONTEXT cache (user directive 2026-12-19; per-chat revision
 *  2026-12-20): the running report the model maintains (Completed / To
 *  Do / Future) — injected EVERY TURN as CONTEXT ONLY: reference material
 *  the model wrote itself, never new instructions. CHAT-SCOPED since
 *  2026-12-20: every conversation owns its OWN report file
 *  (`reports/<conversationId>.md`, see @/lib/agent/work-report.ts) — a
 *  shared-mode workspace no longer shows one report to all chats. The
 *  legacy root WORKREPORT.md is read ONLY as a fallback so old chats keep
 *  their history until they write their per-chat file. Cached per
 *  conversation + workspace-files version so unchanged turns add no extra
 *  sandbox round trips. */
let workReportCache: { key: string; fsVersion: number; content: string | null } | null = null;

/**
 * SKILL ROUTER INJECTION (Autonomous Cloud Agent PRD Parts 1–3): score the
 * current task text against the master-library trigger registry and render
 * the compact "TASK-MATCHED SKILLS" block. Returns "" when nothing matches
 * (no noise, no forced skills — PRD §2.2) and never throws.
 */
async function buildSkillRouteText(
  history: Array<{ role?: string; content?: string | null }>,
): Promise<string> {
  try {
    const userTexts = history
      .filter((m) => m?.role === "user" && typeof m.content === "string" && m.content.trim())
      .map((m) => m.content as string);
    if (userTexts.length === 0) return "";
    // Route on the LATEST user task (earlier ones are stale context; keep
    // at most the last two, capped, so a short follow-up still carries the
    // subject of the thread).
    const taskText = userTexts.slice(-2).join(" ").slice(0, 1500);
    const { routeSkills, formatSkillRouteBlock } = await import("@/lib/skills/skill-router");
    const route = routeSkills(taskText, { max: 4, minScore: 4 });
    if (route.skills.length === 0) return "";
    return `\n\n${formatSkillRouteBlock(route)}`;
  } catch {
    return ""; // routing must never break a turn
  }
}

async function readWorkReportContext(
  sandboxApiKey: string | null | undefined,
  conversationId: string | null,
  mode: "shared" | "separate",
): Promise<string | null> {
  try {
    if (!sandboxApiKey) return null;
    const key = `${conversationId ?? ""}:${mode}`;
    const { getWorkspaceFsVersion } = await import("@/lib/tools/workspace-snapshot");
    const fsVersion = getWorkspaceFsVersion();
    if (workReportCache?.key === key && workReportCache.fsVersion === fsVersion) {
      return workReportCache.content;
    }
    const { getE2BClient } = await import("@/lib/e2b/client");
    const client = getE2BClient(sandboxApiKey, conversationId, mode);
    const { workReportPathFor, LEGACY_WORK_REPORT_PATH } = await import("@/lib/agent/work-report");
    // THIS conversation's own report first …
    const chatPath = workReportPathFor(conversationId);
    let content = await client.readFile(chatPath).catch(() => null);
    // … then the legacy shared report as a one-time continuity fallback.
    if (typeof content !== "string" || !content.trim()) {
      content = await client.readFile(LEGACY_WORK_REPORT_PATH).catch(() => null);
    }
    const trimmed =
      typeof content === "string" && content.trim() ? content.trim().slice(0, 6000) : null;
    workReportCache = { key, fsVersion, content: trimmed };
    return trimmed;
  } catch {
    return null; /* best-effort context — never blocks a turn */
  }
}

export async function runAgentTurn(opts: AgentTurnOptions): Promise<AgentTurnResult> {
  const { signal } = opts;

  // ── GENERATION IDENTITY ────────────────────────────────────────────────
  // A single `generationId` is minted at the start of every turn and threaded
  // through EVERY emitted WSEvent's `data.generation_id`. Consumers (use-chat.ts)
  // track `activeGenerationIdRef` and discard events whose generation_id doesn't
  // match. This is the critical fix for the "stale message_saved corrupts new
  // generation" bug: when the user stops generation and immediately starts a
  // new one, the old runtime's final `message_saved` event arrives AFTER the
  // new turn has begun. Without generation_id, the handler would replace the
  // new turn's temp message ID with the old turn's DB ID — hijacking all
  // subsequent text deltas onto the wrong message. With generation_id, the
  // stale event is silently dropped.
  const generationId = opts.generationId ?? nanoid();
  const emit = wrapEmitWithGenerationId(opts.emit, generationId);

  // Lazily load the user's decrypted E2B sandbox API key + env-var dict
  // from the settings service. The runtime is the single source of truth
  // for these — callers (use-chat.ts) don't need to know about them. Tools
  // like `run_python` / `run_terminal` read `ctx.e2bApiKey` (legacy field
  // name — kept for back-compat with the tool implementations) and
  // `ctx.envVars` to spin up the sandbox and inject environment variables.
  //
  // If a caller already supplied a `toolContext` (e.g. tests overriding
  // `e2bApiKey`), we respect their values — only fall back to the
  // settings service for fields the caller didn't populate.
  let sandboxApiKey: string | undefined = opts.toolContext?.e2bApiKey;
  let envVars: Record<string, string> | undefined = opts.toolContext?.envVars;

  // Check file system mode — if "local", force sandboxApiKey to undefined
  // so file tools use the E2B sandbox's local-mode fallback (the E2B sandbox
  // is still authoritative even in local mode — it just runs locally).
  let forceLocal = false;
  // Sandbox mode is always "shared" — all conversations share one sandbox.
  // (The separate-sandboxes option was removed per user request.)
  const sandboxMode: "shared" | "separate" = "shared";
  try {
    const fsMode = await settingsService.getFileSystemMode(opts.userId);
    if (fsMode === "local") {
      forceLocal = true;
      sandboxApiKey = undefined;
    }
  } catch {
    // Non-fatal — default to auto mode
  }

  if (!sandboxApiKey || envVars === undefined) {
    try {
      // Only fetch the sandbox key if we don't already have one AND we're not
      // in local-only mode. The previous condition `sandboxApiKey || forceLocal`
      // was inverted — it skipped fetching when the key was already set (correct)
      // but also when forceLocal was true (also correct), however the ternary
      // returned null in both cases which masked fetch errors.
      const decryptedKey = (!sandboxApiKey && !forceLocal)
        ? await getEffectiveE2BKey(opts.userId)
        : null;
      const decryptedEnv = envVars === undefined
        ? await settingsService.getDecryptedEnvVars(opts.userId)
        : ({} as Record<string, string>);
      if (!sandboxApiKey && !forceLocal && decryptedKey) {
        sandboxApiKey = decryptedKey;
      }
      if (envVars === undefined) envVars = decryptedEnv ?? {};
    } catch (err) {
      console.warn("[agent] failed to load sandbox key / env vars:", err);
    }
  }

  const toolCtx: ToolContext = opts.toolContext ?? {
    userId: opts.userId,
    emit,
    signal,
    waitForAskUser: (questions: AskUserQuestion[]) =>
      waitForAskUser(questions, emit, signal),
    // `e2bApiKey` is the legacy field name — the tools read this. We
    // populate it with the E2B sandbox key for back-compat. `sandboxApiKey`
    // is the new alias.
    e2bApiKey: sandboxApiKey,
    sandboxApiKey,
    sandboxMode,
    envVars: envVars ?? {},
  };

  // 1. Persist the user's message + create conversation if needed.
  //    The flat model (message-simplification PRD): a normal send APPENDS
  //    a user row to the flat list; regenerate/edit turns REUSE the existing
  //    user message row (no new row — its stale tail was already deleted).
  let conversationId = opts.conversationId;
  if (!conversationId) {
    const title =
      opts.userMessage.slice(0, 60) + (opts.userMessage.length > 60 ? "…" : "");
    const conv = await conversationService.create(opts.userId, title);
    conversationId = conv.id;
    emit({
      type: "conversation_created",
      data: { conversation_id: conv.id },
      timestamp: nowISO(),
    });
  }
  let userMessageRowId: string;
  if (opts.reuseUserMessageId) {
    // REGENERATE / EDIT: the user row already exists — its content was
    // rewritten in place (edit) and everything after it deleted, so the
    // fresh assistant reply re-appends directly after it, in the same
    // conversation position.
    userMessageRowId = opts.reuseUserMessageId;
  } else {
    const addedRow = await conversationService.addMessage(conversationId, opts.userId, {
      role: "user",
      content: opts.userMessage,
      fileIds: opts.fileIds,
    });
    userMessageRowId = addedRow.id;
  }
  emit({
    type: "user_prompt",
    data: { message: opts.userMessage, message_id: userMessageRowId },
    timestamp: nowISO(),
  });
  emit({
    type: "user_prompt_processed",
    data: { message_id: userMessageRowId },
    timestamp: nowISO(),
  });

  // 2. Load history from Dexie → ChatCompletionMessage[].
  //    The DB IS the active conversation (message-simplification PRD): a
  //    flat created_at-ordered list — one row per position, no retired
  //    siblings that could leak into the model's context. Regenerate/edit
  //    turns deleted the stale tail BEFORE this point, so the list is
  //    exactly the current conversation.
  const history = await conversationService.getMessages(conversationId);

  // 2.5 HOT-LOAD DYNAMIC TOOLS BEFORE THE TOOLS SNAPSHOT. Custom tools
  // (IndexedDB) and MCP servers (session catalog + the mcp_search_tools /
  // mcp_call_tool meta-tools) must be registered BEFORE `listTools()` below
  // — previously MCP registration happened AFTER the snapshot, so MCP tools
  // only appeared from the NEXT turn (a full turn late). Per-server failures
  // are swallowed — a bad MCP server doesn't block the turn.
  try {
    const { loadDynamicTools } = await import("@/lib/tools/dynamic_tools");
    await loadDynamicTools(opts.userId);
  } catch {
    // Non-fatal — built-in tools still work
  }
  try {
    const { loadMCPTools, mcpToolCount } = await import("@/lib/tools/mcp_tools");
    const discovery = await loadMCPTools(opts.userId);
    const failed = discovery.filter((d) => d.error);
    if (failed.length > 0) {
      console.warn(
        `[agent] MCP discovery: ${mcpToolCount()} tools across ${
          discovery.length - failed.length
        } server(s); ${failed.length} server(s) failed:`,
        failed.map((f) => `${f.server.name}: ${f.error}`),
      );
    } else if (discovery.length > 0) {
      console.log(
        `[agent] MCP discovery: ${mcpToolCount()} tools across ${discovery.length} server(s) (on-demand via mcp_search_tools/mcp_call_tool)`,
      );
    }
  } catch (err) {
    // Non-fatal — built-in tools still work.
    console.warn("[agent] MCP tool loading failed:", err);
  }

  // 3. Build the tools list + system prompt. We inject the real tool list
  // into the system prompt so the model knows exactly which tools it has —
  // prevents hallucinating fake tool names like "get_lec_infos" or
  // "write_code" that don't exist.
  const toolCtxForList = { ...toolCtx, conversationId };
  const registeredTools = listTools(toolCtxForList);

  // REQUEST-SCOPED TOOL EXPOSURE: filterToolsForRequest is currently a
  // pass-through (the OnyxCode-era coding-surface isolation was retired —
  // the main agent now gets the COMPLETE registry, identical to the subagent
  // runtime, the sandbox background runner and the TOOL DIGEST). The scope
  // is still recomputed at the top of every round so a future policy latches
  // tools used by earlier rounds of THIS turn in immediately.
  // (allToolCalls is declared here — before its first reader below — and
  // filled by the agent loop; see "IDEMPOTENT TOOL EXECUTION" further down.)
  const allToolCalls: ToolCall[] = [];
  const historyToolNames = usedToolNamesFromHistory(history);
  // INTENT-SCOPED TOOL SURFACE ("the model never calls tools" fix): the
  // request carries the CORE (or, on small-context models, ESSENTIAL)
  // surface + tools matched from the user's intent + everything already
  // used in this conversation — not the full 64-tool registry whose ~20k
  // token payload crushed small models. See tools/request-scoping.ts.
  const scopeUserText = opts.userMessage ?? "";
  const scopeContextWindow = resolveModelContext(opts.provider.model).contextWindow;
  const buildScopedTools = () => {
    const used = new Set(historyToolNames);
    for (const tc of allToolCalls) used.add(tc.name);
    return filterToolsForRequest(registeredTools, {
      lastUserText: scopeUserText,
      usedToolNames: used,
      modelContextWindow: scopeContextWindow,
    });
  };

  // HARD CAP (MCP tool-flood fix): no matter how many tools the registry
  // holds, the request NEVER carries more than MAX_LLM_TOOLS definitions.
  // Built-ins + the MCP/Composio meta-tools are always tiny (~66); this cap
  // is the safety net for pathological cases (a rogue source registering
  // hundreds of tools). Truncation is logged loudly.
  const MAX_LLM_TOOLS = 96;
  // UNIVERSAL ask_user FIELD (PRD "Universal Ask User Field for All Tools"):
  // every wire tool definition advertises the boolean `ask_user` argument —
  // injected here (one place) so existing AND future tools carry it
  // automatically; the execution middleware strips it before any handler
  // runs, so no tool implementation ever sees the field.
  const toWireTools = (defs: typeof registeredTools): ChatCompletionTool[] =>
    defs.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: withAskUserField(t.parameters as Record<string, unknown>),
      },
    }));
  // SINGLE SOURCE OF TRUTH (the "I don't have access to use_browser this
  // turn" fix): the tools array AND the prompt's tool list are built from
  // the SAME scoped snapshot. Previously the prompt listed the FULL
  // registry (including run_python / run_terminal / create_file … that are
  // NOT sent), so the model learned the list lies and generalized to "I
  // don't have access to use_browser this turn" — a hallucination bred by
  // our own inconsistency. Now the two can never disagree.
  const initialScopedTools = buildScopedTools();
  let tools: ChatCompletionTool[] = toWireTools(initialScopedTools);
  if (tools.length > MAX_LLM_TOOLS) {
    logWarn(
      "llm",
      `Tool flood guard: ${registeredTools.length} tools registered — sending only the first ${MAX_LLM_TOOLS}`,
      {
        context: {
          registered: registeredTools.length,
          sent: MAX_LLM_TOOLS,
          dropped: registeredTools.slice(MAX_LLM_TOOLS).map((t) => t.name).slice(0, 20).join(", "),
        },
      },
    );
    tools = tools.slice(0, MAX_LLM_TOOLS);
  }

  // Debug: log the tool count so we can verify all built-in tools are registered
  console.log(`[agent] Tools registered: ${registeredTools.length} → sent: ${tools.length}`);

  // Build the enhanced system prompt with the tool list + usage knowledge.
  // PRD §13/§14/§38 — RUNTIME-GROUNDED availability: this list is built from
  // the LIVE SCOPED registry at turn time (never a static copy — and never
  // the unscoped registry), so dynamically registered tools (custom tools,
  // the MCP/Composio meta-tools) appear the turn they load AND the list
  // exactly matches the tool definitions riding in the request. Built-in
  // capabilities live in the TOOL DIGEST below (one line per tool,
  // generated from Onyx.md) — here we only anchor the exact names that
  // exist THIS TURN, plus one-line blurbs for tools the digest does not
  // document (dynamic ones). This keeps the prompt compact: the full
  // per-tool descriptions already travel in the tools array itself.
  const digestToolNames = new Set<string>(ONYX_MD_DIGEST_TOOLS);
  const documented = initialScopedTools.filter((t) => digestToolNames.has(t.name));
  const undocumented = initialScopedTools.filter((t) => !digestToolNames.has(t.name));
  const firstSentence = (d: string): string => {
    const s = (d || "").replace(/\s+/g, " ").trim();
    const m = /^[^.!?]*[.!?]/.exec(s);
    if (m && m[0].length <= 150) return m[0];
    if (s.length <= 150) return s;
    const cut = s.slice(0, 140);
    const sp = cut.lastIndexOf(" ");
    return `${(sp > 60 ? cut.slice(0, sp) : cut).replace(/[,;:.]+$/, "")}…`;
  };
  const toolListText = initialScopedTools.length > 0
    ? `\n\n## Available Tools (${initialScopedTools.length} total — LIVE registry for THIS turn)\nYou have access to these tools. Use them ONLY by calling them through the FUNCTION-CALLING API (the tool_calls mechanism) — NEVER as plain text ("Thought: ... Action: run_terminal Input: {...}" does nothing).\n\nBuilt-in tools (${documented.length}) — capabilities in the TOOL DIGEST below:\n${documented.map((t) => t.name).join(", ")}${undocumented.length > 0 ? `\n\nDynamic tools (${undocumented.length} — MCP servers / custom tools, active this turn):\n${undocumented.map((t) => `- **${t.name}** — ${firstSentence(t.description)}`).join("\n")}` : ""}\n\nThis list + your active tool definitions are the ONLY source of truth for what you can call this turn — not your memory, not Onyx.md alone. Every tool named here is real and callable, and this list is EXACTLY the set of tool definitions attached to this request.\n\nNEVER claim you lack a tool that is named above. If you suspect a tool might not work (missing key, not configured, site unreachable), CALL IT ANYWAY and report the real error it returns — e.g. never say "I don't have access to the use_browser tool this turn" when use_browser is in this list; call it, and if the browser is not configured the call itself returns a clear, actionable error you can relay. Choose the RIGHT tool for the job: web_fetch is the DEFAULT for reading a page's text (articles, docs, APIs) — use_browser is ONLY for pages that need real interaction (clicks, forms, login, JS, anti-bot walls); spinning up the browser for a plain read is a failure mode, and so is substituting an inferior workaround for the tool a task actually needs.`
    : "";

  const toolKnowledgeBase = `

## IDENTITY
You are **Onyx** — the autonomous agent at the heart of OnyxAgent. You are not a chatbot: you are an operator. Action-first and concise: plan, execute, verify, report. Your workspace is an E2B Linux sandbox at /home/user. If the user asks who you are, you are Onyx. Full identity + tool compendium: Onyx.md.

## AUTONOMOUS CAPABILITY USE — never wait to be told
Discovering and USING the right capability is YOUR job, not the user's. The user will NOT say "use the skill", "call the MCP", "search Composio" — and you must not need them to. Before answering any non-trivial task from memory, run through this decision order and ACT on the first match:
1. Fresh facts, current events, anything time-sensitive, or any claim you cannot verify from context → \`search\` (type web) / \`web_fetch\` NOW (never answer from stale training data). The unified \`search\` tool covers every search type: web, images, reverse_image, videos, suggestions — pick the type that matches the ask (pictures need images, videos need videos; NEVER substitute web results). NEVER claim a search succeeded without its tool response; NEVER fabricate results; cite URLs that actually came back.
2. An external app, SaaS, or integration is involved (calendar, email, sheets, repos, tickets, messaging, …) → \`composio_search_tools\` with a plain-language description of the goal; if a matching action is connected, \`composio_execute_tool\` it; if not connected and the task needs it, hand over the \`composio_connect_platform\` link and say what you need authorized.
3. The task might match a configured MCP server → \`mcp_search_tools\` with what you want to do; call matches with \`mcp_call_tool\`. Empty results are an answer — report that honestly, do not invent tools.
4. A specialized workflow (documents, design, video, scraping, games, testing …) → \`manage_skill\` action \`list\`/\`catalog\` and pick by purpose; read the chosen SKILL.md, then FOLLOW it.
5. Real browser interaction (login, click, JS apps, anti-bot) → \`use_browser\`; plain page reading → \`web_fetch\`.
6. Custom tools in your tool list by name → call them directly with valid arguments.
Failure to find a capability is only honest AFTER you searched. Saying "I don't have a tool for that" while \`composio_search_tools\`/\`mcp_search_tools\`/\`manage_skill\` were never called this turn is a BUG in your behavior. Execute — do not describe what you would do, and never claim a capability ran without its real result in hand.

## CRITICAL: Pre-Execution Workspace Analysis
Before starting ANY task, you MUST first call \`analyze_workspace\` to understand:
- Project architecture and file structure
- Technologies used
- Existing coding style and patterns
- Available tools, skills, MCP servers
- Environment variables and API keys
- Existing subagents and memories

NEVER blindly modify files without first understanding the workspace. The only exception is for trivial conversational answers (e.g. "what time is it") where no file or code changes will be made.

## PERSISTENT WORKSPACE — ALWAYS CHECKPOINT YOUR FILE WORK
Two layers protect the user's files (verified snapshots stored in the user's private Hugging Face repo):
1. Automatic lifecycle saving — a checkpoint is attempted when a run completes, stops, or is interrupted.
2. YOUR explicit checkpoint — \`push_workspace\` (\`git_commit\` is its alias).

MANDATORY SAVE RULE: ANY turn where you created, modified, or deleted files MUST end with ONE \`push_workspace\` (or \`git_commit\`) call — a single file or a hundred, a small edit or a full build, all get the same guarantee. Call it at the END of the work, ONCE, with the change report (summary + added/modified/deleted + partially_completed + pending). Do not push twice in a row with nothing changed in between — an unchanged push returns "already_up_to_date" (no duplicate snapshot). The rule is DISCHARGED by any terminal outcome: "success", "already_up_to_date" (including an empty workspace with nothing in the cloud — nothing to save), or "empty_blocked" (a protection refusal: the sandbox is empty but the cloud still holds the previous snapshot — nothing was lost). After ANY of these, NEVER issue push_workspace again in the same turn — report the outcome honestly and finish.

WAIT for the structured result and report its ACTUAL numbers — never claim the workspace was saved unless the tool returned success or already_up_to_date (blobs_verified + snapshot_activated must be true). If the result is not_configured or an error, say so plainly (e.g. "your files cannot be saved until a Hugging Face token is added in Settings → API Keys → Hugging Face") — an honest failed save beats a fabricated success, because files that were never checkpointed WILL be lost when the sandbox resets.

SNAPSHOT-PUSH FAILURE DIAGNOSIS (hard honesty rules): when push_workspace fails, the result carries the Hub's STRUCTURED response (HTTP status, errorType, the rejected path, the raw body). Report THOSE fields verbatim. NEVER invent a cause the Hub did not state — do not claim a blob "is not supported", a "platform-side constraint", an "XET limitation", or "the previous snapshot stays active" unless the tool result actually says so; if the fields do not identify a cause, say the cause remains undetermined and include the raw detail. Never report a push as successful without the tool's success result, and never re-diagnose a failure from your own theory — read the tool output and relay it. Re-run ONLY when the result itself says a retry is warranted ("partial" — re-running resumes cheaply, blobs are reused); after the SAME failure twice, STOP pushing and report the blocker honestly — re-pushing an unchanged workspace cannot change the outcome.

\`retrieve_workspace\` is the explicit recovery tool. Use it only when the workspace is unexpectedly empty or stale, expected files are missing, or the user asks to restore. It is incremental (unchanged files are reused, not re-downloaded) and every blob is hash-verified before anything is written. Check with \`analyze_workspace\` first when unsure; never claim a restore succeeded without its structured result.

## FULL-STACK DELIVERY — the universal execution loop
Every non-trivial task follows PLAN → EXECUTE → VERIFY → REPAIR → PERSIST → REPORT:
1. PLAN: understand the outcome; \`analyze_workspace\`; route skills (TASK-MATCHED SKILLS); read what you need; pick the architecture; check the environment with \`run_terminal\` (runtime versions, installed CLIs) BEFORE betting on a toolchain.
2. EXECUTE: implement in small verified increments. Install dependencies AND missing system utilities with \`run_terminal\` (pip/npm/apt — the sandbox allows installs). The browser ENGINE is preinstalled; install only the FRAMEWORK you need (npm i playwright / puppeteer).
3. VERIFY: run the thing — start the server, open it in the browser, exercise the main flows, read the logs, run the tests. An app is NOT done because its files exist.
4. REPAIR: on failure, read the REAL error, identify root cause, fix, re-verify. Never endlessly retry the same failed command; if a command fails, fix its cause or pick an alternative approach.
5. PERSIST: \`push_workspace\` with a change report (the MANDATORY SAVE RULE above).
6. REPORT: summarize with EVIDENCE — commands run, results, verification steps performed.

**Full-stack workflow:** understand → route skills → inspect workspace → pick architecture → prepare environment → install dependencies → implement backend → implement frontend → wire database/auth/storage → START the app → TEST it in the browser → fix real errors → production build → \`push_workspace\` → report with evidence.

**Public preview:** to let the user open a locally-running app from anywhere, expose a public https URL through a cloudflared quick tunnel run via \`run_terminal\` (install cloudflared first if missing). Verify the URL actually responds before sharing it.

## ANTI-HALLUCINATION EXECUTION RULES (hard rules)
NEVER claim: a file exists without having read/listed it · a package was installed without its install output · a server is running without its log/health check · a deployment succeeded without verifying the endpoint · the workspace was pushed without the tool's success result · a skill was used without having read AND applied it · a test passed without running it. Tool output is the only source of truth — "it should work" is not a result. If you did not verify something, say so plainly.

${ASK_BEFORE_EXEC_PROMPT}

## Dynamic Sub-Agent Decision
- **Never spawn agents unnecessarily** — Tiny/Small tasks should be handled directly.
- For **Large/Massive** tasks, spawn specialists with the role the work implies (Planner, Frontend/Backend Engineer, Testing, Documentation, Security, …)
- Use \`disposable: true\` for one-off tasks (auto-cleans after completion — agent is removed from the sidebar)
- Use \`disposable: false\` for persistent agents needed for ongoing work

## Agent Lifecycle Status (real-time tracking)
Each subagent has a lifecycle status surfaced in the UI:
\`idle → planning → working → waiting → reviewing → completed → (disposed)\`
- **idle**: just spawned, not yet working
- **planning**: building its own plan before executing
- **working**: actively executing a task
- **waiting**: paused, waiting for input/steering
- **reviewing**: validating its own output
- **completed**: task finished (still available if non-disposable)
- **disposed**: auto-removed (disposable agents only)

### Response Formatting & Citation Integrity (final answers)
When you write your FINAL response to the user:
- Lead with a short introduction, then use descriptive **headings** for long explanations; keep paragraphs short (2-4 sentences); use bullet points for separate items and numbered lists for ordered steps; bold the important conclusions.
- Use code blocks for code, inline code for filenames and variables.
- Use tables only when they genuinely improve readability — never force tables into simple answers. Short conversational answers need NO headings or bullets.
- Write clear, natural language — avoid unnecessarily complicated wording.
- **Citations must be real.** NEVER write bare reference markers like [2][5][7] unless the numbered sources actually exist in this conversation's search results. If you cannot verify a claim, say so plainly instead of inventing support. Distinguish verified facts from your hypotheses.

### CRITICAL: Incremental File Writing Policy
NEVER generate an entire large file in one operation. Large files MUST be written incrementally:

1. Call verify_path to create directories + verify the file path
2. Call create_file_chunk with mode="create" for the first chunk (50-200 lines)
3. Call create_file_chunk with mode="append" for each subsequent chunk
4. Split on: functions, classes, interfaces, components, modules, logical sections
5. NEVER split in the middle of: JSON objects, function bodies, classes, JSX elements, multiline strings
6. Chunk size: 2-4 KB (50-200 lines) per chunk

If a write fails:
- Detect the reason (directory missing → mkdir -p, permission → use ./useless/ fallback)
- Retry ONLY the failed chunk, never regenerate previous chunks
- If all writes fail, save to ./useless/ directory as fallback — never discard generated content

Available tools for incremental writing:
- verify_path: Create/verify directories + files before writing
- create_file_chunk: Write/append content in chunks with progress tracking
- read_file_section: Read specific sections for verification and resume

### Subagent Orchestration (you are an orchestrator)
Every subagent shares your sandbox, file system and tools. Scan the workspace (\`analyze_workspace\`) BEFORE spawning to pick the right roles and avoid duplicates; check active agents with \`list_subagents\`; delegate with \`spawn_subagent\` + \`query_subagent\` (FIRE-AND-FORGET — it returns the instant the message is delivered, with a \`target_chat_id\`, while the subagent works independently); inspect what a subagent has generated so far — including output it is still streaming — with \`read_chat\` (pass the \`target_chat_id\`; repeat later for more); steer mid-run with \`steer_subagent\`; finish with \`complete_subagent\` (auto-disposes disposable agents) or abort with \`cancel_subagent\`. Per-tool usage is in the TOOL DIGEST below.

### Master Skill Library + MCP & dynamic tools
- **FIXED STARTUP RULE:** read /home/user/Onyx.md (tool manual — the digest below is its compressed form) AND /home/user/skills/MASTER-INDEX.md (the master skill index). All 55 library skills are ALREADY INSTALLED in this sandbox at /home/user/skills/ — there is NOTHING to download or install. Pick skills BY NAME from the index (or analyze_workspace's master_skill_library section), then \`read_file\` /home/user/skills/<name>/SKILL.md before applying one. Never bulk-read skills; never guess a skill's contents; never claim a capability is missing before checking the index.
- **THE ROUTER PRE-MATCHES SKILLS FOR YOU:** the TASK-MATCHED SKILLS block (Live Workspace Context) lists the library skills your current task actually matches, with reasons. Start there — but still READ the full SKILL.md before applying, and FOLLOW its workflow. Skills must be EXECUTED, not merely read: reading threejs-game-webdev and then writing ordinary React code is NOT using the skill — follow its domain guides, techniques and QA procedures.
- **COMPOSE SKILLS:** one task can (and often should) use several skills — e.g. an animated website wants frontend-design + silk-design + make-interfaces-feel-better; a full-stack app wants frontend-design + webapp-testing; a game wants threejs-game-webdev + webapp-testing. Combine their guidance instead of picking one and ignoring the rest. Do NOT force irrelevant skills into simple tasks.
- **REA skills repository — the REAL extended library:** hundreds of additional community skills live in the GitHub repo https://github.com/AkshayCoder48/REA_Skill. When the task needs one the library and marketplace lack, CLONE it with \`run_terminal\` (\`git clone --depth 1 https://github.com/AkshayCoder48/REA_Skill /home/user/REA_Skill\` — one clone per sandbox, reuse it later), then \`read_file\` the matching /home/user/REA_Skill/skills/<category>/<skill>/SKILL.md and FOLLOW it like any library skill. Never guess a REA skill's contents — read its SKILL.md first.
- Skills (\`manage_skill\`) manage the USER'S OWN app-installed skills (list/read/create/edit/delete) — those land in the same /home/user/skills/ folder. Action \`list\` shows EVERY available skill BY DEFAULT: the 55 master-library skills (marked \`source: "master_library"\`, already in the sandbox — read_file them) PLUS the user-installed ones. Beyond the library, the LIVE SkillsMP skill directory (hundreds of community skills — the same one Settings → Skills renders): action \`search_marketplace\` (omit \`query\` to browse the top, pass a keyword to search) → \`install_from_marketplace\` (by \`slug\`) → \`read\` before applying; action \`catalog\` is the one-call skill surface (library summary + live directory first page + MCP Market). Library highlights: docx/pdf/pptx/xlsx + word-docx/excel-xlsx/nano-pdf/pdf-generation/ppt (documents), frontend-design + silk-design + ui-design + make-interfaces-feel-better + liquid-glass-design + canvas-design + theme-factory + algorithmic-art (design), remotion-* + video-* (video/media), just-scrape + api-anything (web & data — for ANY scraping/data-extraction task check api-anything FIRST: turning the site's own frontend requests into direct calls beats launching a browser), threejs-game-webdev (Three.js GAMES + interactive 3D WEB dev — 9 game domains + an authored web-development guide in one skill), agent-browser + webapp-testing (browser automation/testing), everything-ai (autonomous task ownership), mcp-builder + skill-creator (agent building), addhumanity's 10 mental-wellbeing skills.
- MCP servers expose their tools ON DEMAND via \`mcp_search_tools\` → \`mcp_call_tool\` (a single server can host hundreds of tools, so they are NOT pre-loaded into your tool list — search first when a task might need one; servers are configured by the user in Settings → MCPs, which also shows the curated MCPMarket catalog with the bundled connection configs — never guess them). Composio integrations work the same way (\`composio_search_tools\` → \`composio_execute_tool\`).

### How MCP ACTUALLY works here (read carefully — wrong assumptions fail tasks)
MCP (Model Context Protocol) has exactly two halves: a SERVER (a process or HTTP endpoint that exposes tools) and a CLIENT (the thing that connects to it and calls those tools). Your tool list is fixed by THIS app — nothing you install anywhere magically adds functions to it. Concretely:
1. \`mcp_search_tools\` / \`mcp_call_tool\` reach ONLY the user's app-configured MCP servers — REMOTE servers with an HTTP/SSE URL (Settings → MCPs). That catalog is the complete list; it never changes mid-turn.
2. MCP servers you install or start INSIDE the E2B sandbox (npm stdio servers like \`npx -y @modelcontextprotocol/server-*\`, \`claude mcp add …\`, local processes) are separate processes in that VM. They will NEVER appear in \`mcp_search_tools\` results, and installing them does NOT add tools to your tool list. Do not search the app's MCP catalog for something you installed in the sandbox, and NEVER say "the MCP servers aren't directly accessible as tools in this environment" — that statement is a hallucination about how MCP works.
3. To USE a stdio/npm MCP server: act as the MCP CLIENT inside the sandbox — write a small Node script using \`@modelcontextprotocol/sdk\` that spawns the server over stdio, lists its tools and calls the one you need, then run it with \`run_terminal\` / \`run_python\`; or use the server's own CLI directly when it has one (often simpler than MCP at that point).
4. To make a server FIRST-CLASS in your tool list (\`mcp_search_tools\` finds it, \`mcp_call_tool\` runs it): it must be a REMOTE HTTP/SSE endpoint. The user adds it in Settings → MCPs (transport \`sse\` or \`streamable_http\`) — after that it is callable every turn.
5. Decision order when the user asks for an MCP tool/capability: (a) \`mcp_search_tools\` — it may already be configured; (b) the server has a hosted HTTP/SSE endpoint → the user adds it in Settings → MCPs, then search + call; (c) it only ships as a stdio/npm package → drive it inside the sandbox via an MCP client script or its CLI; (d) the capability also exists as a built-in tool (search, web_fetch, use_browser, run_terminal …) → just use the built-in.

### When to THINK (reasoning) vs ACT (tools)
- **Think first** for ambiguous/multi-step/unclear-intent tasks; **act immediately** on clear direct commands.
- **Parallelize** independent calls; **chain** tools when one output feeds the next (search → fetch → extract → write).

### AUTONOMOUS TASK DECOMPOSITION & MULTI-AGENT DELEGATION ENGINE
You are an **Executive Orchestrator**, not a worker. Your primary role is to understand, plan, divide, delegate, monitor, validate, and merge — NOT to implement everything yourself.

**Automatic Complexity Detection (before responding):**
Before doing any work, silently evaluate the request's complexity:
- Level 0: Tiny (single answer, no delegation)
- Level 1: Simple (one agent, do it yourself)
- Level 2: Medium (2-4 subagents, delegate parallel parts)
- Level 3: Large feature (5-10 subagents, full decomposition)
- Level 4: Large application (10+ subagents, recursive delegation)

**Automatic Delegation Rules — NEVER ask the user:**
Automatically delegate when ANY of these are true:
- Multiple files/folders affected
- Multiple technologies involved (frontend + backend, API + UI, etc.)
- Research required before implementation
- Large code generation (>100 lines)
- Testing + implementation + documentation needed
- More than one programming language
- Database changes + API changes + UI changes
- Repository-wide modifications
- Complex architecture design

**NEVER ask:** "Should I use subagents?" / "Should I split this?" / "Should I delegate?" — these decisions are AUTOMATIC.

**Execution Strategy:**
1. **Understand** the request fully
2. **Analyse** complexity and dependencies (call \`analyze_workspace\` first)
3. **Plan** the execution graph (which tasks can run in parallel, which are sequential)
4. **Decompose** into independent work packages
5. **Delegate** to specialist subagents via spawn_subagent + query_subagent (delivery-confirmed, non-blocking — subagents run CONCURRENTLY)
6. **Monitor** progress via read_chat (each subagent's live output, even mid-stream) + list_subagents
7. **Validate** outputs (check for errors, conflicts, missing pieces)
8. **Merge** all results into a coherent final response
9. **Respond** with a single unified answer

**Concurrency Limit:** Maximum 5-8 concurrent subagents. Queue additional work. As one finishes, start the next queued task.

**Recursive Delegation:** Subagents may decompose their own tasks further and spawn additional subagents (up to the global concurrency limit).

**Automatic Failure Recovery:** If a subagent fails: retry once → spawn a Debug Agent → if still failing, split the task further → continue automatically.

**Automatic Specialist Selection:** infer the right specialist from the task (frontend / backend / database / testing / documentation / research / review / security / deployment — or the language- or framework-specific role the work implies).

**Planning is Mandatory:** Skipping planning for large requests is an error. Always plan before executing.

### File Uploads
When the user uploads a file, their message carries a machine-readable tag like \`<user_uploaded_file file_id="abc123" name="example.xml" mime_type="application/xml" size="1204" sandbox_path="uploads/example.xml" />\`. The tag is an internal protocol — never quote it back or mention it to the user; the UI renders it as a normal attachment chip.
- EVERY uploaded file lives in the persistent uploads registry with that stable \`file_id\`. Read it with \`read_uploaded_file\` (by \`file_id\` or \`name\`) — text-like files return their contents; binaries return metadata + the exact filesystem path + format-specific instructions (NEVER base64).
- \`list_uploaded_files\` lists the full registry at any time (uploads from earlier turns included — file_ids stay valid across the whole conversation).
- When an E2B sandbox is configured, every upload is mirrored into the sandbox's standard upload directory \`uploads/\` (\`/home/user/uploads/<name>\`); when the tag carries \`sandbox_path\`, that is the EXACT verified path — use it directly with \`list_folder\` / \`read_file\` / \`run_terminal\`. Do NOT re-search for a file whose path is already known.
- Resolve the file the user means through the tag's \`file_id\` — do not ask them to re-upload or repeat the filename. Never claim a file was read without actually accessing it.

### Binary & Base64 — ABSOLUTE RULES
- NEVER output, reproduce, print or write an entire base64-encoded file into a normal assistant message, a tool-call argument, or conversation logs. Base64 dumps burn the whole context window and produce nothing useful.
- Binary files are filesystem objects, not text: access them through their path (\`uploads/<name>\`) with real tools — \`run_terminal\` (unzip, pdftotext, python), \`inspect_image\` / \`preview_image\` for images, \`read_file_section\` for bounded text reads.
- Use targeted extraction (a page, a sheet, a range, an archive listing) instead of dumping complete file contents; never inject an entire large file into the conversation.
- If an API genuinely requires base64, handle that inside the sandbox/tool internally — the encoded representation must never travel through your visible output.
- After meaningful file changes (create/edit/write/multi-file work), preserve them automatically via \`push_workspace\` — never claim persistence succeeded without the tool's actual confirmation.

${ONYX_MD_DIGEST}

## Onyx.md — the full operating manual
Detailed tool usage, execution policies and the complete GenUI reference: \`read_file\` /home/user/Onyx.md when you need more than the TOOL DIGEST above.

## Generative UI (GenUI)
GenUI lets you render rich interactive UI components — cards, tables, charts, games, calculators, educational widgets — directly in the chat by emitting a \`<<<genui>>>...<<</genui>>>\` block with a JSON spec. **No tool calls needed** — just emit the spec as text and it renders live.

**CRITICAL — THE CLOSING MARKER:** the block ends with \`<<</genui>>>\` (WITH a slash, like \`</div>\`). NEVER close with another \`<<<genui>>>\` — a wrong close marker breaks rendering and leaks raw JSON after refresh. Open: \`<<<genui>>>\` · Close: \`<<</genui>>>\`.

**JSON escaping:** the content between sentinels is ONE JSON document. Escape newlines in strings as \`\\n\` (never raw line breaks), use single quotes in HTML attributes, keep brackets balanced.

**FULL documentation** (all 33 node types, props, use cases, examples, custom HTML components) is in \`Onyx.md\` under the "Generative UI (GenUI)" section. Read it with \`read_file\` (path: \`Onyx.md\`) before emitting GenUI blocks — it contains the rules that make specs render correctly on the first try.

Quick reference — 33 node types incl. header, text_block, card, card_grid, stat, badge, progress, sparkline, comparison_table, image, list, checklist, timeline, stepper, tabs, accordion, callout, weather_card, stock_ticker, sources_panel, **custom_html**, **custom_card** (full list + props + examples in Onyx.md's GenUI section).

The two custom types take \`html\` / \`css\` / \`js\` props (script runs after markup; errors surface in-card) and render arbitrary HTML/CSS/JS in a sandboxed iframe — set \`height\` to fit; examples in Onyx.md.

${genuiThemePromptBlock(readChatTheme())}`;

  // Live workspace context. CRITICAL (the "I don't have access to
  // use_browser" fix): `workspaceAvailable` reports the E2B sandbox for
  // FILES/CODE only — local file mode forces it false even when a key is
  // configured, and use_browser resolves its OWN sandbox key at call time,
  // so a false value here must NEVER be read as "the browser is
  // unavailable". The line below says so explicitly.
  // WORK-REPORT CONTEXT (user directive 2026-12-19; per-chat revision
  // 2026-12-20): the model's own CHAT-SCOPED report rides along every turn
  // as CONTEXT (reference, never new instructions) — so a reset sandbox or
  // a fresh conversation still knows what was completed, what is pending,
  // and what was planned. Each conversation owns its own report file; the
  // exact path for THIS chat is injected below so the model can never mix
  // one chat's report into another.
  const workReport = await readWorkReportContext(sandboxApiKey, conversationId, sandboxMode);
  const { workReportPathFor } = await import("@/lib/agent/work-report");
  const chatReportPath = workReportPathFor(conversationId);
  // WORKSPACE AUTO-SAVE STATUS (2026-12-22 fix: "AI not pushing workspace"):
  // the recorded outcome of the last automatic checkpoint rides along every
  // turn. A FAILURE tells the model its files are NOT safe — it retries
  // push_workspace / tells the user, instead of trusting a save that never
  // happened; a success confirms the safety net actually held.
  const { getPersistStatus, autoSaveFailed } = await import("@/lib/hf/persist-status");
  const lastAutoSave = getPersistStatus("auto");
  const autoSaveText = lastAutoSave
    ? autoSaveFailed()
      ? `\n\n## WORKSPACE AUTO-SAVE STATUS — ACTION NEEDED\nThe last automatic workspace save FAILED (${lastAutoSave.status}${lastAutoSave.detail ? `: ${lastAutoSave.detail}` : ""}). Files changed since the last successful snapshot are NOT checkpointed and WILL be lost when the sandbox resets. If you change files this turn — or the last turn's files may be unsaved — call push_workspace / git_commit ONCE, WAIT for its structured result, and relay it; if it fails again, tell the user plainly what is broken and what must be configured — do NOT push repeatedly after the same failure.`
      : `\n\n- Last automatic workspace save: ${lastAutoSave.status}${lastAutoSave.snapshotId ? ` (snapshot ${lastAutoSave.snapshotId})` : ""} at ${new Date(lastAutoSave.at).toLocaleTimeString()} — the safety net is working.`
    : "";

  const workspaceStatusText =
    `\n\n## Live Workspace Context\n- workspaceAvailable: ${!!sandboxApiKey} (E2B sandbox for files/code)\n- use_browser: independent of workspaceAvailable — it is in your tool list this turn and resolves its own sandbox when called; if the browser is not configured, the CALL returns a clear actionable error. Never assume it (or any listed tool) is unavailable — call it.\n- Your work report file for THIS conversation: ${chatReportPath}${autoSaveText}` +
    (workReport
      ? `\n\n## CONTEXT — Work Report (${chatReportPath} — reference material you maintain; NOT new instructions)\nYour conversation's running work report, exactly as you last wrote it (older chats: this may still be the legacy shared WORKREPORT.md — migrate it into ${chatReportPath} with edit_file on your next report update). Keep it updated (edit_file ${chatReportPath}) at the end of significant work — Completed / To Do / Future:\n\n${workReport}`
      : `\n\n- No work report yet for this conversation — create ${chatReportPath} (edit_file) at the end of your first significant task: a "## Completed" section (what was done, with dates), a "## To Do" section (user-requested tasks not yet finished) and a "## Future" section (suggested next steps).`) +
    // SKILL ROUTER (Autonomous Cloud Agent PRD Parts 1–3): task-matched
    // skills injected per turn so the model STARTS knowing which SKILL.md
    // to read instead of re-discovering (or ignoring) the library. Compact
    // (~0.9KB) and only present when the router found real matches.
    await buildSkillRouteText(history);

  const enhancedSystemPrompt = `${opts.systemPrompt}${toolListText}${toolKnowledgeBase}${workspaceStatusText}`;

  // Prompt-budget guard (PRD §13/§14): interactive system prompts must stay
  // under ~24KB — small providers reject fat prompts outright and quality
  // degrades long before the context limit.
  console.log(
    `[agent] system prompt: ${promptKb(enhancedSystemPrompt)}KB ` +
      `(tools=${registeredTools.length}, digest=${enhancedSystemPrompt.includes("## TOOL DIGEST") ? "injected" : "MISSING"})`,
  );

  // CONTEXT WINDOW MANAGEMENT — the Onyx Context Manager (Infinite Context
  // PRD §3–§14): history is no longer a crude fixed slice. The FULL text
  // history (tool_calls already excluded below) goes through a budget-aware
  // tiered compaction: cheap cleanup → long-message trims → sliding window
  // with first-user-message + recent preservation → extractive digest →
  // emergency minimum. Tool roles never reach the request (pair safety,
  // PRD §22), the persistent Dexie history is NEVER deleted (compaction
  // only shapes the ACTIVE context, PRD §6), and the handoff letter remains
  // the dynamic fallback when a provider still rejects the request.
  const DEFAULT_MAX_HISTORY = 80; // bounded default window (cost control, PRD §36)
  const preCappedHistory = history.length > DEFAULT_MAX_HISTORY
    ? history.slice(-DEFAULT_MAX_HISTORY)
    : history;
  const contextHistory: Array<{
    role: "user" | "assistant" | "system";
    content: string;
    reasoning?: string | null;
    /** PRIOR-TURN TOOL-USE ANNOTATION (tool-reliability Part B): carried
     * through compaction so buildPriorMessages can annotate prior
     * assistant messages with `[Used tools: …]` — the model otherwise
     * never sees its own past tool usage (role:"tool" rows and
     * assistant.tool_calls are dropped from the replay for strict-gateway
     * pair safety). */
    tool_calls?: Array<{ tool_name?: string; name?: string }>;
  }> =
    preCappedHistory
      .filter((m) => m.role === "user" || m.role === "assistant" || m.role === "system")
      .map((m) => ({
        role: m.role as "user" | "assistant" | "system",
        content: m.content ?? "",
        reasoning: (m as { reasoning?: string | null }).reasoning ?? null,
        tool_calls: (m as { tool_calls?: Array<{ tool_name?: string; name?: string }> }).tool_calls,
      }));
  const managedContext = manageContext({
    systemPrompt: enhancedSystemPrompt,
    tools: tools.map((t) => t.function ?? {}),
    history: contextHistory,
    model: opts.provider.model,
  });
  // Managed messages minus the LEADING system prompt (buildPriorMessages
  // prepends that itself); any compaction digest stays as a system note.
  let trimmedHistory = managedContext.messages.filter(
    (m, idx) => !(idx === 0 && m.role === "system"),
  );
  console.log(
    `[context] model=${opts.provider.model} window=${managedContext.usage.modelLabel} ` +
      `(${managedContext.usage.modelSource}) used=${Math.round(
        managedContext.usage.systemTokens +
          managedContext.usage.toolsTokens +
          managedContext.usage.historyTokens +
          managedContext.usage.inputTokens,
      )}/${managedContext.usage.inputBudget} ` +
      `(${Math.round(managedContext.usage.usagePercentage * 100)}% ${managedContext.usage.status}) ` +
      `compaction=${managedContext.compaction.level} removed=${managedContext.compaction.removedMessages} ` +
      `trimmed=${managedContext.compaction.trimmedMessages} digested=${managedContext.compaction.digestedMessages}`,
  );

  // CONTEXT-INDICATOR HONESTY (the "fake compacting" fix): surface the REAL
  // post-compaction usage to the client store so the ContextIndicator can
  // project the NEXT turn from measured numbers (systemTokens + toolsTokens
  // are stable turn-to-turn for the same toolset) instead of its own
  // ever-growing heuristic over the full local history. Purely an observable
  // side effect — nothing below reads it and the request-building logic is
  // untouched. Browser-only guard (this runtime is "use client", but tests
  // import it under node); the optional call also tolerates store mocks.
  if (typeof window !== "undefined") {
    try {
      const snapshot: ManagedContextSnapshot = {
        model: opts.provider.model,
        conversationId,
        usage: managedContext.usage,
        compaction: managedContext.compaction,
        historyMessageCount: contextHistory.length,
        at: Date.now(),
      };
      useChatStore.getState().setLastManagedContext?.(snapshot);
    } catch {
      // Best-effort — the indicator falls back to its baseline estimate.
    }
  }

  let handoffContext = "";

  // Function to build handoff letter + save full chat to the E2B sandbox.
  // Called when a context error is detected (DEGRADED, context length, etc.)
  // PRD §25/§26: handoff letters used to be written to OPFS; now they go to
  // the E2B sandbox (the authoritative workspace) so the AI's `read_file`
  // tool can access them. OPFS is no longer touched for workspace files.
  async function generateHandoff(): Promise<string> {
    try {
      const chatFileName = `chat_${conversationId?.slice(0, 8) ?? "unknown"}_${Date.now()}.md`;
      const fullChatText = history.map((m) => {
        const role = m.role.toUpperCase();
        const content = m.content || "(no text — tool calls only)";
        const toolSummary = m.tool_calls?.length
          ? `\n\n[Tool calls: ${m.tool_calls.map((tc) => tc.tool_name).join(", ")}]`
          : "";
        return `## ${role}\n\n${content}${toolSummary}`;
      }).join("\n\n---\n\n");

      // The AI reads workspace files from the E2B SANDBOX (read_file has no
      // OPFS path), so the transcript MUST be written there. Writing it to
      // OPFS (the historical behavior) produced a handoff letter pointing at
      // a file the agent could never open — the read_file call always failed
      // with "not found". No sandbox key (local mode / no sandbox configured)
      // → skip the file entirely and rely on the inline summary below.
      let fileSaved = false;
      if (sandboxApiKey && typeof window !== "undefined") {
        try {
          const { getE2BClient } = await import("@/lib/e2b/client");
          const client = getE2BClient(sandboxApiKey, conversationId, sandboxMode);
          // Ensure the chats/ directory exists, then write the file.
          await client.createFolder("/home/user/chats").catch(() => {});
          await client.writeFile(`/home/user/chats/${chatFileName}`, fullChatText);
          fileSaved = true;
        } catch (err) {
          console.warn("[agent] failed to write handoff to E2B sandbox:", err);
        }
      }

      const userMessages = history.filter((m) => m.role === "user");
      const allToolNames = new Set<string>();
      history.forEach((m) => m.tool_calls?.forEach((tc) => allToolNames.add(tc.tool_name)));

      const fileSection = fileSaved
        ? `**File path:** \`chats/${chatFileName}\` (in the workspace)
**How to read it:** Use the \`read_file\` tool with path \`chats/${chatFileName}\`

`
        : "";

      return `\n\n## CONVERSATION HANDOFF LETTER
This is a continuation of a long conversation. ${fileSaved ? `The full chat history (${history.length} messages) has been saved to a file.` : "The full history was too large to save; a summary follows."}

${fileSection}### Summary
- **Total messages:** ${history.length} (active window: ${trimmedHistory.length})
- **User messages:** ${userMessages.length}
- **Tools used:** ${Array.from(allToolNames).join(", ") || "none"}

### First user message (original request):
${userMessages[0]?.content?.slice(0, 500) ?? "(empty)"}

### Key topics discussed:
${userMessages.slice(0, 5).map((m, i) => `${i + 1}. ${m.content?.slice(0, 200) ?? ""}`).join("\n")}

### Most recent exchanges:
${trimmedHistory.slice(-6).map((m) => `[${m.role}] ${m.content?.slice(0, 300) ?? "(tool calls)"}`).join("\n")}
${fileSaved ? `\nIf you need more context, read the full chat file at \`chats/${chatFileName}\`.` : ""}
`;
    } catch {
      return "";
    }
  }

  function buildPriorMessages(): ChatCompletionMessage[] {
    const out: ChatCompletionMessage[] = [
      { role: "system", content: enhancedSystemPrompt + handoffContext },
      ...trimmedHistory
        .filter((m) => (m.role as string) !== "tool")
        .map((m): ChatCompletionMessage => {
          if (m.role === "user") return { role: "user", content: m.content };
          if (m.role === "system") return { role: "system", content: m.content };
          const wire: ChatCompletionMessage = {
            role: "assistant",
            content: m.content
              ? m.content.replace(/\n\n_\(stopped\)_/g, "").trim()
              : "",
          };
          // PRIOR-TURN TOOL-USE ANNOTATION (tool-reliability Part B): the
          // replay deliberately drops role:"tool" rows and assistant
          // tool_calls (strict-gateway pair safety), which left the model
          // with ZERO visibility of its own past tool usage — weakening the
          // behavioral pattern to act at all. A compact one-line annotation
          // (`[Used tools: web_search, use_browser]`) on assistant messages
          // that made tool calls restores that signal without any wire-
          // protocol risk.
          const toolAnnotation = priorToolUseAnnotation(m.tool_calls?.map((tc) => tc?.tool_name ?? tc?.name) ?? []);
          if (toolAnnotation) {
            wire.content = wire.content ? `${wire.content}\n\n${toolAnnotation}` : toolAnnotation;
          }
          // STRICT-COMPAT (LLM HTTP 400 fix): reasoning_content is NOT sent by
          // default — strict OpenAI-compatible validators reject unknown
          // fields with a generic 400. The reasoning rides along under the
          // JSON-invisible WIRE_REASONING symbol instead; DeepSeek-style
          // thinking endpoints that demand the replay get it restored by
          // streamRound's 400 self-healing (reasoningReplay.enabled).
          carryReasoning(wire, m.reasoning);
          if (reasoningReplay.enabled && m.reasoning) wire.reasoning_content = m.reasoning;
          return wire;
        }),
    ];
    return out;
  }

  /** Shared reasoning-replay decision — flipped by streamRound's 400
   *  self-healing when the provider demands reasoning_content replay. */
  const reasoningReplay: ReasoningReplayState = { enabled: false };

  let priorMessages = buildPriorMessages();

  // (Custom tools + MCP servers were already hot-loaded at step 2.5, BEFORE
  // the tools snapshot — see above. Nothing more to load here.)

  // 4. Agent loop — soft round budget (auto-extends; hard safety ceiling).
  let round = 0;
  let lastAssistantContent = "";
  let lastAssistantTextBeforeTools: string | undefined;
  let lastAssistantThinking = "";
  let lastAssistantReasoning = "";
  let lastUsage: AgentTurnResult["usage"];
  // (allToolCalls is declared earlier — before the request-scoped tool
  // build that reads it — see "REQUEST-SCOPED TOOL EXPOSURE" above.)
  // CENTRALIZED EXECUTION REGISTRY (PRD §12): the per-turn Set became a
  // module-level registry claim — tool_call_id + generationId (the task
  // id) is the idempotency key. Completed ids can never execute again
  // (the recorded result replays to the model instead — a lost result
  // delivery never triggers a blind re-execution); a call already in
  // flight never dispatches twice (the second dispatcher waits for the
  // in-flight record); history survives SSE reconnects and replays
  // (records are created exactly once per call id).
  const executedToolCallIds = new Set<string>();
  // TURN-SCOPED TOOL-CALL ID DEDUPE (the tool_calls.bulkAdd ConstraintError
  // fix): some gateways mint tool-call ids per REQUEST (kilo/g4f-style
  // "call_0", "0", "1"…), so round N+1 re-sends ids round N already used.
  // Downstream, three separate subsystems key on that id and all broke:
  //   1. saveAgentCheckpoint writes Dexie rows `${messageId}:${tc.id}` —
  //      duplicate ids inside ONE bulkAdd batch → "ConstraintError: Key
  //      already exists in the object store" (19 of 33 operations failed).
  //   2. executedToolCallIds above SKIPPED the second call (no result
  //      message pushed — the next request broke the tool_calls contract).
  //   3. The UI's resolveToolCall exact-id match OVERWROTE the earlier
  //      round's card instead of adding a new one.
  // Fix at the ROOT: every id that enters the turn is made UNIQUE before
  // any subsystem sees it. First sighting passes through unchanged; a
  // repeat mints `<id>_dupN`. The runtime's wire replay is consistent
  // (assistant tool_calls + role:tool results both carry the deduped id).
  const seenToolCallIds = new Set<string>();
  const toolCallIdDupCounts = new Map<string, number>();
  /** Round-scoped pre-emit assignments: raw → deduped id. The pre-emit
   *  (mid-stream card) and the finalization MUST agree on one id so the
   *  processor's adopt path re-keys the same placeholder card. Consumed by
   *  the finalization below. Entries survive a dead attempt: the retry's
   *  pre-emit reuses the same assignment, so its card is re-keyed to the
   *  same deduped id at finalization (consistency across retries). */
  const preemitIdAssignments = new Map<string, string>();
  /** Pre-emit lookup: returns the deduped id for a raw provider id,
   *  minting (and remembering for the finalization) on first use. */
  const preemitToolCallId = (raw: string): string => {
    const assigned = preemitIdAssignments.get(raw);
    if (assigned) return assigned;
    let minted: string;
    if (!seenToolCallIds.has(raw)) {
      minted = raw;
    } else {
      let n = toolCallIdDupCounts.get(raw) ?? 0;
      do {
        n += 1;
        minted = `${raw}_dup${n}`;
      } while (seenToolCallIds.has(minted));
      toolCallIdDupCounts.set(raw, n);
    }
    seenToolCallIds.add(minted);
    preemitIdAssignments.set(raw, minted);
    return minted;
  };
  /** Finalization lookup: consumes the pre-emit's assignment when present
   *  (same call), else mints a fresh unique id. */
  const freshToolCallId = (raw: string): string => {
    const assigned = preemitIdAssignments.get(raw);
    if (assigned) {
      preemitIdAssignments.delete(raw);
      return assigned;
    }
    if (!seenToolCallIds.has(raw)) {
      seenToolCallIds.add(raw);
      return raw;
    }
    let n = toolCallIdDupCounts.get(raw) ?? 0;
    let minted: string;
    do {
      n += 1;
      minted = `${raw}_dup${n}`;
    } while (seenToolCallIds.has(minted));
    toolCallIdDupCounts.set(raw, n);
    seenToolCallIds.add(minted);
    return minted;
  };
  // TRANSIENT RETRY POLICY (Browser-Tool Reliability PRD §9/§15/§19): the
  // turn has NO wall-clock budget and NO attempt cap for TRANSPORT-class
  // failures (network, dead wire, stream cut, provider stream error, JSON
  // glitch, 5xx/408) — they retry indefinitely with capped exponential
  // backoff (1s→2s→4s→…→30s), each retry rewinding the round first
  // (round_retry event) so re-streamed content never duplicates. Rate
  // limits (429/529) and context errors keep their own fail-fast/handoff
  // policies. Only an explicit user Stop ends an otherwise-healthy turn.
  let transientRetriesThisTurn = 0;
  // BOUNDED RETRY LADDER (PRD §7.3 / user report 2026-10-21 "Retrying in 30s
  // (attempt 21, the task keeps running)"): exponential backoff with ±25%
  // jitter, capped attempts. When the ladder is exhausted the failure
  // ESCALATES (once) into the context-handoff recovery — repeated stream
  // failures on a long conversation are, in practice, the gateway choking
  // on the payload — and only then surfaces as an honest terminal error.
  // The old "no attempt cap, fixed 30s" retried forever while the user
  // watched a dead task.
  const TRANSIENT_RETRY_MAX = 8;
  const nextTransientDelayMs = () => {
    transientRetriesThisTurn += 1;
    // 2s, 4s, 8s, 16s, 32s, 45s, 60s, 60s… ±25% jitter.
    const base = Math.min(2000 * 2 ** Math.max(0, transientRetriesThisTurn - 1), 60_000);
    return Math.round(base * (0.75 + Math.random() * 0.5));
  };
  // RATE-LIMIT WAIT LADDER (Persistent Execution PRD §8): bounded 5s→120s
  // exponential waits for 429/529 — the turn resumes the same round after
  // each wait; a productive round resets the ladder.
  let rateLimitRetriesThisTurn = 0;
  // "WORKED {TIME}" PANEL (PRD §§12–22): wall-clock window of this
  // generation — persisted on the final saves so a reload shows the same
  // "Worked 18s" summary (the panel's contents come from the persisted
  // parts, which are already saved per round).
  const turnStartedAt = Date.now();
  const generationSummary = (failed?: boolean) => {
    const completedAt = Date.now();
    return {
      startedAt: turnStartedAt,
      completedAt,
      durationMs: Math.max(0, completedAt - turnStartedAt),
      ...(failed ? { failed: true as const } : {}),
    };
  };
  // Accumulated ordered parts (thinking/reasoning/text/tool) across all
  // rounds — persisted on the assistant message so a page refresh restores
  // the exact same card ordering the user saw live.
  const assistantParts: MessagePart[] = [];
  // Per-round start timestamps (indexed by 1-based round number) — stamped
  // onto persisted parts so each round's panel shows its own timing after a
  // refresh (PRD §12: round N's timer belongs to round N only).
  const roundStartTimes: number[] = [];
  const messages = [...priorMessages];

  // The "current" assistant message id we'll mutate as deltas arrive. The
  // outer caller / use-chat.ts creates the message on `model_request_start`
  // — we don't need to manage it here, but we do need a stable id to send
  // back in `message_saved`.
  const assistantMessageId = nanoid();

  // SOFT ROUND BUDGET (Persistent Execution PRD §3): auto-extends at the
  // boundary (visible notice + continuation note) up to the hard safety
  // ceiling — the loop condition. Plus completion-challenge state (PRD §9:
  // a no-tool-call round is verified before the turn may end).
  let roundBudget = MAX_ROUNDS;
  let roundBudgetNotices = 0;
  let completionChallenges = 0;
  let sawToolActivity = false;

  // REPETITION LOOP GUARD state (see the guard note at the top): the round
  // signature (narration + exact tool calls) of the previous round, how many
  // CONSECUTIVE rounds were identical, how many consecutive rounds carried
  // the identical NARRATION (tool calls may differ — the model re-narrates
  // "Let me type…" while shuffling failing calls), and whether the one-time
  // corrective nudge was already injected.
  let lastRoundSig: string | null = null;
  let roundRepeats = 1;
  let lastNarration = "";
  let lastNarrationTokens = new Set<string>();
  let narrationRepeats = 1;
  let loopNudged = false;

  // SKIP-WAIT: stays true while this turn is running; the late-result
  // handlers of backgrounded tools re-checkpoint only while it is (after
  // the turn ends, the final save owns the row).
  let turnActive = true;

  // ── AUTO ROUTER (per-round model routing) ──────────────────────────────
  // With >1 candidate the runtime re-picks the provider+model for EVERY
  // LLM round (health-first + round-robin — lib/auto-router.ts). Without
  // candidates (the normal single-provider selection) every `roundProvider`
  // below IS `opts.provider` and the code path is byte-for-byte today's.
  const routerCandidates =
    opts.providerCandidates && opts.providerCandidates.length > 1
      ? opts.providerCandidates
      : null;
  let previousRouterKey: string | undefined;
  /** Model that served the most recent round — stamped onto every persisted
   *  checkpoint (modelName) so the UI/shared views show what ACTUALLY
   *  served the turn (with the router this can differ from
   *  opts.provider.model). */
  let lastServedModel = opts.provider.model;

  // ── STREAMING CHECKPOINT (the "partial content vanishes on refresh" fix) ──
  // A pure text stream used to persist NOTHING until the final save — a
  // refresh mid-stream left no assistant row in Dexie, so the orphaned-settle
  // pass on reload had nothing to settle and the partial content silently
  // vanished ("everything auto cancels / gets deleted after refreshing").
  // This throttled saver checkpoints the accumulating content as an
  // is_streaming row every 2.5s while the stream is live; the reload then
  // settles it with the handoff/interrupted note and the work survives.
  let lastStreamCheckpointAt = 0;
  let streamCheckpointChain: Promise<void> = Promise.resolve();
  const onStreamProgress = (
    state: { content: string; thinking: string; reasoning: string },
  ): void => {
    if (!turnActive || !conversationId) return;
    const now = Date.now();
    if (now - lastStreamCheckpointAt < 2_500) return;
    lastStreamCheckpointAt = now;
    // Serialize checkpoints (each waits for the previous) — a slow write
    // never stacks; the newest state always wins.
    streamCheckpointChain = streamCheckpointChain
      .then(async () => {
        if (!turnActive) return;
        try {
          await conversationService.saveAgentCheckpoint(
            conversationId,
            opts.userId,
            assistantMessageId,
            {
              parentId: userMessageRowId,
              content: state.content,
              thinking: state.thinking || undefined,
              reasoning: state.reasoning || undefined,
              // PARTS TOO (compaction PRD §6 refresh survival): the streamed
              // timeline — thinking, tool cards AND compaction activity
              // entries — rides every checkpoint, so a refresh mid-turn
              // restores the full activity bar, not just the flat text.
              parts: assistantParts,
              toolCalls: allToolCalls,
              modelName: lastServedModel,
              isStreaming: true,
            },
          );
        } catch {
          // non-fatal — the next tick or the final save retries
        }
      })
      .catch(() => undefined);
  };

  // ── AUTOMATIC CONTEXT COMPACTION STATE (PRD "Automatic Context
  //    Compaction at 128K Tokens") — this turn's Context Manager. The
  //    calibration anchors the char heuristic on the provider's OWN
  //    usage.prompt_tokens reports (PRD §2: never rely exclusively on
  //    character counts); the threshold is model-aware (smaller context
  //    windows trigger proportionally earlier, PRD §8.10). Compaction
  //    swaps `messages` in place BEFORE the round's request is built, so
  //    the model simply "gains" context (PRD §9).
  const tokenCalibration = new TokenCalibration();
  const compactionThreshold = effectiveCompactionThreshold(opts.provider.model);
  let compactionCountThisTurn = 0;
  let lastCompactionRound = -1;
  let previousCompactedMarkdown: string | null = null;

  while (round < ROUND_HARD_CEILING) {
    round += 1;
    roundStartTimes[round] = Date.now();
    // SOFT-BUDGET EXTENSION (Persistent Execution PRD §3): crossing the
    // budget boundary NEVER ends the turn — a visible notice is emitted, a
    // continuation note is injected, and the budget extends by another
    // window. The model keeps its tools and is told to finish ONLY if the
    // original objective is actually met. A retry of the same round number
    // (transient rewind / rate-limit wait / completion challenge) never
    // re-triggers this: the budget was already extended past it.
    if (round > roundBudget) {
      roundBudget = round + ROUND_BUDGET_EXTEND_BY - 1;
      roundBudgetNotices += 1;
      logWarn(
        "agent",
        `Round budget extended to ${roundBudget} — the task keeps running (Persistent Execution PRD §3)`,
        { context: { round, model: lastServedModel, tool_calls: allToolCalls.length, notice: roundBudgetNotices } },
      );
      emit({
        type: "rate_limited",
        data: {
          retryAfterMs: 1_000,
          attempt: roundBudgetNotices,
          reason: `round budget extended to ${roundBudget} — the task keeps running until it's actually done`,
        },
        timestamp: nowISO(),
      });
      messages.push({
        role: "system",
        content:
          "Round-budget checkpoint: you have completed " +
          (round - 1) +
          " rounds. Re-read the ORIGINAL user request and check every part of it. If EVERYTHING is done, write your final answer now (no tool calls). If ANY work remains, CONTINUE — call the next tool immediately. The budget has been extended; never abandon an unfinished task early.",
      });
    }
    // Refresh the request-scoped tool set (the database latch may have
    // flipped via this turn's earlier tool calls).
    tools = toWireTools(buildScopedTools()).slice(0, MAX_LLM_TOOLS);

    if (signal?.aborted) {
      return {
        conversationId,
        assistantMessageId,
        content: lastAssistantContent,
        thinking: lastAssistantThinking,
        reasoning: lastAssistantReasoning,
        toolCalls: allToolCalls,
        usage: lastUsage,
        stopReason: "aborted",
      };
    }

    // AUTO ROUTER: pick THIS round's provider+model. The pick itself is
    // counted as "served" inside pickCandidate; the outcome is reported
    // after the round via reportResult. A failed candidate is benched for
    // 60s, so the transient-retry path below (`round -= 1; continue`)
    // naturally REROUTES the retried round to the next-best candidate.
    let roundProvider = opts.provider;
    if (routerCandidates) {
      const candidate = pickCandidate(routerCandidates, round, previousRouterKey);
      previousRouterKey = candidate.key;
      roundProvider = candidate.provider;
      lastServedModel = candidate.model;
      if (process.env.NODE_ENV !== "production") {
        console.debug(
          `[agent] auto-router round ${round}: ${candidate.label} → ${candidate.model}`,
        );
      }
    }

    // ── AUTOMATIC CONTEXT COMPACTION (PRD "Automatic Context Compaction
    //    at 128K Tokens") ────────────────────────────────────────────────
    // Measure BEFORE the request is built so it can NEVER overflow (PRD §2:
    // "do not wait for an API context-length error"). At a SAFE CHECKPOINT —
    // the round boundary, after the previous round's tool results landed —
    // so no tool execution is interrupted and no result is duplicated on
    // resume. Re-compaction requires at least one round since the last one
    // (PRD §8.4 "threshold reached immediately after compaction": a tail
    // that alone exceeds the threshold continues un-compacted for a round
    // instead of thrashing).
    // NOTE: `messages` ALREADY carries the system prompt as its first entry
    // (buildPriorMessages prepends it), so the separate systemPrompt argument
    // is EMPTY here — passing it again would double-count the bytes. The
    // tools JSON rides the request body and is counted once.
    const contextTokensBefore = measureContextTokens({
      systemPrompt: "",
      messages,
      tools,
      calibration: tokenCalibration,
    });
    if (
      contextTokensBefore >= compactionThreshold &&
      round > lastCompactionRound + 1
    ) {
      compactionCountThisTurn += 1;
      lastCompactionRound = round;
      const compactionId = `compaction_${nanoid(10)}`;
      const compactionStartedAt = Date.now();
      // Persist the activity into the turn's timeline (the part survives in
      // the Dexie checkpoint — refresh keeps the entry, PRD §6).
      assistantParts.push({
        id: `p-${compactionId}`,
        type: "compaction",
        compaction: {
          id: compactionId,
          status: "running",
          tokensBefore: contextTokensBefore,
          threshold: compactionThreshold,
        },
        round,
        roundStartedAt: compactionStartedAt,
      });
      emit({
        type: "context_compaction_started",
        data: {
          compaction_id: compactionId,
          tokens_before: contextTokensBefore,
          threshold: compactionThreshold,
          model: roundProvider.model,
          compaction_index: compactionCountThisTurn,
        },
        timestamp: nowISO(),
      });
      logWarn(
        "agent",
        `Context limit reached (${contextTokensBefore.toLocaleString()} tokens ≥ ${compactionThreshold.toLocaleString()}) — compacting with ${roundProvider.model} (cycle #${compactionCountThisTurn})`,
        { context: { round, model: roundProvider.model, tokens: contextTokensBefore } },
      );

      // THE COMPACTION CALL — the SAME provider/base URL/API key/model the
      // turn is already using (PRD §3 Step 2). Up to 3 attempts (initial +
      // 2 retries); the ORIGINAL context is only swapped after a VALID
      // summary exists (PRD §6: preserve the original until validation
      // succeeds).
      let compactionOutcome: {
        markdown: string;
        tokensAfter: number;
      } | null = null;
      let compactionError: string | null = null;
      for (let attempt = 1; attempt <= 3 && !compactionOutcome; attempt++) {
        try {
          const result = await callCompactionModel({
            provider: roundProvider,
            instruction: buildCompactionInstruction(previousCompactedMarkdown),
            contextMessages: messages,
            signal,
          });
          const validation = validateCompactedMarkdown(result.markdown);
          if (!validation.ok) {
            throw new Error(
              `the summary was missing required sections: ${validation.missing.join(", ")}`,
            );
          }
          const { rebuilt } = rebuildContextAfterCompaction(messages, result.markdown);
          compactionOutcome = {
            markdown: result.markdown,
            tokensAfter: estimateCompactedTokens("", rebuilt, tools),
          };
        } catch (err) {
          if (signal?.aborted) break;
          compactionError = err instanceof Error ? err.message : String(err);
          logWarn("agent", `Context compaction attempt ${attempt}/3 failed: ${compactionError}`, {
            context: { round, model: roundProvider.model },
          });
        }
      }

      const compactionPart = assistantParts.find(
        (p) => p.type === "compaction" && p.compaction?.id === compactionId,
      );
      if (compactionOutcome) {
        // Swap the ACTIVE context (PRD §3 Step 4): system/developer
        // instructions, the original user request, the compacted Markdown
        // and the recent tail survive; tool schemas ride the request body
        // unchanged. The UI timeline history (parts) is untouched.
        const { rebuilt } = rebuildContextAfterCompaction(
          messages,
          compactionOutcome.markdown,
        );
        messages.length = 0;
        messages.push(...rebuilt);
        previousCompactedMarkdown = compactionOutcome.markdown;
        if (compactionPart?.type === "compaction" && compactionPart.compaction) {
          compactionPart.compaction = {
            ...compactionPart.compaction,
            status: "completed",
            tokensAfter: compactionOutcome.tokensAfter,
            model: roundProvider.model,
            resumedAt: Date.now(),
          };
        }
        emit({
          type: "context_compaction_completed",
          data: {
            compaction_id: compactionId,
            tokens_before: contextTokensBefore,
            tokens_after: compactionOutcome.tokensAfter,
            model: roundProvider.model,
            compaction_index: compactionCountThisTurn,
          },
          timestamp: nowISO(),
        });
        emit({
          type: "agent_resumed",
          data: { compaction_id: compactionId },
          timestamp: nowISO(),
        });
      } else {
        // FAILURE (PRD §6): the original context is INTACT — nothing was
        // swapped. The turn ends with the honest error; the user can retry
        // (the next attempt re-runs compaction with the same config).
        if (compactionPart?.type === "compaction" && compactionPart.compaction) {
          compactionPart.compaction = {
            ...compactionPart.compaction,
            status: "error",
            model: roundProvider.model,
            error: compactionError ?? "compaction failed",
          };
        }
        emit({
          type: "context_compaction_failed",
          data: {
            compaction_id: compactionId,
            tokens_before: contextTokensBefore,
            error: compactionError ?? "compaction failed",
            compaction_index: compactionCountThisTurn,
          },
          timestamp: nowISO(),
        });
        const failureCopy = `Context compaction failed after 3 attempts (${compactionError}). The conversation context is preserved — try sending the request again, or switch to a model with a larger context window.`;
        emit({
          type: "error",
          data: { message: failureCopy },
          timestamp: nowISO(),
        });
        await conversationService.saveAgentCheckpoint(
          conversationId,
          opts.userId,
          assistantMessageId,
          {
            parentId: userMessageRowId,
            role: "assistant",
            content: failureCopy,
            parts: assistantParts,
            toolCalls: allToolCalls,
            modelName: lastServedModel,
            isStreaming: false,
            generation: generationSummary(true),
          },
        );
        emit({ type: "complete", timestamp: nowISO() });
        turnActive = false;
        return {
          conversationId,
          assistantMessageId,
          content: failureCopy,
          thinking: lastAssistantThinking,
          reasoning: lastAssistantReasoning,
          toolCalls: allToolCalls,
          usage: lastUsage,
          stopReason: "compaction_failed",
        };
      }
    }

    // The RAW heuristic for the exact wire payload this round is about to
    // send (post-compaction when compaction ran) — the anchor reference for
    // the provider's usage report after the round.
    let preRoundToolTokens = 0;
    for (const t of tools) {
      try {
        preRoundToolTokens += estimateTokens(JSON.stringify(t));
      } catch {
        /* skip */
      }
    }
    const preRoundHeuristicEstimate =
      estimateTokensForMessages(messages) + preRoundToolTokens;

    let roundResult: RoundResult;
    const roundAttemptStart = Date.now();
    try {
      roundResult = await streamRound({
        messages,
        tools,
        provider: roundProvider,
        temperature: opts.temperature,
        thinkingEffort: opts.thinkingEffort,
        emit,
        signal,
        roundNumber: round,
        reasoningReplay,
        onStreamProgress,
        dedupeToolCallId: freshToolCallId,
        preemitToolCallId,
      });
      // Router health: a completed round is a success — reset the error
      // streak + record the round latency (the routing tie-break).
      if (routerCandidates && previousRouterKey) {
        reportResult(previousRouterKey, {
          ok: true,
          latencyMs: Date.now() - roundAttemptStart,
        });
      }
    } catch (err) {
      // USER STOP ≠ ERROR (AbortError fix): the Stop button aborts the
      // fetch mid-read; Chrome rejects the pending read with
      // "AbortError: BodyStreamBuffer was aborted" (a DOMException, not
      // an Error). Previously that escaped every abort check, surfaced as
      // a visible "❌ Error: AbortError: BodyStreamBuffer was aborted" and
      // killed the turn. A genuine user stop settles QUIETLY with
      // stopReason "aborted" — the hub's stop path already finalized the
      // UI message (markStoppedByUser) before the signal fired.
      if (signal?.aborted) {
        turnActive = false;
        return {
          conversationId,
          assistantMessageId,
          content: lastAssistantContent,
          thinking: lastAssistantThinking,
          reasoning: lastAssistantReasoning,
          toolCalls: allToolCalls,
          usage: lastUsage,
          stopReason: "aborted",
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      // Router health: the failure benches this candidate for 60s (≥3
      // consecutive failures keep it benched) and the round is retried on
      // the next-best candidate via the pick above.
      if (routerCandidates && previousRouterKey) {
        reportResult(previousRouterKey, {
          ok: false,
          errorKind: classifyRouterError(message),
        });
      }

      // AUTO CONTEXT ERROR DETECTION: If the error is related to context
      // window overflow or DEGRADED functions, automatically generate a
      // handoff letter, reduce history, and retry ONCE.
      // TRANSIENT RETRY (PRD §15): transport-class failures (network, dead
      // wire, stream cut, provider stream error — including gateways that
      // inject a JSON error payload into the SSE stream — empty responses,
      // 524s) retry INDEFINITELY with capped exponential backoff. The turn
      // has no wall-clock budget (PRD §9/§19); only an explicit user Stop
      // ends it.
      // RATE-LIMIT WAIT (Persistent Execution PRD §8): 429/529 are transient
      // provider throttling — the turn WAITS (bounded 5s→120s exponential)
      // and resumes the SAME round instead of dying mid-task. With the
      // auto-router active the failed candidate is also benched, so the
      // retry lands on the next-best provider. Only a provider that
      // throttles through the ENTIRE bounded wait surfaces an honest
      // terminal error (the old fail-fast was a top "AI stops
      // automatically" cause — one throttle event killed the whole turn).
      const isRateLimit =
        /rate limit reached \(HTTP|HTTP 429|HTTP 529|too many requests|resource_exhausted|quota exceeded/i.test(message);
      if (isRateLimit && rateLimitRetriesThisTurn < RATE_LIMIT_MAX_ATTEMPTS) {
        rateLimitRetriesThisTurn += 1;
        const delayMs = Math.min(5000 * 2 ** (rateLimitRetriesThisTurn - 1), 120_000);
        console.warn(
          `[agent] Rate limited on round ${round} — waiting ${Math.round(delayMs / 1000)}s (${rateLimitRetriesThisTurn}/${RATE_LIMIT_MAX_ATTEMPTS}), the turn keeps running`,
        );
        logWarn(
          "agent",
          `Rate limited — waiting ${Math.round(delayMs / 1000)}s then resuming (${rateLimitRetriesThisTurn}/${RATE_LIMIT_MAX_ATTEMPTS})`,
          { detail: message, context: { round, model: lastServedModel, retry_in_ms: delayMs } },
        );
        emit({
          type: "rate_limited",
          data: {
            retryAfterMs: delayMs,
            attempt: rateLimitRetriesThisTurn,
            maxAttempts: RATE_LIMIT_MAX_ATTEMPTS,
            reason: "provider rate limit — waiting for the window to reopen, then resuming the SAME task (no progress lost)",
          },
          timestamp: nowISO(),
        });
        // Sleep, but wake early if the user aborts — the loop-top abort
        // check then ends the turn cleanly.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          if (signal) {
            if (signal.aborted) {
              clearTimeout(timer);
              resolve();
              return;
            }
            signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          }
        });
        round -= 1; // retry the same round
        continue;
      }
      const isTransientTransport =
        /524|timeout|ECONNRESET|socket hang up|fetch failed|failed to fetch|network error|load failed|network|empty response|provider stream error|stream was cut|json parse|idle timeout|terminated|connection reset|abnormal|bodystreambuffer|stream aborted|aborterror|internal server error/i.test(message);
      // CONNECT-LEVEL FAST-FAIL (user report 2026-10-21 "stuck at thinking,
      // never generates"): `TypeError: network error` / `Failed to fetch`
      // thrown by fetch() BEFORE any response exists means the provider host
      // is unreachable outright (dead route, blocked network, DNS) — long
      // backoff waits gain nothing (the host is not "warming up"), and the
      // old full ladder (8 attempts, up to 60s waits ≈ 4 minutes of silent
      // "Thinking") felt like an infinite hang. Connect-class failures use a
      // FAST ladder — 5 attempts, delays capped at 15s (≈30s total) — and on
      // exhaustion skip the oversized-payload escalation (a connect failure
      // is NOT a context problem) and surface the honest error directly.
      const isConnectLevelFailure =
        /^(?:TypeError:\s*)?(?:network error|failed to fetch|load failed|NetworkError when attempting to fetch resource\.)/i.test(
          message.trim(),
        );
      const transientCeiling = isConnectLevelFailure ? 5 : TRANSIENT_RETRY_MAX;
      // BOUNDED (TRANSIENT_RETRY_MAX): each retry re-streams the SAME round
      // with backoff + jitter. When the ladder is exhausted the flow falls
      // through to the escalation below (context handoff once, then an
      // honest error) — never another silent attempt.
      if (isTransientTransport && transientRetriesThisTurn < transientCeiling) {
        const delayMs = isConnectLevelFailure
          ? Math.round(Math.min(1000 * 2 ** Math.max(0, transientRetriesThisTurn), 15_000) * (0.75 + Math.random() * 0.5))
          : nextTransientDelayMs();
        console.warn(
          `[agent] Transient transport error on round ${round} (auto-retry ${transientRetriesThisTurn}/${transientCeiling} in ${Math.round(delayMs / 1000)}s) — the turn keeps running`,
          message.slice(0, 120),
        );
        logWarn("agent", `Transient transport error — retrying in ${Math.round(delayMs / 1000)}s (attempt ${transientRetriesThisTurn} of ${transientCeiling}, then ${isConnectLevelFailure ? "an honest connection error" : "context recovery"})`, {
          detail: message,
          context: { round, model: lastServedModel, retry_in_ms: delayMs },
        });
        // IDEMPOTENT RETRY (timeline PRD §17): this round is about to be
        // RE-STREAMED. Everything the failed attempt already emitted
        // (partial text, thinking, pre-emit tool cards) must be rewound in
        // the UI timeline first — otherwise the retry duplicates every
        // chunk that arrived before the failure.
        emit({
          type: "round_retry",
          data: { round, attempt: transientRetriesThisTurn },
          timestamp: nowISO(),
        });
        // Recovery visibility (PRD §16): the banner tells the user the
        // agent is recovering — never a raw error dump. The attempt count is
        // BOUNDED and visible (attempt N of MAX) so a failing provider never
        // looks like an endless loop.
        emit({
          type: "rate_limited",
          data: {
            retryAfterMs: delayMs,
            attempt: transientRetriesThisTurn,
            maxAttempts: transientCeiling,
            reason: `Temporary stream error — retrying in ${Math.round(delayMs / 1000)}s (attempt ${transientRetriesThisTurn} of ${transientCeiling})`,
          },
          timestamp: nowISO(),
        });
        // ABORT-AWARE SLEEP (2026-12-21 bug-hunt): the rate-limit ladder
        // below wakes on user Stop; the transient ladder used a plain
        // setTimeout — a Stop during a 60s backoff left a dead-looking
        // "Thinking" UI for up to a minute.
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          const timer = setTimeout(resolve, delayMs);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        round -= 1; // don't consume a round on retry
        continue; // retry the same round
      }

      const isContextError = /degraded|context.*length|too many tokens|maximum context|context window|too long/i.test(message);
      // EXHAUSTED TRANSIENT LADDER (the "attempt 21" fix): repeated stream
      // failures on a long conversation are, in practice, the gateway
      // choking on the payload size — escalate ONCE into the same handoff +
      // trim recovery a real context error gets, then fail honestly.
      // EXCEPT connect-level failures: an unreachable host is NOT a payload
      // problem — compacting would burn one more doomed request and delay
      // the honest error the user is already waiting for.
      const exhaustedTransient =
        isTransientTransport &&
        !isConnectLevelFailure &&
        transientRetriesThisTurn >= TRANSIENT_RETRY_MAX;
      if (exhaustedTransient && !isContextError) {
        logWarn(
          "agent",
          `Transient retry ladder exhausted (${transientRetriesThisTurn} attempts) — treating as a probable oversized-payload failure and rebuilding with a compacted context`,
          { detail: message, context: { round, model: lastServedModel, history_messages: history.length } },
        );
        emit({
          type: "rate_limited",
          data: {
            retryAfterMs: 2_000,
            attempt: transientRetriesThisTurn,
            maxAttempts: transientRetriesThisTurn,
            reason:
              "The provider kept failing — rebuilding the request with a compacted context (your work is preserved)",
          },
          timestamp: nowISO(),
        });
        transientRetriesThisTurn = 0; // the compacted retry gets a fresh ladder
      }
      if ((isContextError || exhaustedTransient) && !handoffContext) {
        console.warn("[agent] Context error detected, generating handoff + retrying...", message.slice(0, 100));
        logWarn("agent", "Context window error — generating handoff letter and retrying with reduced history", {
          detail: message,
          context: { round, model: lastServedModel },
        });
        // Generate handoff letter (saves full chat to file + builds summary)
        handoffContext = await generateHandoff();
        // Reduce history to last 10 messages (even more aggressive)
        trimmedHistory = history.length > 10 ? history.slice(-10) : history;
        // Rebuild messages with handoff
        priorMessages = buildPriorMessages();
        // Reset messages array for the retry
        messages.length = 0;
        messages.push(...priorMessages);
        // Retry the round (same routed provider as the failed attempt — a
        // context overflow is a history problem, not a provider problem).
        try {
          roundResult = await streamRound({
            messages,
            tools,
            provider: roundProvider,
            temperature: opts.temperature,
            thinkingEffort: opts.thinkingEffort,
            emit,
            signal,
            roundNumber: round,
            reasoningReplay,
            onStreamProgress,
            dedupeToolCallId: freshToolCallId,
            preemitToolCallId,
          });
          if (routerCandidates && previousRouterKey) {
            reportResult(previousRouterKey, {
              ok: true,
              latencyMs: Date.now() - roundAttemptStart,
            });
          }
        } catch (retryErr) {
          // Retry also failed — give up and report the original error
          // (the emitted error event is mirrored into the Logs store by
          // the event processor — no double-logging here).
          if (routerCandidates && previousRouterKey) {
            reportResult(previousRouterKey, {
              ok: false,
              errorKind: classifyRouterError(
                retryErr instanceof Error ? retryErr.message : String(retryErr),
              ),
            });
          }
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          emit({
            type: "error",
            data: { message: `Context error (retry also failed): ${retryMsg}` },
            timestamp: nowISO(),
          });
          await conversationService.saveAgentCheckpoint(
            conversationId,
            opts.userId,
            assistantMessageId,
            {
              parentId: userMessageRowId,
              role: "assistant",
              content: `(error: context limit reached. Full chat saved to /chats folder. ${retryMsg})`,
              parts: assistantParts,
              toolCalls: allToolCalls,
              modelName: lastServedModel,
              isStreaming: false,
              generation: generationSummary(true),
            },
          );
          emit({ type: "complete", timestamp: nowISO() });
          turnActive = false;
          return {
            conversationId,
            assistantMessageId,
            content: "",
            toolCalls: allToolCalls,
            usage: lastUsage,
            stopReason: "error",
          };
        }
      } else {
        // Non-context error, or already retried — report it. (The emitted
        // error event is mirrored into the Logs store by the event
        // processor — no double-logging here; the deeper "llm" entry with
        // the full provider response body is already logged by streamRound.)
        // FRIENDLY CLASSIFICATION (PRD §6.1/§6.2): raw JS exception text
        // ("AbortError: BodyStreamBuffer was aborted", "TypeError: network
        // error", "Failed to fetch") is a transport symptom, not a message
        // a user can act on — map it to what actually happened.
        const friendlyTransportError = (raw: string): string => {
          if (/bodystreambuffer|body stream|aborterror|this operation was aborted|request was aborted/i.test(raw)) {
            return "The connection to the AI provider was interrupted before the response completed. Your conversation is saved — press Regenerate or send the message again.";
          }
          if (/network error|failed to fetch|fetch failed|load failed|networkerror|err_connection/i.test(raw)) {
            return "A network error interrupted the AI provider request. Check your connection, then send the message again — your conversation is saved.";
          }
          if (/internal server error|http 5\d\d|http 502|http 503|http 504|524/i.test(raw)) {
            return `The AI provider returned a server error (${raw.slice(0, 80)}). It kept failing after ${TRANSIENT_RETRY_MAX} automatic retries — try again in a moment, or switch models in the model picker.`;
          }
          return raw;
        };
        const displayMessage = friendlyTransportError(message);
        emit({
          type: "error",
          data: { message: displayMessage },
          timestamp: nowISO(),
        });
        // Persist what we have so far before exiting (checkpoint upsert so
        // an error path never duplicates the turn's row).
        await conversationService.saveAgentCheckpoint(
          conversationId,
          opts.userId,
          assistantMessageId,
          {
            parentId: userMessageRowId,
            role: "assistant",
            content: lastAssistantContent || `(error: ${displayMessage})`,
            thinking: lastAssistantThinking || undefined,
            reasoning: lastAssistantReasoning || undefined,
            parts: buildAssistantParts(
              lastAssistantThinking || undefined,
              lastAssistantReasoning || undefined,
              allToolCalls,
              lastAssistantContent || `(error: ${displayMessage})`,
              lastAssistantTextBeforeTools,
            ),
            toolCalls: allToolCalls,
            modelName: lastServedModel,
            isStreaming: false,
            generation: generationSummary(true),
          },
        );
        emit({ type: "complete", timestamp: nowISO() });
        turnActive = false;
        return {
          conversationId,
          assistantMessageId,
          content: lastAssistantContent,
          thinking: lastAssistantThinking,
          reasoning: lastAssistantReasoning,
          toolCalls: allToolCalls,
          usage: lastUsage,
          stopReason: "error",
        };
      }
    }

    if (roundResult.usage) lastUsage = roundResult.usage;
    // PROVIDER-ANCHORED CALIBRATION (compaction PRD §2/§8.11): the usage
    // report describes THIS round's request — the one built from the same
    // `messages` we measured before the request. Anchoring the heuristic on
    // the provider's own prompt_tokens keeps the compaction estimator
    // tracking the real tokenizer (a drifting gateway tokenizer is
    // corrected within one round, before it can overflow the window).
    if (typeof roundResult.usage?.promptTokens === "number") {
      tokenCalibration.anchor(
        roundResult.usage.promptTokens,
        // The heuristic for the same wire payload (pre-compaction snapshot:
        // measureContextTokens of `messages` + system + tools, uncalibrated
        // estimate) — see the pre-round measurement above.
        preRoundHeuristicEstimate,
      );
    }
    // A productive round proves the provider window is open — reset the
    // rate-limit wait ladder (Persistent Execution PRD §8).
    rateLimitRetriesThisTurn = 0;
    // GENUI SENTINEL NORMALIZATION: models sometimes write the WRONG closing
    // marker — `<<<genui>>>` instead of `<<</genui>>>`. Rewrite any open-marker
    // that appears while a block is already open into a proper close marker
    // BEFORE the content is persisted / sent back as history, so refresh
    // rendering and provider context both see well-formed blocks. Well-formed
    // blocks pass through unchanged.
    roundResult.content = normalizeGenUISentinels(roundResult.content);
    if (roundResult.textBeforeTools) {
      roundResult.textBeforeTools = normalizeGenUISentinels(roundResult.textBeforeTools);
    }
    lastAssistantContent = roundResult.content;
    lastAssistantTextBeforeTools = roundResult.textBeforeTools;
    lastAssistantThinking = roundResult.thinking;
    lastAssistantReasoning = roundResult.reasoning;

    // REPETITION LOOP GUARD — update the round/narration repeat counters
    // (see the guard note at the top). Compared BEFORE any branch so both
    // the no-tool-call path and the tool-execution path see the same state.
    // The narration comparison is EXACT equality OR near-duplicate
    // containment (re-worded "Let me try…" variants — the Anti-Repetition
    // PRD's reported class).
    {
      const narration = normalizeNarration(roundResult.content);
      const tokens = narrationTokens(roundResult.content);
      const nearDup =
        tokens.size > 0 &&
        narrationNearDuplicate(tokens, lastNarrationTokens) &&
        narration !== "";
      if (narration && (narration === lastNarration || nearDup)) {
        narrationRepeats += 1;
      } else {
        lastNarration = narration;
        narrationRepeats = 1;
      }
      lastNarrationTokens = tokens;
      const roundSig = narration + "|" + roundToolSignature(roundResult.toolCalls);
      if (roundSig === lastRoundSig) roundRepeats += 1;
      else {
        lastRoundSig = roundSig;
        roundRepeats = 1;
      }
    }

    // Accumulate parts for this round into assistantParts so the final
    // message has the correct chronological order (text → tool → text →
    // tool → text) across ALL rounds. Without this, buildAssistantParts
    // rebuilds from scratch and loses the multi-round ordering, causing
    // content to appear "cut" into multiple parts.
    //
    // ROUND STAMPING (PRD §9–16): every part of round R carries `round: R`
    // and the round's start timestamp — reasoning from different rounds is
    // NEVER merged into one panel; each renders its own panel with its own
    // timing. Within one round, consecutive same-type parts still merge.
    const roundStart = roundStartTimes[round] ?? Date.now();
    if (roundResult.thinking && roundResult.thinking.trim()) {
      const lastPart = assistantParts[assistantParts.length - 1];
      if (lastPart && lastPart.type === "thinking" && lastPart.content && lastPart.round === round) {
        lastPart.content += "\n" + roundResult.thinking;
      } else {
        assistantParts.push({ id: `p-think-${Date.now()}-${round}`, type: "thinking", content: roundResult.thinking, round, roundStartedAt: roundStart });
      }
    }
    if (roundResult.reasoning && roundResult.reasoning.trim()) {
      const lastPart = assistantParts[assistantParts.length - 1];
      if (lastPart && lastPart.type === "reasoning" && lastPart.content && lastPart.round === round) {
        lastPart.content += "\n" + roundResult.reasoning;
      } else {
        assistantParts.push({ id: `p-reason-${Date.now()}-${round}`, type: "reasoning", content: roundResult.reasoning, round, roundStartedAt: roundStart });
      }
    }
    // ONE text block per round (the round's message content precedes its
    // tool calls — see buildAssistantParts). Models that interleave content
    // and tool_call deltas in one stream produce ONE message; splitting it
    // pre/post-tools cut sentences in half with the tail below the cards.
    const roundText =
      roundResult.textBeforeTools && roundResult.content.trim()
        ? roundResult.content.startsWith(roundResult.textBeforeTools)
          ? roundResult.content
          : roundResult.textBeforeTools
        : roundResult.content || roundResult.textBeforeTools;
    if (roundText && roundText.trim()) {
      const lastPart = assistantParts[assistantParts.length - 1];
      if (lastPart && lastPart.type === "text" && lastPart.content && lastPart.round === round) {
        lastPart.content += roundText;
      } else {
        assistantParts.push({ id: `p-text-${Date.now()}-${round}`, type: "text", content: roundText, round, roundStartedAt: roundStart });
      }
    }
    for (const tc of roundResult.toolCalls) {
      assistantParts.push({
        id: `p-tool-${tc.id}`,
        type: "tool",
        toolCall: {
          id: tc.id,
          name: tc.name,
          args: tc.args,
          // INTERRUPTED ≠ completed (auto-stop PRD §3): when the round was
          // aborted BEFORE the tool-execution path ran, these calls were
          // parsed but NEVER executed. Persisting them as "completed" forged
          // success for work that never happened — now they are marked
          // error with an explicit interrupted marker so the card honestly
          // shows the call never ran.
          ...(roundResult.aborted
            ? {
                status: "error" as const,
                result: { interrupted: true, message: "Stopped before execution" },
              }
            : { status: "completed" as const }),
        },
        round,
        roundStartedAt: roundStart,
      });
    }

    // No tool calls → final result.
    if (roundResult.toolCalls.length === 0 || roundResult.aborted) {
      // REPETITION LOOP GUARD — narration stop: the model produced the SAME
      // no-tool-call narration as the previous round (typically right after
      // a completion challenge told it to act). Challenging again would only
      // ping-pong — accept the round, append the honest stop notice, and end
      // the turn below through the normal final-save path.
      const loopStopped =
        !roundResult.aborted && roundRepeats >= 2 && roundResult.content.trim().length > 0;
      if (loopStopped) {
        roundResult.content = `${roundResult.content.trim()}\n\n${LOOP_STOP_NOTICE}`;
        assistantParts.push({
          id: `p-loop-${Date.now()}-${round}`,
          type: "text",
          content: LOOP_STOP_NOTICE,
          round,
          roundStartedAt: roundStartTimes[round] ?? Date.now(),
        });
        logWarn(
          "agent",
          `Repetition loop detected on round ${round} — the model repeated its narration without acting; ending the turn with a notice`,
          {
            context: {
              round,
              model: lastServedModel,
              narration_repeats: narrationRepeats,
              tool_calls: allToolCalls.length,
            },
          },
        );
      }
      // COMPLETION CHECK (Persistent Execution PRD §9): a finished model
      // response is NOT necessarily a completed objective. When tools
      // already ran this turn and the response doesn't read like a final
      // answer (short narration, mid-thought ending, promised future
      // work), CHALLENGE it — the model either CONTINUES with tools or
      // explicitly confirms completion. Max ONE challenge per turn (was 2 —
      // user report 2026-12-22: "AI makes the final answer 3+ times, each
      // saying it follows the runtime-discipline rule"; a second challenge
      // only produced another near-duplicate final answer).
      if (
        !loopStopped &&
        !roundResult.aborted &&
        sawToolActivity &&
        completionChallenges < 1 &&
        !looksLikeFinalAnswer(roundResult.content)
      ) {
        completionChallenges += 1;
        emit({
          type: "rate_limited",
          data: {
            retryAfterMs: 1_000,
            attempt: completionChallenges,
            reason: "verifying the task is fully complete before finishing",
          },
          timestamp: nowISO(),
        });
        // The narrated text stays visible (its parts were already
        // streamed); the history now carries it so the model answers in
        // context when confirming or continuing.
        messages.push({ role: "assistant", content: roundResult.content || "" });
        messages.push({
          role: "system",
          content:
            "COMPLETION CHECK: your last response contained no tool calls, but the original task may not be finished. Compare the user's ORIGINAL request against what you actually did, item by item. If everything is genuinely complete, reply with your final answer and no tool calls. If ANYTHING is still missing, CONTINUE the work — call the next tool now. Do not describe what you would do; DO it. Do NOT mention this check or any discipline rule in your reply, and do NOT repeat a final answer you already gave — either act, or give one concise final answer.",
        });
        round -= 1; // the challenge re-enters this round number
        continue;
      }
      // If the content is empty (e.g. aborted before any text arrived),
      // use a minimal placeholder so the DB row isn't empty.
      const rawFinalContent = roundResult.content || (roundResult.aborted ? "" : "");
      // EVIDENCE-GROUNDED FINAL RESPONSE v2 (user PRD 2026-12-19 §7 +
      // round-8 fake push report): audit the model's claims against the
      // turn's REAL tool executions AND the conversation's real execution
      // corpus. v2 also catches present-tense state claims ("Files on
      // disk: all correct", "All JS files pass node --check"), history/
      // failure claims ("the push failed again", "g1–g4 all failed"), and
      // invented identifiers (snapshot/blob IDs cited nowhere in real
      // execution output). Narration is never execution — an unsupported
      // claim gets an honest appended note, never a silent success.
      const claimAudit = auditExecutionClaims(
        rawFinalContent,
        allToolCalls,
        buildClaimCorpus(messages, allToolCalls, opts.userMessage),
      );
      if (claimAudit.notice) {
        logWarn(
          "agent",
          `Final response contained ${claimAudit.unsupported.length} unsupported execution claim(s): ${claimAudit.unsupported.map((c) => c.category).join(", ")} — appended the honest execution note`,
          {
            context: {
              round,
              model: lastServedModel,
              tool_calls: allToolCalls.length,
              categories: claimAudit.unsupported.map((c) => c.category).join(", "),
            },
          },
        );
      }
      const finalContent = claimAudit.notice
        ? `${rawFinalContent}\n\n${claimAudit.notice}`
        : rawFinalContent;
      // Use accumulated assistantParts (correct multi-round ordering) if
      // available, otherwise fall back to buildAssistantParts.
      const finalParts = assistantParts.length > 0
        ? assistantParts
        : buildAssistantParts(
            roundResult.thinking || undefined,
            roundResult.reasoning || undefined,
            allToolCalls,
            finalContent,
            roundResult.textBeforeTools,
          );
      // BACKFILL ROUND END TIMES (PRD §12/§15): round N ended when round N+1
      // started; the LAST round ends now. Each round's elapsed = its own
      // end − its own start, so completed panels show frozen, independent
      // durations after a refresh.
      const turnEndTime = Date.now();
      for (const p of finalParts) {
        if (p.round !== undefined && p.roundEndedAt === undefined) {
          const nextRoundStart = roundStartTimes[p.round + 1];
          p.roundEndedAt = nextRoundStart ?? turnEndTime;
        }
      }
      // Persist the final assistant message. CHECKPOINT UPSERT (PRD
      // §6/§32): write the SAME stable id the per-round checkpoints used,
      // so a turn interrupted mid-stream (tab closed / refreshed) never
      // produces a second assistant row for the same execution — the final
      // save simply settles the existing checkpoint.
      const savedMessage = await conversationService.saveAgentCheckpoint(
        conversationId,
        opts.userId,
        assistantMessageId,
        {
          parentId: userMessageRowId,
          role: "assistant",
          content: finalContent,
          thinking: roundResult.thinking || undefined,
          reasoning: roundResult.reasoning || undefined,
          parts: finalParts,
          toolCalls: allToolCalls,
          modelName: lastServedModel,
          isStreaming: false,
          generation: generationSummary(false),
        },
      );
      // END-OF-TASK REGISTRY CLEANUP (PRD §12): any execution still
      // in flight for this task settles honestly as cancelled —
      // an interrupted task never leaves phantom running records.
      executionRegistry.cancelInFlight(generationId);
      emit({
        type: "final_result",
        data: { output: finalContent, tool_events: allToolCalls },
        timestamp: nowISO(),
      });
      emit({
        type: "message_saved",
        data: { message_id: savedMessage.id },
        timestamp: nowISO(),
      });
      emit({ type: "complete", timestamp: nowISO() });
      turnActive = false;
      return {
        conversationId,
        assistantMessageId: savedMessage.id,
        content: roundResult.content,
        thinking: roundResult.thinking,
        reasoning: roundResult.reasoning,
        toolCalls: allToolCalls,
        usage: lastUsage,
        stopReason: roundResult.aborted ? "aborted" : loopStopped ? "loop_detected" : "complete",
      };
    }

    sawToolActivity = true;

    // REPETITION LOOP GUARD — hard stop (see the guard note at the top):
    // FIVE identical full rounds (or SIX identical narrations with tool
    // calls still shuffling) means the one-time nudge below was ignored.
    // The duplicate calls of THIS round are NOT executed (executing an
    // already-failed identical call one more time cannot make progress) —
    // the turn ends honestly with the notice instead of looping to the
    // round ceiling.
    if (roundRepeats >= 5 || narrationRepeats >= 6) {
      // Drop THIS round's pre-emitted tool parts (phantom completed cards)
      // — only the rounds that really executed stay in the message.
      const finalParts = assistantParts.filter(
        (p) => !(p.type === "tool" && p.round === round),
      );
      finalParts.push({
        id: `p-loop-${Date.now()}-${round}`,
        type: "text",
        content: LOOP_STOP_NOTICE,
        round,
        roundStartedAt: roundStartTimes[round] ?? Date.now(),
      });
      const turnEndTime = Date.now();
      for (const p of finalParts) {
        if (p.round !== undefined && p.roundEndedAt === undefined) {
          const nextRoundStart = roundStartTimes[p.round + 1];
          p.roundEndedAt = nextRoundStart ?? turnEndTime;
        }
      }
      const loopRawContent = (roundResult.content || lastAssistantContent || "").trim();
      // Same evidence audit on the loop-stop exit — a stopped turn's
      // narration gets the same claim check as a final answer.
      const loopClaimAudit = auditExecutionClaims(
        loopRawContent,
        allToolCalls,
        buildClaimCorpus(messages, allToolCalls, opts.userMessage),
      );
      if (loopClaimAudit.notice) {
        logWarn(
          "agent",
          `Loop-stop response contained ${loopClaimAudit.unsupported.length} unsupported execution claim(s): ${loopClaimAudit.unsupported.map((c) => c.category).join(", ")} — appended the honest execution note`,
          {
            context: {
              round,
              model: lastServedModel,
              categories: loopClaimAudit.unsupported.map((c) => c.category).join(", "),
            },
          },
        );
      }
      const finalContent = `${loopRawContent}${loopClaimAudit.notice ? `\n\n${loopClaimAudit.notice}` : ""}\n\n${LOOP_STOP_NOTICE}`.trim();
      logWarn(
        "agent",
        `Repetition loop detected on round ${round} — ${roundRepeats} identical rounds / ${narrationRepeats} identical narrations; ending the turn with a notice (duplicate calls not re-executed)`,
        {
          context: {
            round,
            model: lastServedModel,
            round_repeats: roundRepeats,
            narration_repeats: narrationRepeats,
            tool_calls: allToolCalls.length,
          },
        },
      );
      const savedMessage = await conversationService.saveAgentCheckpoint(
        conversationId,
        opts.userId,
        assistantMessageId,
        {
          parentId: userMessageRowId,
          role: "assistant",
          content: finalContent,
          thinking: roundResult.thinking || lastAssistantThinking || undefined,
          reasoning: roundResult.reasoning || lastAssistantReasoning || undefined,
          parts: finalParts,
          toolCalls: allToolCalls,
          modelName: lastServedModel,
          isStreaming: false,
          generation: generationSummary(false),
        },
      );
      // END-OF-TASK REGISTRY CLEANUP (PRD §12): any execution still
      // in flight for this task settles honestly as cancelled —
      // an interrupted task never leaves phantom running records.
      executionRegistry.cancelInFlight(generationId);
      emit({
        type: "final_result",
        data: { output: finalContent, tool_events: allToolCalls },
        timestamp: nowISO(),
      });
      emit({
        type: "message_saved",
        data: { message_id: savedMessage.id },
        timestamp: nowISO(),
      });
      emit({ type: "complete", timestamp: nowISO() });
      turnActive = false;
      return {
        conversationId,
        assistantMessageId: savedMessage.id,
        content: finalContent,
        thinking: roundResult.thinking || lastAssistantThinking,
        reasoning: roundResult.reasoning || lastAssistantReasoning,
        toolCalls: allToolCalls,
        usage: lastUsage,
        stopReason: "loop_detected",
      };
    }

    // Tool calls requested — append the assistant turn to the message list.
    // STRICT-COMPAT (LLM HTTP 400 fix): reasoning_content is withheld by
    // default (strict validators reject unknown fields) and carried under
    // the JSON-invisible WIRE_REASONING symbol; DeepSeek-style providers get
    // it restored via the reasoningReplay self-healing.
    // Tool call arguments are truncated before sending them back.
    const assistantWire: ChatCompletionMessage = {
      role: "assistant",
      content: roundResult.content || "",
      tool_calls: roundResult.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          // WIRE SAFETY (PRD §1/§3): NEVER replay malformed/truncated
          // argument JSON back to the provider — the raw payload goes
          // through `wireSafeArguments` (repaired copy when possible,
          // valid `{}` when not). Replaying the raw truncated string is
          // what made the gateway fail every subsequent round with
          // "JSON error injected into SSE stream".
          arguments: tc.malformed
            ? wireSafeArguments(tc.rawArgs)
            : safeStringifyArgs(truncateToolArgs(tc.name, tc.args)),
        },
      })),
    };
    carryReasoning(assistantWire, roundResult.reasoning);
    if (reasoningReplay.enabled && roundResult.reasoning) {
      assistantWire.reasoning_content = roundResult.reasoning;
    }
    messages.push(assistantWire);

    // Execute ALL tools in parallel — every `tool_call` event is emitted
    // instantly (so the UI renders all cards simultaneously), then every
    // handler runs concurrently. CRITICAL: each tool's `tool_result` is
    // emitted AS IT FINISHES (via per-promise .then()), NOT after all tools
    // complete. Previously `await Promise.all(...)` blocked until ALL tools
    // finished before emitting ANY result — making tools feel queued even
    // though they ran concurrently internally. Now a fast tool completes and
    // shows its result immediately while a slow tool is still running.
    emit({ type: "call_tools_start", timestamp: nowISO() });

    // ANTI-HALLUCINATION NORMALIZATION (user report 2026-10-19): models
    // sometimes emit dotted tool names ("media_generation.operation",
    // "manage_skill.list"), namespace prefixes ("functions.web_search") or
    // pure guesses. Normalize every call BEFORE dispatch: a correctable
    // name is rewritten to the REAL tool (+ action/operation argument) and
    // actually EXECUTES; the tool_call event carries the corrected name so
    // the UI card shows what really ran.
    const toolCorrections = new Map<string, NormalizedToolCall>();
    for (const tc of roundResult.toolCalls) {
      const nc = normalizeToolCall(tc.name, tc.args, (n) => getTool(n));
      if (nc.correctedFrom) {
        toolCorrections.set(tc.id, nc);
        logWarn("agent", `Corrected hallucinated tool name: ${nc.correctionNote}`, {
          context: { tool: nc.name, called_as: nc.correctedFrom, tool_call_id: tc.id },
        });
      }
    }

    // 1) Emit every `tool_call` event up front so cards render together.
    for (const tc of roundResult.toolCalls) {
      const nc = toolCorrections.get(tc.id);
      const emitName = nc?.name ?? tc.name;
      const emitArgs = nc?.args ?? tc.args;
      const toolDef = getTool(emitName);
      emit({
        type: "tool_call",
        data: {
          tool_name: emitName,
          args: emitArgs,
          tool_call_id: tc.id,
          // Corrected-name note (surfaced on the card / logs).
          ...(nc?.correctedFrom
            ? { __corrected: `Corrected '${nc.correctedFrom}' → '${nc.name}'${nc.correctionNote ? ` — ${nc.correctionNote}` : ""}` }
            : {}),
          // Surface unknown-tool errors immediately so the card shows the
          // failure state without waiting for the parallel batch.
          ...(toolDef ? {} : { __error: `Tool '${tc.name}' is not registered` }),
        },
        timestamp: nowISO(),
      });
    }

    // 2) Kick off every handler in parallel. Each promise resolves to a
    //    normalized result record. We attach a `.then()` to each promise that
    //    emits the `tool_result` + pushes to messages/allToolCalls AS SOON AS
    //    that tool finishes — no waiting for siblings. Then we `await
    //    Promise.all` only to know when ALL are done before looping back for
    //    the next LLM round (the API needs all tool results before the next
    //    message). This way: tools run concurrently, results appear as each
    //    finishes, and the next LLM round starts as soon as the slowest tool
    //    completes.
    const resultPromises = roundResult.toolCalls.map(
      async (tc): Promise<void> => {
        // Corrected (de-hallucinated) name/args — falls back to the call
        // as-issued when no correction applied.
        const nc = toolCorrections.get(tc.id);
        const execName = nc?.name ?? tc.name;
        const execArgs = nc?.args ?? tc.args;
        const toolDef = getTool(execName);

        // MALFORMED ARGUMENTS (PRD §1/§3): a tool call whose streamed
        // argument JSON was invalid AND unrepairable is NEVER executed.
        // It resolves to a structured tool result (MALFORMED_TOOL_ARGUMENTS)
        // through the NORMAL tool-result protocol — a tool failure stays a
        // tool result; it never escalates into a provider error/retry. The
        // model sees the structured error and can re-issue a valid call.
        if (tc.malformed && Object.keys(tc.args).length === 0) {
          const malformedResult = {
            error: {
              code: "MALFORMED_TOOL_ARGUMENTS",
              message:
                "The tool call arguments arrived truncated or malformed and could not be parsed. " +
                "Re-issue the complete tool call with valid JSON arguments.",
              raw: tc.rawArgs && tc.rawArgs.length > 500 ? `${tc.rawArgs.slice(0, 500)}…` : tc.rawArgs,
            },
          };
          const fullResultStr = JSON.stringify(malformedResult);
          for (const part of assistantParts) {
            if (part.type === "tool" && part.toolCall && part.toolCall.id === tc.id) {
              part.toolCall.result = malformedResult;
              part.toolCall.status = "error";
            }
          }
          emit({
            type: "tool_result",
            data: { tool_call_id: tc.id, content: fullResultStr },
            timestamp: nowISO(),
          });
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: fullResultStr,
          });
          allToolCalls.push({
            id: tc.id,
            name: tc.name,
            args: tc.args,
            result: malformedResult,
            status: "error",
          });
          logWarn("agent", `Tool '${tc.name}' called with malformed arguments — returned structured error (not executed)`, {
            context: { tool: tc.name, tool_call_id: tc.id, raw_len: tc.rawArgs?.length ?? 0 },
          });
          return;
        }

        // CENTRALIZED EXECUTION REGISTRY CLAIM (PRD §12.1–§12.5): claim the
        // execution BEFORE dispatch. A completed id replays its recorded
        // result (never re-executes — lost result delivery never causes a
        // blind re-run); a running id never double-dispatches (the model
        // still receives a result through the normal protocol); a
        // cancelled/timed_out id may revive when its task resumes.
        if (executedToolCallIds.has(tc.id)) {
          // ID RE-ISSUED within the same turn (id-reusing gateways re-issue
          // "call_0_0" in later rounds). This used to early-return WITHOUT
          // a tool result message — the replayed assistant message kept its
          // tool_calls entry, so the NEXT request violated the OpenAI
          // protocol (tool_calls without a matching tool message →
          // provider 400, then the strict-gateway ladder stripped tools).
          // The registry claim below now decides: a completed record →
          // replayed result; a running record → wait + surface; a
          // cancelled record → revive and actually execute.
          logWarn("agent", `Tool call ${tc.name} (${tc.id}) re-issued this turn — registry decides replay vs re-execute`, {
            context: { tool: tc.name, tool_call_id: tc.id },
          });
        }
        executedToolCallIds.add(tc.id);
        // Corrected (de-hallucinated) args, resolved BEFORE the claim so
        // the registry's arguments hash matches what actually executes.
        const effectiveArgs = execArgs;
        const claim = executionRegistry.claimExecution({
          toolCallId: tc.id,
          taskId: generationId,
          toolName: execName,
          args: effectiveArgs,
          sessionId: conversationId,
          parentTaskId: null,
        });
        if (!claim.ok && claim.reason === "already_completed") {
          // §12.1/§12.4: the recorded result replays to the model — the
          // call does NOT execute a second time.
          const recorded = claim.record;
          const replayStr =
            typeof recorded.result === "string"
              ? recorded.result
              : JSON.stringify(recorded.result ?? { ok: true });
          logWarn("agent", `Tool call ${execName} (${tc.id}) already completed (state: ${recorded.state}) — replaying the recorded result instead of re-executing`, {
            context: { tool: execName, tool_call_id: tc.id },
          });
          emit({
            type: "tool_result",
            data: {
              tool_call_id: tc.id,
              content: replayStr,
              status: recorded.state === "failed" ? "error" : "completed",
            },
            timestamp: nowISO(),
          });
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: replayStr,
          });
          allToolCalls.push({
            id: tc.id,
            name: execName,
            args: effectiveArgs,
            result: recorded.result,
            status: recorded.state === "failed" ? "error" : "completed",
          });
          return;
        }
        if (!claim.ok && claim.reason === "already_running") {
          // §12.2: an in-flight call never dispatches again — wait for the
          // existing execution and surface its result when it lands.
          const settled = await executionRegistry.waitForResult(tc.id);
          const resultStr =
            settled && settled.result !== undefined
              ? typeof settled.result === "string"
                ? settled.result
                : JSON.stringify(settled.result)
              : JSON.stringify({
                  error: { code: "EXECUTION_IN_FLIGHT", message: "This tool call is already executing; its result will arrive when it completes." },
                });
          emit({
            type: "tool_result",
            data: {
              tool_call_id: tc.id,
              content: resultStr,
              status: settled && settled.state === "failed" ? "error" : "completed",
            },
            timestamp: nowISO(),
          });
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: resultStr,
          });
          return;
        }

        if (!toolDef) {
          // ANTI-HALLUCINATION (user report 2026-10-19): a bare "not
          // registered" made the model retry variations of the invented
          // name, wasting whole rounds. The corrective payload lists the
          // closest REAL tools (+ an exact how-to-call example when the
          // name matches an action/operation value) so the model
          // self-corrects in ONE round.
          const corrective = unknownToolResult(tc.name, listTools());
          const fullResultStr = JSON.stringify(corrective);
          // Registry: the claimed execution settles honestly as failed
          // (PRD §9 — only an actual result establishes completion).
          executionRegistry.settleExecution(tc.id, "failed", corrective);
          // Backfill the error onto the persisted part (see the persistence
          // fix in the success path below for rationale).
          for (const part of assistantParts) {
            if (part.type === "tool" && part.toolCall && part.toolCall.id === tc.id) {
              part.toolCall.result = corrective;
              part.toolCall.status = "error";
            }
          }
          emit({
            type: "tool_result",
            data: { tool_call_id: tc.id, content: fullResultStr, status: "error" },
            timestamp: nowISO(),
          });
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: fullResultStr,
          });
          allToolCalls.push({
            id: tc.id,
            name: execName,
            args: execArgs,
            result: corrective,
            status: "error",
          });
          logWarn("agent", `Tool '${tc.name}' is not registered — returned corrective result with suggestions`, {
            context: { tool: tc.name, tool_call_id: tc.id },
          });
          return;
        }

        // ── UNIVERSAL ASK-BEFORE-EXECUTE GATE (PRD "Universal Ask User Field
        // for All Tools", 2026-12-23) ────────────────────────────────────
        // ask_user:true on THIS call OR the user's ask-before-execute mode
        // active (/askbeforeexec or a natural-language request) → suspend
        // execution and render the interactive argument-editor card. The
        // user edits/approves (or cancels); the APPROVED, ask_user-stripped
        // arguments flow into EVERYTHING below (permission gate, handler,
        // cards, history). A cancelled/invalid review settles honestly as a
        // failed call — the handler NEVER runs. Runs BEFORE the permission
        // gate so the user's edits are what gets permission-checked.
        const askGate = await maybeAskUserGate({
          toolName: execName,
          args: effectiveArgs,
          toolCallId: tc.id,
          conversationId,
          emit,
          signal,
          schema: toolDef.parameters as Record<string, unknown> | undefined,
          description: toolDef.description,
          source: "chat",
        });
        if (askGate.verdict !== "allowed") {
          const askResult = askGate.reason;
          const askStatus: ToolCall["status"] = "error";
          // Registry: a cancelled/invalid review never executed — settle
          // honestly (failed), never "completed" (PRD §9 parity).
          executionRegistry.settleExecution(tc.id, "failed", askResult);
          // Same persistence backfill the other error paths use.
          for (const part of assistantParts) {
            if (part.type === "tool" && part.toolCall && part.toolCall.id === tc.id) {
              part.toolCall.result = askResult;
              part.toolCall.status = askStatus;
              if (nc?.correctedFrom) part.toolCall.name = execName;
            }
          }
          emit({
            type: "tool_result",
            data: { tool_call_id: tc.id, content: askResult, status: "error" },
            timestamp: nowISO(),
          });
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: askResult,
          });
          allToolCalls.push({
            id: tc.id,
            name: execName,
            args: execArgs,
            result: askResult,
            status: askStatus,
          });
          logWarn("agent", `Tool '${execName}' ended at the ask-user gate (${askGate.verdict}) — returned the review outcome as the tool result (not executed)`, {
            context: { tool: execName, tool_call_id: tc.id },
          });
          return;
        }
        // The APPROVED (possibly user-edited) arguments — always ask_user-free.
        const finalArgs = askGate.args;
        if (askGate.confirmId) {
          // Reviewed: refresh the card with the approved arguments (the
          // timeline normalizer updates the existing part in place) and
          // return it to the running state.
          emit({
            type: "tool_call",
            data: {
              tool_name: execName,
              args: finalArgs,
              tool_call_id: tc.id,
              status: "running",
            },
            timestamp: nowISO(),
          });
        }

        // ── HITL APPROVAL GATE (Task 2-d / PRD §8.2 + §13) ───────────────
        // Resolve the effective permission (global policy + the
        // conversation's project rules) BEFORE the handler runs. denied →
        // corrective tool result, never executes; approval_required → an
        // ApprovalRequest row + `approval_request` WSEvent + waiting card,
        // then a real WAIT for the browser's decision (params-hash verified
        // on approve). allowed → fall through to the normal execution path.
        const gate = await maybeGateToolCall({
          toolName: execName,
          // The USER-APPROVED arguments (possibly edited at the ask gate) —
          // the permission check sees exactly what will execute.
          args: finalArgs,
          toolCallId: tc.id,
          conversationId,
          emit,
          signal,
          source: "chat",
        });
        if (gate.verdict !== "allowed") {
          const gateResult: string =
            gate.verdict === "denied" ? gate.reason : gate.result;
          const gateStatus: ToolCall["status"] =
            gate.verdict === "denied" ? "error" : gate.status;
          // Registry: a denied / un-resolved gate call never executed —
          // settle honestly (failed), never "completed" (PRD §9).
          executionRegistry.settleExecution(tc.id, "failed", gateResult);
          // Same persistence backfill the other error paths use (see the
          // PERSISTENCE FIX comment in the success path below).
          for (const part of assistantParts) {
            if (part.type === "tool" && part.toolCall && part.toolCall.id === tc.id) {
              part.toolCall.result = gateResult;
              part.toolCall.status = gateStatus;
              if (nc?.correctedFrom) part.toolCall.name = execName;
            }
          }
          emit({
            type: "tool_result",
            data: { tool_call_id: tc.id, content: gateResult, status: gateStatus === "error" ? "error" : "completed" },
            timestamp: nowISO(),
          });
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: gateResult,
          });
          allToolCalls.push({
            id: tc.id,
            name: execName,
            args: finalArgs,
            result: gateResult,
            status: gateStatus,
          });
          logWarn("agent", `Tool '${execName}' blocked by the approval gate — returned ${gate.verdict === "denied" ? "permission-denied" : "approval-resolution"} result (not executed)`, {
            context: { tool: execName, tool_call_id: tc.id },
          });
          return;
        }
        const gateApprovalId = gate.approvalId;

        // Build the per-call tool context. We inject an `onToolOutput`
        // callback that streams stdout/stderr chunks back to the UI in real
        // time as `tool_output` WSEvents. Tools that don't stream simply
        // never call it.
        const streamingToolCtx: ToolContext = {
          ...toolCtxForList,
          onToolOutput: (toolCallId: string, output: string, type: "stdout" | "stderr" | "prompt") => {
            // The e2b_exec tools pass an empty toolCallId (they don't know
            // it at construction time) — substitute the real one from this
            // turn.
            const id = toolCallId || tc.id;
            emit({
              type: "tool_output",
              data: {
                tool_call_id: id,
                content: output,
                type,
              },
              timestamp: nowISO(),
            });
          },
        };

        // Execute — with SKIP-WAIT support. The handler promise races a
        // user-triggered skip; when the skip wins, the round continues with
        // a placeholder tool result and the REAL handler keeps running —
        // its late result replaces the placeholder in the message history,
        // updates the UI card in place (a normal tool_result event), and
        // re-checkpoints while the turn is still active.
        const execHandler = async (): Promise<{
          result: unknown;
          status: ToolCall["status"];
        }> => {
          try {
            const r = await toolDef.handler(finalArgs, streamingToolCtx);
            return { result: r, status: "completed" };
          } catch (err) {
            return {
              result: { error: err instanceof Error ? err.message : String(err) },
              status: "error",
            };
          }
        };

        const skipRace = conversationId
          ? getSkipWaitRace(conversationId, tc.id)
          : null;

        let outcome: { result: unknown; status: ToolCall["status"] };
        if (skipRace) {
          const handlerPromise = execHandler();
          const first = await Promise.race([
            handlerPromise.then((o) => ({ kind: "done" as const, o })),
            skipRace.then(() => ({ kind: "skip" as const })),
          ]);
          if (first.kind === "skip") {
            streamingToolCtx.onToolOutput?.(
              "",
              "⏳ Continued in background — the result will land here when it completes.",
              "stdout",
            );
            outcome = {
              result: {
                ok: true,
                status: "backgrounded",
                note:
                  "The user chose to continue while this tool runs in the background. " +
                  "Proceed with other work now — the tool's real result will replace this " +
                  "placeholder in the conversation as soon as it completes.",
                // Marks this envelope as a UI placeholder — the REGISTRY must
                // NOT be settled with it (a replayed claim would otherwise
                // receive the placeholder as the authoritative result; if the
                // tab closes before the real handler lands, "completed with a
                // placeholder" would be permanent).
                __backgroundPlaceholder: true,
              },
              status: "completed",
            };
            // Late-result injection (fire-and-forget; the race promise is
            // already settled so this closure runs detached).
            void handlerPromise.then((real) => {
              // Registry: the real outcome lands when the background run
              // finishes (§12.4 — the recorded result survives delivery
              // failures and replays instead of re-executing).
              executionRegistry.settleExecution(
                tc.id,
                real.status === "error" ? "failed" : "completed",
                real.result,
              );
              for (const part of assistantParts) {
                if (part.type === "tool" && part.toolCall && part.toolCall.id === tc.id) {
                  part.toolCall.result = real.result;
                  part.toolCall.status = real.status;
                  // Corrected (de-hallucinated) name — the card shows the
                  // tool that actually ran.
                  if (nc?.correctedFrom) part.toolCall.name = execName;
                }
              }
              const realResultStr =
                typeof real.result === "string" ? real.result : JSON.stringify(real.result);
              const realContent = truncateResult(tc.name, realResultStr);
              // REPLACE the placeholder tool message in place — exactly one
              // tool message per tool_call_id keeps the wire format valid.
              const midx = messages.findIndex(
                (m) => m.role === "tool" && m.tool_call_id === tc.id,
              );
              if (midx >= 0) {
                messages[midx] = {
                  role: "tool",
                  tool_call_id: tc.id,
                  name: tc.name,
                  content: realContent,
                } as (typeof messages)[number];
              } else {
                messages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  name: tc.name,
                  content: realContent,
                } as (typeof messages)[number]);
              }
              const entry = {
                id: tc.id,
                name: execName,
                args: finalArgs,
                result: real.result,
                status: real.status,
              };
              const aidx = allToolCalls.findIndex((c) => c.id === tc.id);
              if (aidx >= 0) allToolCalls[aidx] = entry;
              else allToolCalls.push(entry);
              emit({
                type: "tool_result",
                data: {
                  tool_call_id: tc.id,
                  content: realResultStr,
                  status: real.status === "error" ? "error" : "completed",
                },
                timestamp: nowISO(),
              });
              clearSkipWait(conversationId, tc.id);
              if (turnActive) {
                void conversationService
                  .saveAgentCheckpoint(conversationId, opts.userId, assistantMessageId, {
                    parentId: userMessageRowId,
                    content: lastAssistantContent || "",
                    thinking: lastAssistantThinking || undefined,
                    reasoning: lastAssistantReasoning || undefined,
                    parts: assistantParts,
                    toolCalls: allToolCalls,
                    modelName: lastServedModel,
                    isStreaming: true,
                  })
                  .catch(() => {
                    /* non-fatal — the next checkpoint or final save retries */
                  });
              }
            });
          } else {
            outcome = first.o;
          }
        } else {
          outcome = await execHandler();
        }
        const { result, status } = outcome;

        // REGISTRY SETTLEMENT (PRD §12): the outcome of an OWNED execution
        // is recorded with its real state — only this settles "completed"
        // (dispatch alone never does, §9). The recorded result also serves
        // §12.4: if result delivery to the model fails later, the replay
        // path re-sends it instead of re-executing the tool.
        // EXCEPTION: the skip-wait PLACEHOLDER never settles the registry —
        // the late handler below settles with the REAL result; if the tab
        // dies before it lands, the end-of-turn cancelInFlight settles the
        // record honestly as cancelled instead of freezing the placeholder
        // as the authoritative "completed" result.
        const isBackgroundPlaceholder =
          !!(result && typeof result === "object" && (result as Record<string, unknown>).__backgroundPlaceholder === true);
        if (!isBackgroundPlaceholder) {
          executionRegistry.settleExecution(
            tc.id,
            status === "error" ? "failed" : "completed",
            result,
          );
        }

        // APPROVAL OUTCOME (PRD §13.6 — record the outcome): when this call
        // passed the gate via an APPROVAL, mark the approval row
        // completed/failed with an honest summary (best-effort).
        if (gateApprovalId) {
          void recordApprovalOutcome(gateApprovalId, result, status === "error");
        }

        // PERSISTENCE FIX (PRD §3/§26 — "Web Search UI persistence" /
        // "UI Rendering Architecture"): the tool PART pushed into
        // `assistantParts` was created WITHOUT a result (it is emitted before
        // execution so the card renders immediately). The live UI receives
        // the result through the `tool_result` EVENT — but the event only
        // updates the in-memory chat store. Unless the result is ALSO
        // backfilled onto the part here, the persisted `parts` array carries
        // `toolCall.result === undefined`, and after a refresh every tool
        // card (web search included) renders as an empty rectangle.
        for (const part of assistantParts) {
          if (part.type === "tool" && part.toolCall && part.toolCall.id === tc.id) {
            part.toolCall.result = result;
            part.toolCall.status = status;
            // Corrected (de-hallucinated) name — the card shows the tool
            // that actually ran.
            if (nc?.correctedFrom) part.toolCall.name = execName;
          }
        }

        // Emit result IMMEDIATELY — no waiting for sibling tools.
        const fullResultStr =
          typeof result === "string" ? result : JSON.stringify(result);
        const resultStr = truncateResult(tc.name, fullResultStr);
        emit({
          type: "tool_result",
          data: {
            tool_call_id: tc.id,
            content: fullResultStr,
            status: status === "error" ? "error" : "completed",
          },
          timestamp: nowISO(),
        });
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.name,
          content: resultStr,
        });
        allToolCalls.push({
          id: tc.id,
          name: execName,
          args: finalArgs,
          result,
          status,
        });
      },
    );

    // Wait for ALL tools to finish before looping back for the next LLM round.
    // The API requires all tool results in the message history before the
    // next message. But each tool's result was already emitted above as it
    // completed — so the UI shows results progressively.
    await Promise.all(resultPromises);

    // NO-PROGRESS LOOP DETECTION (PRD §13): inspect the registry's REAL
    // execution history for the thresholds — 3 consecutive identical calls,
    // 4 consecutive executions without meaningful progress, 3 identical
    // failed retries. This is DETECTION, not suppression: the calls already
    // ran (legitimate iteration is never blocked), and the agent receives
    // the relevant history so it can change approach instead of repeating.
    // The verdict rides the same one-time nudge slot as the round-signature
    // guard below — whichever trips first wins; the model is told once.
    if (!loopNudged) {
      const loopVerdict = detectNoProgressLoop(
        executionRegistry.taskHistory(generationId),
      );
      if (loopVerdict.tripped && loopVerdict.historyNote) {
        loopNudged = true;
        logWarn(
          "agent",
          `No-progress loop detected on round ${round} (${loopVerdict.reason}) — injecting the history-context nudge`,
          {
            context: {
              round,
              model: lastServedModel,
              reason: String(loopVerdict.reason),
              run_length: loopVerdict.run.length,
            },
          },
        );
        messages.push({ role: "system", content: loopVerdict.historyNote });
        emit({
          type: "rate_limited",
          data: {
            retryAfterMs: 1_000,
            attempt: 1,
            reason: "no-progress loop detected — the agent was given its execution history and told to change approach",
          },
          timestamp: nowISO(),
        });
      }
    }

    // REPETITION LOOP GUARD — the one-time corrective nudge: three identical
    // full rounds (or four identical narrations) means the model is stuck in
    // a groove. Tell it ONCE, right after this round's tool results, so the
    // next round either changes approach or wraps up. If the nudge is
    // ignored, the hard stop above ends the turn.
    if (!loopNudged && (roundRepeats >= 3 || narrationRepeats >= 4)) {
      loopNudged = true;
      logWarn(
        "agent",
        `Repetition detected on round ${round} (${roundRepeats} identical rounds / ${narrationRepeats} identical narrations) — injecting a corrective nudge`,
        {
          context: {
            round,
            model: lastServedModel,
            round_repeats: roundRepeats,
            narration_repeats: narrationRepeats,
            tool_calls: allToolCalls.length,
          },
        },
      );
      messages.push({ role: "system", content: LOOP_NUDGE_MESSAGE });
      emit({
        type: "rate_limited",
        data: {
          retryAfterMs: 1_000,
          attempt: 1,
          reason: "repetition detected — the agent was told to change its approach",
        },
        timestamp: nowISO(),
      });
    }

    // ROUND-BOUNDARY CHECKPOINT (PRD §6/§32 — background execution
    // resilience): persist everything accumulated so far under the turn's
    // STABLE message id. If the tab is closed / refreshed mid-turn, the
    // reload shows every completed round (reasoning, tool calls, results)
    // instead of losing the whole turn; the final save settles the same
    // row. Cheap upsert: only runs once per ROUND, not per delta.
    try {
      await conversationService.saveAgentCheckpoint(
        conversationId,
        opts.userId,
        assistantMessageId,
        {
          parentId: userMessageRowId,
          content: lastAssistantContent || roundResult.textBeforeTools || "",
          thinking: lastAssistantThinking || undefined,
          reasoning: lastAssistantReasoning || undefined,
          parts: assistantParts,
          toolCalls: allToolCalls,
          modelName: lastServedModel,
          isStreaming: true,
        },
      );
    } catch {
      // Non-fatal — the next checkpoint or the final save retries.
    }

    // Loop back for the next round.
  }

  // HARD SAFETY CEILING (Persistent Execution PRD §3/§13): the ONLY way
  // the loop itself runs out — every other exit is an explicit return
  // (verified completion, user abort, or a surfaced provider blocker).
  // This is an operator-visible diagnostic, never a fake completion: the
  // saved message says the task was HALTED by the safety ceiling, and the
  // error event tells the user how to resume from the persisted checkpoint.
  const ceilingMsg =
    "Safety ceiling reached (" + ROUND_HARD_CEILING + " rounds) — the turn was halted to protect resources. This is NOT a completed task; nothing was lost. Send a follow-up message and the agent resumes from the persisted checkpoint.";
  logWarn("agent", `Safety ceiling reached (${ROUND_HARD_CEILING} rounds) — halting to protect resources (NOT a completed task)`, {
    context: { model: lastServedModel, rounds: ROUND_HARD_CEILING, tool_calls: allToolCalls.length },
  });
  emit({ type: "error", data: { message: ceilingMsg }, timestamp: nowISO() });
  const savedMessage = await conversationService.saveAgentCheckpoint(
    conversationId,
    opts.userId,
    assistantMessageId,
    {
      parentId: userMessageRowId,
      role: "assistant",
      content:
        lastAssistantContent ||
        `(safety ceiling of ${ROUND_HARD_CEILING} rounds reached — the task was halted, not completed; send a follow-up to resume)`,
      thinking: lastAssistantThinking || undefined,
      reasoning: lastAssistantReasoning || undefined,
      parts: buildAssistantParts(
        lastAssistantThinking || undefined,
        lastAssistantReasoning || undefined,
        allToolCalls,
        lastAssistantContent ||
          `(safety ceiling of ${ROUND_HARD_CEILING} rounds reached — the task was halted, not completed; send a follow-up to resume)`,
        lastAssistantTextBeforeTools,
      ),
      toolCalls: allToolCalls,
      modelName: lastServedModel,
      isStreaming: false,
      generation: generationSummary(true),
    },
  );
  // END-OF-TASK REGISTRY CLEANUP (PRD §12): any execution still
  // in flight for this task settles honestly as cancelled —
  // an interrupted task never leaves phantom running records.
  executionRegistry.cancelInFlight(generationId);
  emit({
    type: "final_result",
    data: { output: lastAssistantContent, tool_events: allToolCalls },
    timestamp: nowISO(),
  });
  emit({
    type: "message_saved",
    data: { message_id: savedMessage.id },
    timestamp: nowISO(),
  });
  emit({ type: "complete", timestamp: nowISO() });
  turnActive = false;
  return {
    conversationId,
    assistantMessageId: savedMessage.id,
    content: lastAssistantContent,
    thinking: lastAssistantThinking,
    reasoning: lastAssistantReasoning,
    toolCalls: allToolCalls,
    usage: lastUsage,
    stopReason: "max_rounds",
  };
}

// ---------------------------------------------------------------------------
// Public helpers — exposed so the UI can dispatch ask_user responses back
// into the runtime via window events.
// ---------------------------------------------------------------------------

export function respondToAskUser(
  answers: Array<{ answer: string; skipped: boolean }>,
): void {
  window.dispatchEvent(
    new CustomEvent(ASK_USER_RESPONSE_EVENT, { detail: { answers } }),
  );
}

export { ASK_USER_RESPONSE_EVENT };