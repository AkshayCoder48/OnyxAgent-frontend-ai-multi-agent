/**
 * "Summarize This Chat" — a MANUAL, on-demand, read-only summary of a
 * conversation (2026-12-30 user directive; replaces the removed automatic
 * compaction system).
 *
 * HARD GUARANTEES (PRD):
 *   1. Uses the CURRENTLY SELECTED provider / model / API key / Base URL —
 *      exactly the same resolution chain as a chat turn (model-first →
 *      selected provider id → first active provider → anonymous zero-config
 *      gateway). NO hard-coded summary model, ever.
 *   2. NEVER modifies the original conversation. This module only READS
 *      messages (conversationService.getMessages) and calls the provider.
 *      It performs zero writes to Dexie, the store, or the workspace.
 *   3. Oversized conversations are summarized in SEGMENTS: the transcript
 *      is chunked on message boundaries, each chunk is distilled to digest
 *      notes, and a final pass folds the notes into the one summary.
 *   4. The summary always renders the same eight sections.
 */

import {
  chatCompletionsUrl,
  listUsableProviders,
  resolveProviderForModel,
} from "@/lib/agent/provider-resolution";
import { kiloAnonProvider } from "@/lib/agent/kilo-anon";
import { aiProviderService, conversationService } from "@/lib/services";
import { useChatStore } from "@/stores/chat-store";
import type { ConversationMessage } from "@/types";

// ---------------------------------------------------------------------------
// The eight required sections (exact order, exact headings).
// ---------------------------------------------------------------------------

export const SUMMARIZE_SECTION_HEADINGS = [
  "Chat Overview",
  "What Has Been Built",
  "What Has Been Completed",
  "Current Work",
  "What Needs To Be Done",
  "Technical Details",
  "Important User Instructions",
  "Future Roadmap",
] as const;

const SECTION_SPEC = `Your summary MUST use exactly these eight Markdown sections, in this order, as "## " headings, with nothing before the first heading:

## Chat Overview
1-3 sentences: what this conversation is about, the overall arc, and where it stands now.

## What Has Been Built
All artifacts that exist as a RESULT of this chat: files created, features implemented, UI built, fixes landed. Name concrete files/components/commands when the transcript names them.

## What Has Been Completed
Finished, verified work — a checklist of done items with dates when the transcript gives them.

## Current Work
What is in progress or was the very last thing being worked on when the transcript ends.

## What Needs To Be Done
Open items: requested-but-unfinished tasks, known bugs, pending user decisions.

## Technical Details
Key technical facts a developer resuming this chat must know: stack, architecture decisions, APIs/endpoints, credentials setup, gotchas.

## Important User Instructions
Directives the user gave that must be respected going forward (quote or closely paraphrase them). If there are none, say "None recorded.".

## Future Roadmap
Suggested next steps beyond the explicit to-dos, clearly marked as suggestions.`;

// ---------------------------------------------------------------------------
// Tunables.
// ---------------------------------------------------------------------------

/** Rough chars-per-token heuristic (conservative for mixed EN/code). */
const CHARS_PER_TOKEN = 3.6;
/** Leave room for the response + safety margin inside the request. */
const REQUEST_BUDGET_TOKENS = 24_000;
/** Per-segment transcript size (chars) before segmented summarization. */
const SEGMENT_CHARS = REQUEST_BUDGET_TOKENS * CHARS_PER_TOKEN;
/** Cap per single message rendered into the transcript (older giant blobs). */
const PER_MESSAGE_CHAR_CAP = 12_000;
/** A message longer than this counts against the segment on its own. */
const HARD_MESSAGE_CHARS = 60_000;

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

export interface SummarizeProgressEvent {
  /** Human-readable stage label for the dialog's progress line. */
  stage: string;
  /** 0..1 overall progress when known. */
  fraction?: number;
}

export interface SummarizeChatInput {
  userId: string;
  conversationId: string;
  /** Conversation title — used for the header of the summary. */
  title: string;
  onProgress?: (event: SummarizeProgressEvent) => void;
  signal?: AbortSignal;
}

