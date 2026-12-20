import type { ChatMessage, ChatMessageFile, MessagePart, ToolCall } from "@/types";
import { parseUploadTags } from "@/lib/uploads/registry";

/**
 * Shape of a persisted message as returned by the backend (MessageRead).
 * Both the conversation history endpoint and the public demo endpoint return this.
 */
export interface RawToolCall {
  tool_call_id: string;
  tool_name: string;
  args: Record<string, unknown>;
  result?: unknown;
  status: string;
}

export interface RawMessage {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: string;
  tool_calls?: RawToolCall[] | null;
  user_rating?: number | null;
  rating_count?: { likes: number; dislikes: number } | null;
  files?: ChatMessageFile[] | null;
  /** OpenAI-native reasoning trace (extended-thinking models). */
  thinking?: string | null;
  /** DeepSeek/Moonshot-style ``reasoning_content`` field. */
  reasoning?: string | null;
  /** Persisted ordered timeline (assistant turns). */
  parts?: MessagePart[] | null;
  /** Persisted mid-stream flag — detached-lane working bubbles are saved
   *  with `is_streaming: true` and reloaded on every poll until the turn
   *  settles (read below to keep the live "working" state across refreshes). */
  is_streaming?: boolean;
  /** Execution summary stamped at settle (duration/failed/stopped) — the
   *  Activity Bar's "Worked 2m 34s" header. */
  generation?: ChatMessage["generation"];
  exec_summary?: import("@/types/chat").ExecSummary | null;
}

/**
 * Transform a persisted message into the live `ChatMessage` shape used by the chat UI.
 *
 * If the message has persisted `parts` (the new code path), use them directly —
 * this preserves the exact reasoning/thinking/tool/text ordering the user saw
 * live. Otherwise, reconstruct a timeline from `tool_calls` + `content` (the
 * old behavior) so messages saved before the parts-persistence change still
 * render correctly.
 *
 * TOOL RESULT REPAIR (PRD §3 — "Web Search UI persistence"): messages saved
 * before the result-backfill fix persisted tool parts WITHOUT
 * `toolCall.result` (the result only lived in the separate `tool_calls` rows
 * and in the live event stream). When such a legacy part is found, the result
 * is merged back in from the matching `tool_calls` row — so old conversations
 * reconstruct their rich tool cards (web search, charts, downloads…) exactly
 * instead of rendering as empty rectangles after a refresh.
 *
 * Used by both the authenticated chat (when loading a saved conversation) and
 * the public demo replay.
 */
