/**
 * COMPOSER CONTEXT PROJECTION — the math behind the context meter bar.
 *
 * The runtime (manual mode) sends EXACTLY the bounded recent window of the
 * conversation the user sees (HISTORY_WINDOW_MESSAGES) — no silent
 * compaction. This module projects the SAME request client-side so the
 * meter bar the user watches while typing can never disagree with what the
 * runtime actually sends:
 *
 *   used  = fixed (system + tools, measured from the last managed snapshot
 *           when the model matches, else a baseline estimate)
 *         + tokens(the bounded history window)
 *         + tokens(the composer's current draft, when asked)
 *   ratio = used / inputBudget(contextWindow of the SELECTED model)
 *
 * `manageContext` itself (mode:"manual", fixedTokensOverride) computes the
 * ratio — single source of truth for budget + thresholds + status labels.
 */
import {
  manageContext,
  HISTORY_WINDOW_MESSAGES,
  type ContextStatus,
} from "@/lib/agent/context/context-manager";
import type { ChatMessage } from "@/types";

/**
 * Fallback fixed weight (system prompt + tool schemas) when no managed
 * snapshot exists yet (fresh install / first turn): the measured Onyx
 * system+tools payload sits in the 9-12K token band; the baseline errs
 * low so a fresh meter never screams full before the first real snapshot
 * lands.
 */
export const FIXED_TOKENS_BASELINE = 8_500;

export interface ContextProjection {
  /** 0..1+ of the SELECTED model's input budget. */
  ratio: number;
  /** Integer percent for the label (ratio capped at 150 for display). */
  percent: number;
  status: ContextStatus;
  /** The context window (tokens) of the selected model. */
  contextWindow: number;
  /** inputBudget = contextWindow - reservedOutput - safety margin. */
  inputBudget: number;
  /** The fixed (system+tools) weight used in the projection. */
  fixedTokens: number;
  /** Estimated tokens of the projected history window. */
  historyTokens: number;
  /** True when the projection is >= 100% of the input budget — sending is
   *  blocked and the Compress button becomes the primary action. */
  full: boolean;
  /** True when NO compaction can fix it (the fixed system+tools weight
   *  alone crowds out this model's window) — the user needs a bigger
   *  model, not the Compress button. */
  unfixable: boolean;
  /** Human label of the resolved window ("128K", "unknown model · 32K
   *  safe-fallback"…) for the meter's tooltip. */
  modelLabel: string;
}

export interface ProjectContextUsageInput {
  /** The conversation's messages (any order — sorted by timestamp here). */
  messages: Pick<ChatMessage, "role" | "content" | "timestamp">[];
  /** The SELECTED model id (its context window is the budget). */
  model: string;
  /** Measured fixed weight from the last managed snapshot (systemTokens +
   *  toolsTokens) when it matches the model, else undefined → baseline. */
  fixedTokensOverride?: number;
  /** The composer's current draft — projected as the next user turn. */
  draftInput?: string;
}

/** Project the context usage of the NEXT request. Pure + cheap enough to
 *  run on every composer keystroke (token estimation is a regex count). */
export function projectContextUsage(input: ProjectContextUsageInput): ContextProjection {
  const history = [...input.messages]
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({ role: m.role, content: m.content ?? "" }))
    .filter((m) => m.content.trim().length > 0)
    .slice(-HISTORY_WINDOW_MESSAGES);

  const fixed = input.fixedTokensOverride ?? FIXED_TOKENS_BASELINE;
  const managed = manageContext({
    systemPrompt: "",
    tools: [],
    history,
    model: input.model,
    currentInput: input.draftInput?.trim() ? input.draftInput : null,
    fixedTokensOverride: fixed,
    mode: "manual",
  });

  const ratio = managed.usage.usagePercentage;
  return {
    ratio,
    percent: Math.min(Math.round(ratio * 100), 150),
    status: managed.usage.status,
    contextWindow: managed.usage.contextWindow,
    inputBudget: managed.usage.inputBudget,
    fixedTokens: fixed,
    historyTokens: managed.usage.historyTokens,
    full: ratio >= 1,
    unfixable: managed.usage.overflowUnfixable,
    modelLabel: managed.usage.modelLabel,
  };
}