export interface SummarizeChatResult {
  /** Full Markdown summary — exactly the eight sections (plus a title). */
  summary: string;
  /** "Provider Name / model-id" — what actually produced the summary. */
  providerLabel: string;
  /** How many transcript segments were needed (1 = single pass). */
  segments: number;
  /** Whether the anonymous zero-config gateway was used. */
  anonymous: boolean;
}

// ---------------------------------------------------------------------------
// Provider resolution — MIRRORS the chat turn's chain (use-chat.ts).
// ---------------------------------------------------------------------------

interface ResolvedSummarizeProvider {
  chatUrl: string;
  apiKey: string;
  model: string;
  label: string;
  anonymous: boolean;
}

/**
 * Resolve the provider to summarize with: the SAME provider/model the user
 * selected for chatting (model-first resolution), falling back exactly like
 * a chat turn. Never hard-codes a summarizer model.
 */
export async function resolveSummarizeProvider(
  userId: string,
): Promise<ResolvedSummarizeProvider> {
  const providers = await listUsableProviders(userId);
  if (providers.length === 0) {
    const kilo = kiloAnonProvider();
    return {
      chatUrl: chatCompletionsUrl(kilo.baseUrl),
      apiKey: kilo.apiKey,
      model: kilo.model,
      label: "Kilo (free anonymous)",
      anonymous: true,
    };
  }
  const store = useChatStore.getState();
  const modelOverride = store.selectedModel ?? null;
  const providerOverrideId = store.selectedProviderId ?? null;

  const row =
    resolveProviderForModel(providers, modelOverride) ??
    (providerOverrideId != null
      ? providers.find((p) => p.id === providerOverrideId)
      : undefined) ??
    providers.find((p) => p.is_active) ??
    providers[0];
  if (!row) throw new Error("No AI provider available for summarizing this chat.");

  const apiKey = await aiProviderService.getDecryptedApiKey(row.id);
  let model = modelOverride && (row.models ?? []).includes(modelOverride) ? modelOverride : null;
  if (!model) model = row.models?.[0] ?? "";
  if (!model) throw new Error(`Provider "${row.name}" has no models configured.`);

  return {
    chatUrl: chatCompletionsUrl(row.base_url, row.no_prefix),
    apiKey: apiKey || "",
    model,
    label: `${row.name} / ${model}`,
    anonymous: false,
  };
}

// ---------------------------------------------------------------------------
// Transcript rendering.
// ---------------------------------------------------------------------------

/** Render the conversation into a plain text transcript for the model. */
export function renderTranscript(
  title: string,
  messages: ConversationMessage[],
): string {
  const lines: string[] = [`Conversation: ${title}`, ""];
  for (const m of messages) {
    if (m.role === "system") continue; // internal plumbing, not user-visible turns
    if (!m.content?.trim() && !(m.tool_calls?.length)) continue;
    const who = m.role === "user" ? "User" : "Onyx";
    let content = m.content ?? "";
    if (m.tool_calls?.length) {
      const toolLines = m.tool_calls
        .map((tc) => `[tool: ${tc.tool_name}${tc.status && tc.status !== "completed" ? ` (${tc.status})` : ""}]`)
        .join(" ");
      content = content ? `${content}\n${toolLines}` : toolLines;
    }
    if (content.length > PER_MESSAGE_CHAR_CAP) {
      const head = content.slice(0, PER_MESSAGE_CHAR_CAP / 2);
      const tail = content.slice(-PER_MESSAGE_CHAR_CAP / 4);
      content = `${head}\n…[message shortened for the summarizer — this is a display-only cut, the real conversation is untouched]…\n${tail}`;
    }
    lines.push(`### ${who}\n${content}\n`);
  }
  return lines.join("\n");
}

