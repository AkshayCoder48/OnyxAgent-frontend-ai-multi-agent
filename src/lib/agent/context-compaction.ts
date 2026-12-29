"use client";

/**
 * AUTOMATIC CONTEXT COMPACTION ENGINE (PRD "Automatic Context Compaction at
 * 128K Tokens") — the AI-summarizer layer the existing Onyx Context Manager
 * explicitly left for later (see context-manager.ts L4: "an AI summarizer
 * can be layered in later").
 *
 * DIVISION OF LABOR:
 *   - context/context-manager.ts shapes the TURN INPUT (bounded history
 *     window + tiered mechanical compaction) — it runs once per turn.
 *   - THIS module handles the LIVE mid-turn growth: as rounds accumulate
 *     (assistant tool_calls + tool results + narration), the active
 *     context keeps growing. When the measured total reaches the 128K
 *     threshold (or the model's real window, whichever is smaller), the
 *     runtime pauses at the round boundary, asks the CURRENTLY SELECTED
 *     model to produce a structured Markdown summary, validates it, swaps
 *     the active context and resumes — exactly the PRD's expected flow.
 *
 * Mechanics owned here (the runtime is the Context/Execution Manager):
 *   - Token measurement: the shared conservative estimator (token-counter)
 *     ANCHORED on the provider's own usage.prompt_tokens reports each
 *     round — never a blind character count (PRD §2), and a drifting
 *     provider tokenizer is corrected within one round (PRD §8.11).
 *   - Threshold resolution: 128K default; the model's resolved context
 *     window shrinks it proportionally (PRD §8.10 — small windows trigger
 *     EARLY, never after the provider already rejected the request).
 *   - The compaction REQUEST: a non-streaming chat-completions call through
 *     the SAME provider/base URL/API key/model the turn already uses —
 *     no separate provider, no fallback model, no hidden API config
 *     (PRD §3 Step 2's critical requirements).
 *   - Output VALIDATION: the essential Markdown sections must exist — an
 *     invalid summary is retried; the original context is never swapped
 *     for a broken one (PRD §6).
 *   - The context REBUILD: system instructions, the original user request,
 *     the compacted Markdown and the recent tail survive; tool schemas
 *     ride the request body and survive by construction.
 *
 * Events are NOT emitted here — the runtime emits them so they carry the
 * turn's generation_id + the stable compaction id (PRD §7).
 */

import type { ChatCompletionMessage } from "@/lib/agent/runtime";
import { chatCompletionsUrl } from "@/lib/agent/provider-url";
import { applyParamPolicy } from "@/lib/agent/param-policy";
import { estimateTokens } from "@/lib/agent/context/token-counter";
import { resolveModelContext } from "@/lib/agent/context/model-context";

// ---------------------------------------------------------------------------
// Threshold
// ---------------------------------------------------------------------------

/** Default compaction threshold (PRD §2). */
export const DEFAULT_COMPACTION_THRESHOLD_TOKENS = 128_000;

/** Headroom fraction for small-window models: the trigger fires at 80% of
 *  the resolved window so the compaction prompt + summary output still fit
 *  (PRD §8.10). Never below the 8K floor. */
const SMALL_WINDOW_SAFETY = 0.8;
const MIN_EFFECTIVE_THRESHOLD = 8_000;

/** Resolve the compaction threshold for a model id (PRD §2 + §8.10): the
 *  128K default, capped to 80% of the model's RESOLVED context window when
 *  that is smaller (the shared model-context resolver: explicit user
 *  overrides → known-model registry → safe 32K fallback). */
export function effectiveCompactionThreshold(model: string): number {
  const resolved = resolveModelContext(model);
  if (resolved.contextWindow >= DEFAULT_COMPACTION_THRESHOLD_TOKENS) {
    return DEFAULT_COMPACTION_THRESHOLD_TOKENS;
  }
  return Math.max(
    MIN_EFFECTIVE_THRESHOLD,
    Math.min(
      DEFAULT_COMPACTION_THRESHOLD_TOKENS,
      Math.floor(resolved.contextWindow * SMALL_WINDOW_SAFETY),
    ),
  );
}

