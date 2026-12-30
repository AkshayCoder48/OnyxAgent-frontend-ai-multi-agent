"use client";

/**
 * SUMMARIZE THIS CHAT (PRD 1, 2026-12-30) — one reliable provider call.
 *
 * The previous implementation failed with "failed to fetch" because it did
 * NOT use the app's provider stack: the browser cannot call most AI
 * provider endpoints directly (CORS). This module reuses EXACTLY the same
 * request path as the agent runtime itself:
 *
 *   1. resolve the CURRENTLY SELECTED provider + model (the same chain
 *      use-chat's buildTurnOptions uses — never a hardcoded summary model),
 *   2. decrypt its API key through the same service,
 *   3. POST through the app's own stateless `/api/chat-proxy` (the same
 *      CORS-free relay every agent turn uses, `x-target-url` header),
 *   4. read the (non-streaming) completion.
 *
 * If the chat itself can talk to the provider, so can this.
 */

import type { ChatMessage } from "@/types";
import type { AIProviderRow } from "@/lib/db";
import { chatCompletionsUrl } from "@/lib/agent/provider-resolution";

export interface SummarizeChatInput {
  /** The conversation's messages (any order — they are replayed in order). */
  messages: ChatMessage[];
  /** The app's configured providers (useProviders rows). */
  providers: AIProviderRow[];
  /** The selected provider id (chat store), when any. */
  selectedProviderId: string | null | undefined;
  /** The selected model id (chat store), when any. */
  selectedModel: string | null | undefined;
}

/** Build the transcript the summarizer sees: user/assistant text only
 *  (tool calls, thinking and attachment tags are noise for a summary). */
function buildTranscript(messages: ChatMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = (m.content ?? "").trim();
    if (!text) continue;
    // Strip the hidden upload tags — never part of a summary.
    const clean = text.replace(/<user_uploaded_file[^>]*\/>/g, "").trim();
    if (!clean) continue;
    lines.push(`${m.role === "user" ? "User" : "Assistant"}: ${clean.slice(0, 4000)}`);
  }
  return lines.join("\n\n");
}

/**
 * Summarize the conversation with the currently selected provider.
 * Returns the summary text. Throws an Error with a plain-language message
 * (never a raw "failed to fetch") when no provider exists or the call
 * fails.
 */
export async function summarizeChat({
  messages,
  providers,
  selectedProviderId,
  selectedModel,
}: SummarizeChatInput): Promise<string> {
  const transcript = buildTranscript(messages);
  if (!transcript.trim()) {
    throw new Error("There is nothing to summarize yet — the chat is empty.");
  }

  if (!providers || providers.length === 0) {
    throw new Error(
      "No AI provider is configured. Add one in Settings → Config, then try again.",
    );
  }

  // ── provider resolution — the SAME chain the send path uses ─────────
  const { aiProviderService } = await import("@/lib/services");
  const { resolveProviderForModel } = await import("@/lib/agent/provider-resolution");

  const byId =
    selectedProviderId != null ? providers.find((p) => p.id === selectedProviderId) : undefined;
  const selected =
    (selectedModel
      ? resolveProviderForModel(providers, selectedModel)
      : undefined) ??
    byId ??
    providers.find((p) => p.is_active) ??
    providers[0]!;

  const apiKey = await aiProviderService.getDecryptedApiKey(selected.id);
  let model = selectedModel ?? "";
  if (model && !(selected.models ?? []).includes(model)) {
    model = selected.models?.[0] ?? model;
  }
  if (!model) model = selected.models?.[0] ?? "";

  const targetUrl = chatCompletionsUrl(selected.base_url, selected.no_prefix);

  // ── the request — the SAME relay every agent turn uses ──────────────
  const body = {
    model,
    stream: false,
    messages: [
      {
        role: "system",
        content:
          "You are a summarization assistant. Summarize the conversation below for the user: the key asks, what was done or decided, open threads and next steps. Be concise (at most ~250 words), use short markdown sections or bullets, and never invent details that are not in the conversation.",
      },
      {
        role: "user",
        content: `Summarize this conversation:\n\n${transcript.slice(0, 60000)}`,
      },
    ],
  };

  let response: Response;
  try {
    response = await fetch(`/api/chat-proxy?url=${encodeURIComponent(targetUrl)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-target-url": targetUrl,
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      cache: "no-store",
    });
  } catch (err) {
    // The relay is the app's OWN route — a failure here is the network
    // itself. Give the honest, actionable version.
    throw new Error(
      `Could not reach the app's chat proxy. Check your connection and try again. (${
        err instanceof Error ? err.message : "network error"
      })`,
    );
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `The provider rejected the request (${response.status}) — check the API key for ${selected.name} in Settings → Config.`,
      );
    }
    throw new Error(
      `Summarization failed (${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  const json = (await response.json().catch(() => null)) as {
    choices?: Array<{ message?: { content?: string } }>;
    content?: string;
    error?: { message?: string } | string;
  } | null;

  const summary =
    json?.choices?.[0]?.message?.content?.trim() ??
    (typeof json?.content === "string" ? json.content.trim() : "") ??
    "";
  if (!summary) {
    const errMsg =
      typeof json?.error === "string"
        ? json.error
        : json?.error?.message ?? "the provider returned an empty response";
    throw new Error(`Summarization failed: ${errMsg}`);
  }
  return summary;
}