/** Split a transcript (kept as message blocks) into segment-capable chunks. */
export function segmentMessages(
  messages: ConversationMessage[],
  segmentChars: number,
): ConversationMessage[][] {
  const usable = messages.filter(
    (m) => m.role !== "system" && ((m.content?.trim().length ?? 0) > 0 || (m.tool_calls?.length ?? 0) > 0),
  );
  if (usable.length === 0) return [];
  const segments: ConversationMessage[][] = [];
  let current: ConversationMessage[] = [];
  let currentChars = 0;
  for (const m of usable) {
    const size = Math.min(m.content?.length ?? 0, HARD_MESSAGE_CHARS) + (m.tool_calls?.length ?? 0) * 40;
    if (currentChars + size > segmentChars && current.length > 0) {
      segments.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(m);
    currentChars += size;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

// ---------------------------------------------------------------------------
// The LLM call (non-streaming, plain fetch — same URL + key as chat turns).
// ---------------------------------------------------------------------------

async function callChatCompletion(
  provider: ResolvedSummarizeProvider,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
): Promise<string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  const res = await fetch(provider.chatUrl, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model: provider.model,
      stream: false,
      temperature: 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `The summary request failed (${res.status} ${res.statusText}).${errText ? ` Provider said: ${errText.slice(0, 300)}` : ""}`,
    );
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  const content = data.choices?.[0]?.message?.content ?? "";
  if (!content.trim()) throw new Error("The provider returned an empty summary.");
  return content;
}

// ---------------------------------------------------------------------------
// The public entry.
// ---------------------------------------------------------------------------

const FINAL_SYSTEM_PROMPT = `You are Onyx's conversation summarizer. You write precise, information-dense handoff summaries of a chat between a user and Onyx (an autonomous coding agent). Base every statement on the transcript provided — never invent files, features, dates, or results. When the transcript does not support a section, say so briefly instead of guessing. ${SECTION_SPEC}`;

const SEGMENT_SYSTEM_PROMPT = `You distill a SEGMENT of a longer conversation (user <-> Onyx agent) into dense factual notes. List: user requests (verbatim intents), what Onyx built/did (concrete files, tools, commands, results), decisions made, errors hit and their fixes, and anything unfinished in this segment. Be exhaustive but terse — bullet points, no prose padding. Base everything strictly on the transcript.`;

/**
 * Summarize one conversation. Read-only: never writes anything anywhere.
 */
export async function summarizeChat(
  input: SummarizeChatInput,
): Promise<SummarizeChatResult> {
  const { userId, conversationId, title, onProgress, signal } = input;
  onProgress?.({ stage: "Reading conversation…" });
  const messages = await conversationService.getMessages(conversationId, userId);
  const userTurns = messages.filter((m) => m.role === "user").length;
  if (messages.length === 0 || userTurns === 0) {
    throw new Error("This conversation has no messages to summarize yet.");
  }

  onProgress?.({ stage: "Resolving provider…" });
  const provider = await resolveSummarizeProvider(userId);

  const segments = segmentMessages(messages, SEGMENT_CHARS);
  if (segments.length === 0) {
    throw new Error("This conversation has no messages to summarize yet.");
  }

  let finalInput: string;
  let segmentCount = segments.length;
  if (segments.length === 1) {
    finalInput = renderTranscript(title, segments[0]!);
  } else {
    // SEGMENTED PASS: distill each segment, then fold the notes together.
    const notes: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      onProgress?.({
        stage: `Summarizing segment ${i + 1} of ${segments.length}…`,
        fraction: (i + 0.5) / segments.length,
      });
      const chunk = renderTranscript(title, segments[i]!);
      const note = await callChatCompletion(
        provider,
        SEGMENT_SYSTEM_PROMPT,
        `Conversation segment ${i + 1}/${segments.length} (title: "${title}"):\n\n${chunk}`,
        signal,
      );
      notes.push(`--- SEGMENT ${i + 1}/${segments.length} NOTES ---\n${note.trim()}`);
    }
    onProgress?.({ stage: "Combining segment notes…", fraction: 0.95 });
    finalInput = `The full conversation "${title}" was too long for one request, so it was distilled into the segment notes below (${segments.length} segments, chronological). Fold them into ONE coherent summary of the whole conversation.\n\n${notes.join("\n\n")}`;
  }

  onProgress?.({ stage: segments.length > 1 ? "Writing final summary…" : "Summarizing…", fraction: 0.97 });
  const summary = await callChatCompletion(provider, FINAL_SYSTEM_PROMPT, finalInput, signal);

  onProgress?.({ stage: "Done", fraction: 1 });
  return {
    summary: summary.trim(),
    providerLabel: provider.label,
    segments: segmentCount,
    anonymous: provider.anonymous,
  };
}