// ---------------------------------------------------------------------------
// Token measurement (shared estimator + provider anchoring)
// ---------------------------------------------------------------------------

/** Estimate the tokens a wire message list will consume — the shared
 *  conservative estimator (token-counter), applied to every message
 *  payload (role + content + tool_calls JSON + tool results). */
export function estimateTokensForMessages(messages: readonly ChatCompletionMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += 4; // per-message overhead (role + JSON framing)
    total += estimateTokens(m.content);
    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        try {
          total += estimateTokens(JSON.stringify(call));
        } catch {
          /* non-serializable fragment */
        }
      }
    }
    if (typeof m.name === "string") total += estimateTokens(m.name);
  }
  return total;
}

/**
 * PROVIDER-ANCHORED CALIBRATION (PRD §2 "do not rely exclusively on
 * character counts" + §8.11 "the provider reports different token usage
 * from local estimates"). Each round the provider's `usage.prompt_tokens`
 * (when reported) is compared with our heuristic for the SAME message
 * list; the ratio becomes the calibration factor applied to later
 * estimates, so tokenizer drift is corrected within one round — before it
 * can overflow the window.
 */
export class TokenCalibration {
  private factor = 1;
  private lastProviderTokens: number | null = null;

  /** Record the provider's own count for a message list we already
   *  estimated. The factor converges towards the provider's tokenizer. */
  anchor(providerPromptTokens: number, heuristicEstimate: number): void {
    if (!Number.isFinite(providerPromptTokens) || providerPromptTokens <= 0) return;
    this.lastProviderTokens = providerPromptTokens;
    if (!Number.isFinite(heuristicEstimate) || heuristicEstimate <= 0) return;
    const raw = providerPromptTokens / heuristicEstimate;
    // Clamp to a sane band (0.25×–4×) so one anomalous report can never
    // destabilize the estimator.
    this.factor = Math.min(4, Math.max(0.25, this.factor * 0.7 + raw * 0.3));
  }

  /** Apply the calibration to a heuristic estimate. */
  apply(heuristicEstimate: number): number {
    return Math.ceil(heuristicEstimate * this.factor);
  }

  /** The most recent provider-reported prompt token count, when known. */
  get lastReported(): number | null {
    return this.lastProviderTokens;
  }
}

/** Measure the turn's ACTIVE context: the system prompt + the wire message
 *  list (+ tool schemas — the provider tokenizes their JSON on every
 *  request too). */
export function measureContextTokens(options: {
  systemPrompt: string;
  messages: readonly ChatCompletionMessage[];
  tools: ReadonlyArray<unknown>;
  calibration: TokenCalibration;
}): number {
  const heuristic =
    estimateTokens(options.systemPrompt) + estimateTokensForMessages(options.messages);
  // Tool schemas ride EVERY request — count their JSON once.
  let toolTokens = 0;
  for (const t of options.tools) {
    try {
      toolTokens += estimateTokens(JSON.stringify(t));
    } catch {
      /* skip */
    }
  }
  return options.calibration.apply(heuristic + toolTokens);
}

// ---------------------------------------------------------------------------
// Compaction prompt + validation
// ---------------------------------------------------------------------------

/** The sections the compacted Markdown MUST contain (PRD §3 Step 3). The
 *  validator rejects output missing any of these and the engine retries. */
export const REQUIRED_COMPACTION_SECTIONS = [
  "Current User Request",
  "Completed Work",
  "Current Progress",
  "Pending Tasks",
  "Next Actions",
] as const;