export function conversationMessageToChatMessage(msg: RawMessage): ChatMessage {
  const isStreaming = (msg as { is_streaming?: boolean }).is_streaming === true;
  const msgTs = (() => {
    const t = new Date(msg.created_at).getTime();
    return Number.isFinite(t) && t > 0 ? t : Date.now();
  })();
  const isLiveToolStatus = (s: string | undefined) =>
    s === "pending" || s === "running" || s === "awaiting_approval";
  const normalizeSettledTool = (tc: ToolCall): ToolCall => {
    if (isStreaming || !isLiveToolStatus(tc.status)) return tc;
    return {
      ...tc,
      status: tc.result !== undefined ? "completed" : "error",
      result: tc.result !== undefined ? tc.result : "Interrupted before result",
      endedAt: tc.endedAt ?? tc.startedAt ?? msgTs,
    };
  };

  // Always derive flat toolCalls from msg.tool_calls — the chat UI uses
  // toolCalls for copy/rating/exports, independent of the parts timeline.
  const toolCalls: ToolCall[] | undefined = msg.tool_calls?.map((tc) =>
    normalizeSettledTool({
      id: tc.tool_call_id,
      name: tc.tool_name,
      args: tc.args,
      result: tc.result,
      status: (tc.status === "failed" ? "error" : tc.status) as ToolCall["status"],
    }),
  );

  // Result lookup by tool_call_id — used to repair legacy parts (see doc).
  const resultByToolId = new Map<string, { result: unknown; status: string }>();
  for (const tc of msg.tool_calls ?? []) {
    resultByToolId.set(tc.tool_call_id, {
      result: tc.result,
      status: tc.status === "failed" ? "error" : (tc.status ?? "completed"),
    });
  }

  // Use persisted parts if available; otherwise reconstruct from toolCalls +
  // content (legacy messages).
  let parts: MessagePart[] | undefined;
  if (Array.isArray(msg.parts) && msg.parts.length > 0) {
    parts = (msg.parts as MessagePart[]).map((p) => {
      if ((p.type === "thinking" || p.type === "reasoning") && !isStreaming && p.reasoningEndedAt === undefined) {
        return { ...p, reasoningEndedAt: p.roundStartedAt ?? msgTs };
      }
      if (p.type === "tool" && p.toolCall) {
        const row = p.toolCall.id ? resultByToolId.get(p.toolCall.id) : undefined;
        const repaired: ToolCall =
          p.toolCall.result === undefined && row
            ? {
                ...p.toolCall,
                result: row.result,
                status: (row.status === "error" ? "error" : (p.toolCall.status ?? "completed")) as ToolCall["status"],
              }
            : p.toolCall;
        return { ...p, toolCall: normalizeSettledTool(repaired) };
      }
      return p;
    });
    // Safety recovery: if parts missed tool parts that exist in toolCalls
    // (e.g. from a truncated checkpoint before landing), splice them in before
    // the trailing text part so tool cards are never invisible after refresh.
    if (msg.role === "assistant" && toolCalls && toolCalls.length > 0) {
      const partToolIds = new Set(
        parts
          .filter((p) => p.type === "tool" && p.toolCall?.id)
          .map((p) => p.toolCall!.id),
      );
      const missingTools = toolCalls.filter((tc) => tc.id && !partToolIds.has(tc.id));
      if (missingTools.length > 0) {
        const lastIdx = parts.length - 1;
        const hasTrailingText = lastIdx >= 0 && parts[lastIdx]?.type === "text";
        const recoveredParts: MessagePart[] = missingTools.map((tc) => ({
          id: `recovered-${tc.id}`,
          type: "tool" as const,
          toolCall: tc,
        }));
        parts = hasTrailingText
          ? [...parts.slice(0, lastIdx), ...recoveredParts, parts[lastIdx]!]
          : [...parts, ...recoveredParts];
      }
    }
  } else if (msg.role === "assistant") {
    parts = [
      ...(toolCalls ?? []).map((tc) => ({
        id: tc.id,
        type: "tool" as const,
        toolCall: tc,
      })),
      ...(msg.content
        ? [{ id: `${msg.id}-text`, type: "text" as const, content: msg.content }]
        : []),
    ];
  }

  const thinking = msg.thinking ?? undefined;
  const reasoning = msg.reasoning ?? undefined;

  // ATTACHMENT RECONSTRUCTION (File Persistence PRD §9): the registry join
  // (chat_files by message_id) is the primary path. When it comes up empty
  // (legacy rows / lost registry link), the structured hidden tags persisted
  // in the message content reconstruct the attachments — same renderer, and
  // the renderer strips the tags so the raw markup never surfaces.
  let files = Array.isArray(msg.files) ? msg.files : undefined;
  if ((!files || files.length === 0) && msg.role === "user") {
    const parsed = parseUploadTags(msg.content);
    if (parsed.length > 0) {
      files = parsed.map(
        (t): ChatMessageFile => ({
          id: t.fileId,
          filename: t.name,
          mime_type: t.mimeType,
          file_type: t.mimeType.startsWith("image/")
            ? "image"
            : t.mimeType === "application/pdf"
              ? "pdf"
              : "text",
          size: t.size,
        }),
      );
    }
  }

  return {
    id: msg.id,
    role: msg.role,
    content: msg.content,
    timestamp: new Date(msg.created_at),
    conversationId: msg.conversation_id,
    // INTERRUPTED-WORKING FLAG (background-execution PRD §3): the detached
    // working bubble is persisted with is_streaming=true and reloaded on
    // every poll; without this map every refreshed row looked SETTLED, so
    // the Like/Dislike/Copy action row rendered under "Onyx is working…"
    // while the turn was still running.
    isStreaming,
    // CHAT BRANCHES fork linkage (absent on legacy rows).
    toolCalls,
    parts,
    thinking,
    reasoning,
    user_rating: msg.user_rating ?? undefined,
    rating_count: msg.rating_count ?? undefined,
    files,
    fileIds: files?.map((f) => f.id),
    generation: msg.generation ?? undefined,
    execSummary: msg.exec_summary ?? null,
  };
}

export function conversationMessagesToChatMessages(msgs: RawMessage[]): ChatMessage[] {
  return msgs.map(conversationMessageToChatMessage);
}