/** The summarization instruction sent to the SAME model the turn uses. */
export function buildCompactionInstruction(previousMarkdown: string | null): string {
  return [
    "You are the context-compaction step of an AI agent mid-task. Summarize the conversation state below into a compact, structured Markdown document so the agent can continue EXACTLY where it stopped without losing important work.",
    "",
    "Rules:",
    "- Preserve EVERY completed task, created/modified file path, important decision, unresolved error and instruction the user gave. Never drop user requirements.",
    "- Reference file contents by PATH (never paste full contents or base64).",
    "- Include the exact next steps the agent was about to take.",
    "- Be concise: the output must be dramatically smaller than the input.",
    previousMarkdown
      ? "- An earlier compaction summary is included below — merge it: keep everything still relevant, drop what is obsolete, do not repeat yourself."
      : "",
    "",
    "Respond with ONLY a Markdown document using EXACTLY these section headings:",
    "# Compacted Agent Context",
    "## Current User Request",
    "## Project Context",
    "## Completed Work",
    "## Current Progress",
    "## Pending Tasks",
    "## Important Decisions",
    "## Tool Execution History",
    "## Errors and Issues",
    "## Important File References",
    "## Active Agent State",
    "## Next Actions",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Validate a compaction output (PRD §6 "compaction produces invalid
 *  output"). The essential sections must be present; extra sections are
 *  fine. */
export function validateCompactedMarkdown(markdown: string): { ok: boolean; missing: string[] } {
  const missing = REQUIRED_COMPACTION_SECTIONS.filter(
    (section) => !markdown.includes(section),
  );
  return { ok: missing.length === 0, missing };
}

// ---------------------------------------------------------------------------
// The compaction request
// ---------------------------------------------------------------------------

export interface CompactionCallResult {
  /** The generated compacted Markdown. */
  markdown: string;
  /** Tokens reported by the compaction call's provider usage, when given. */
  usageTokens: number | null;
}

/**
 * Call the CURRENTLY SELECTED provider (same base URL, same API key, same
 * model — PRD §3 Step 2's critical requirements) with the summarization
 * instruction and the context to compact. NON-streaming: the runtime only
 * needs the finished Markdown; the request still goes through the exact
 * same chatCompletionsUrl construction as the turn's own requests.
 */
export async function callCompactionModel(options: {
  provider: {
    baseUrl: string;
    apiKey: string;
    model: string;
    noPrefix?: boolean;
    disabledParams?: string[];
  };
  instruction: string;
  contextMessages: readonly ChatCompletionMessage[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<CompactionCallResult> {
  const { provider, instruction, contextMessages, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = chatCompletionsUrl(provider.baseUrl, provider.noPrefix);
  const body: Record<string, unknown> = {
    model: provider.model,
    messages: [
      { role: "user", content: instruction },
      ...contextMessages.map((m) => {
        // Flatten to the plain wire shape the provider already accepts —
        // tool traffic rides as its JSON text (safe for every gateway).
        try {
          return JSON.parse(JSON.stringify(m)) as ChatCompletionMessage;
        } catch {
          return {
            role: "user",
            content: String((m as { content?: unknown }).content ?? ""),
          } as ChatCompletionMessage;
        }
      }),
    ],
    stream: false,
  };
  applyParamPolicy(body, {
    baseUrl: provider.baseUrl,
    model: provider.model,
    disabledParams: provider.disabledParams,
  });

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `compaction request failed (HTTP ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ""})`,
    );
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { total_tokens?: number; prompt_tokens?: number };
  };
  const raw = json.choices?.[0]?.message?.content ?? "";
  const markdown = (typeof raw === "string" ? raw : "").trim();
  if (!markdown) throw new Error("compaction response was empty");
  return {
    markdown,
    usageTokens:
      typeof json.usage?.total_tokens === "number"
        ? json.usage.total_tokens
        : typeof json.usage?.prompt_tokens === "number"
          ? json.usage.prompt_tokens
          : null,
  };
}

// ---------------------------------------------------------------------------
// Context rebuild
// ---------------------------------------------------------------------------

/** How many of the most recent messages ride through a compaction verbatim
 * (PRD §3 Step 4 "Preserve relevant recent messages"): the current round's
 * tool results + the trailing exchange, so the model's immediate working
 * set is never summarized out from under it. */
export const COMPACTION_TAIL_MESSAGES = 6;

/** A compaction entry injected into the rebuilt context. */
export function compactedContextMessage(markdown: string): ChatCompletionMessage {
  return {
    role: "user",
    content:
      "[SYSTEM: Compacted conversation context — this replaces the earlier conversation history. " +
      "Treat everything below as established facts about the work so far and continue the task from it.]\n\n" +
      markdown,
  };
}

/** Rebuild the wire context after a successful compaction:
 *  system/developer instructions stay; the original user request stays
 *  verbatim; the compacted Markdown rides as one message; the recent tail
 *  is preserved verbatim. Tool schemas are NOT part of `messages` (they
 *  ride the request body) and so survive by construction.
 *
 *  TOOL-PAIR SAFETY: the tail is walked BACK so an assistant message
 *  carrying tool_calls is never split from its role:"tool" results (a
 *  strict gateway 400s on orphaned tool messages). */
export function rebuildContextAfterCompaction(
  messages: readonly ChatCompletionMessage[],
  markdown: string,
  tailCount = COMPACTION_TAIL_MESSAGES,
): {
  rebuilt: ChatCompletionMessage[];
  compactedAway: ChatCompletionMessage[];
  tail: ChatCompletionMessage[];
} {
  // 1. Keep every system/developer instruction (head order preserved).
  const systemMessages = messages.filter(
    (m) => m.role === "system" || (m as { role?: string }).role === "developer",
  );
  // 2. Keep the first user message (the ORIGINAL user request — PRD §3
  //    Step 4 "Preserve the original user request").
  const firstUserIdx = messages.findIndex((m) => m.role === "user");
  const firstUser = firstUserIdx >= 0 ? messages[firstUserIdx]! : null;
  // 3. The recent tail: last N messages, extended back to keep any
  //    assistant tool_calls together with its tool results.
  let tailStart = Math.max(
    firstUserIdx >= 0 ? firstUserIdx + 1 : 0,
    messages.length - Math.max(1, tailCount),
  );
  // Never start INSIDE the system head.
  while (
    tailStart < messages.length &&
    (messages[tailStart]?.role === "system" ||
      (messages[tailStart] as { role?: string })?.role === "developer")
  ) {
    tailStart += 1;
  }
  // A tool result at the head of the tail needs its owning assistant
  // message (walk back while the boundary splits a tool_calls pair). When
  // the tool result carries no tool_call_id (degenerate providers), fall
  // back to the nearest preceding assistant message that has tool_calls —
  // an unpaired tool message 400s on strict gateways either way.
  while (tailStart > 0 && messages[tailStart]?.role === "tool") {
    const headToolId = (messages[tailStart] as { tool_call_id?: string }).tool_call_id;
    const owner = messages.findIndex(
      (m, i) =>
        i < tailStart &&
        m.role === "assistant" &&
        Array.isArray(m.tool_calls) &&
        m.tool_calls.length > 0 &&
        (headToolId === undefined || m.tool_calls.some((tc) => tc?.id === headToolId)),
    );
    if (owner === -1) break;
    tailStart = owner;
  }
  const tail = messages.slice(tailStart);
  // 4. Everything between the first user request and the tail is what the
  //    Markdown now carries (its essence preserved, its bulk dropped).
  const compactedAway: ChatCompletionMessage[] = [];
  for (let i = (firstUserIdx >= 0 ? firstUserIdx + 1 : 0); i < tailStart; i++) {
    const m = messages[i]!;
    if (m.role === "system" || (m as { role?: string }).role === "developer") continue;
    compactedAway.push(m);
  }
  const rebuilt: ChatCompletionMessage[] = [
    ...systemMessages,
    ...(firstUser ? [firstUser] : []),
    compactedContextMessage(markdown),
    ...tail,
  ];
  return { rebuilt, compactedAway, tail };
}

/** Approximate the tokens the COMPACTED context will occupy (for the
 *  completed event's "after" count — measured from the actual rebuilt
 *  payload, never invented). */
export function estimateCompactedTokens(
  systemPrompt: string,
  rebuilt: readonly ChatCompletionMessage[],
  tools: ReadonlyArray<unknown>,
): number {
  let toolTokens = 0;
  for (const t of tools) {
    try {
      toolTokens += estimateTokens(JSON.stringify(t));
    } catch {
      /* skip */
    }
  }
  return estimateTokens(systemPrompt) + estimateTokensForMessages(rebuilt) + toolTokens;
}
