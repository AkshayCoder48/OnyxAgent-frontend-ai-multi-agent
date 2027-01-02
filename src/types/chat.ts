import type { GenUINode, GenUIBlockEdit } from "@/lib/genui/types";

export type MessageRole = "user" | "assistant" | "system";
/** Rating values for message feedback. */
export enum RatingValue {
  LIKE = 1,
  DISLIKE = -1,
}

export type UserRating = RatingValue.LIKE | RatingValue.DISLIKE | null;

export interface ChatMessageFile {
  id: string;
  filename: string;
  mime_type: string;
  /** "image" | "pdf" | "docx" | "text" — derived from MIME on upload. */
  file_type: string;
  /** Optional file size in bytes (not always present on legacy rows). */
  size?: number;
  /** Optional URL/path for rendering previews (image thumbnails, etc.). */
  url?: string;
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  timestamp: Date;
  toolCalls?: ToolCall[];
  isStreaming?: boolean;
  /** HYDRATION (the no-recap reattach): true while this message's state is
   *  being RECONSTRUCTED from the execution's replayed historical events —
   *  not newly generated activity. The typewriter renders pass-through (no
   *  word-fade cascade over history) while true; the processor flips it off
   *  at the live edge, after which new events stream normally. Transient,
   *  store-only — never persisted. */
  isHydrating?: boolean;
  /** Group ID for related messages in a multi-agent chain. */
  groupId?: string;
  /** IDs of attached files — kept for sending. Use ``files`` for rendering. */
  fileIds?: string[];
  /** Full file metadata for rendering attachments. */
  files?: ChatMessageFile[];
  /** Conversation ID for this message */
  conversationId?: string;
  /** True if message ID is a temporary nanoid, not yet replaced by server ID */
  isTemporaryId?: boolean;
  /** STABLE RENDER KEY (GenUI PRD §6/§14): the temporary id the message was
   *  created with. `message_saved` swaps the temp nanoid for the real DB id
   * at the end of a turn; keying the list on `renderKey ?? id` means that
   * swap no longer remounts the whole message subtree (which reloaded every
   * GenUI iframe once per turn at completion). Optional — legacy rows fall
   * back to `id`. */
  renderKey?: string;
  /** Current user's rating */
  user_rating?: UserRating;
  /** Aggregate rating counts */
  rating_count?: { likes: number; dislikes: number } | null;
  /** Reasoning trace from extended-thinking models. Rendered dimmed +
   *  collapsible above the final response. */
  thinking?: string;
  /** DeepSeek/Moonshot/g4f-style ``reasoning_content`` field. Rendered in a
   *  separate "Reasoning" block (visually similar to Thinking) so the user
   *  can distinguish OpenAI-native reasoning (``thinking``) from the
   *  non-standard ``reasoning_content`` field that some OpenAI-compatible
   *  providers stream. */
  reasoning?: string;
  /** Model that served this assistant message (persisted on the DB row as
   *  ``model_name``). Stamped live by the event processor from each round's
   *  ``model_request_start`` event — with the Auto Router the serving model
   *  can differ round to round, so this reflects the model that served the
   *  MOST RECENT round. */
  model_name?: string | null;
  /** Ordered timeline of the assistant turn: reasoning, text and tool
   *  calls in the exact order they occurred. Rendered in sequence so a
   *  multi-step turn (think → tools → text → think → tools → text) shows
   *  correctly. ``content``/``thinking``/``toolCalls`` are kept in sync as
   *  flat aggregates for copy/persist/rating. */
  parts?: MessagePart[];
  /** Parsed GenUI nodes (Generative UI) extracted from the message text.
   *  Populated by the agent runtime when the AI emits a
   *  ``<<<genui>>>...<<</genui>>>`` block. Persisted to Dexie so the rich
   *  components survive reloads. Rendered by ``GenUIBlock`` after the text. */
  genui?: GenUINode[];
  /** Manual GenUI source edits (View Code editor) — one entry per edited
   *  block, keyed by the block's ordinal in the message text. The edited
   *  JSON is ALSO rewritten into the message ``content`` (the single source
   *  of truth for rendering); this field keeps the recoverable original +
   *  version history. See lib/genui/edits.ts. */
  genui_edits?: GenUIBlockEdit[];
  /** GENERATION SUMMARY (the "Worked {time}" panel): stamped by the event
   *  processor the moment the turn settles — completed, failed, or stopped.
   *  Persisted with the message so reopening the chat shows the same
   *  "Worked 18s" collapse panel with the REAL streamed events inside
   *  (thinking, tool calls, intermediate text — in exact chronological
   *  order). Legacy rows without it derive timing from part stamps. */
  generation?: {
    /** Epoch ms when generation STARTED. */
    startedAt: number;
    /** Epoch ms when generation SETTLED (completed/failed/stopped). */
    completedAt: number;
    /** completedAt − startedAt, precomputed for display. */
    durationMs: number;
    /** True when the turn ended in an error (panel shows "· Failed"). */
    failed?: boolean;
    /** True when the user stopped the generation mid-flight. */
    stopped?: boolean;
  };
  /** Background-execution summary (See Raw / task preview) — present on
   *  messages landed from an E2B execution. */
  execSummary?: ExecSummary | null;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result?: unknown;
  /** Execution states (PRD Part E §9 — every execution has a REAL status):
   *  pending (queued) · running · awaiting_approval (HITL gate) ·
   *  completed (an actual result arrived — dispatch alone never completes
   *  a call) · error (failed) · cancelled (the task was interrupted before
   *  the call finished) · timed_out · retrying (PRD 3: a FAILED operation
   *  being re-attempted — the card shows a retry indicator while the new
   *  attempt runs). */
  status:
    | "pending"
    | "running"
    | "awaiting_approval"
    | "completed"
    | "error"
    | "cancelled"
    | "timed_out"
    | "retrying";
  /**
   * Live stdout/stderr chunks streamed from the tool while it's still
   * running. Populated by `tool_output` WSEvents. The UI's
   * `RunningToolPanel` renders this in real time; once the tool completes,
   * `result` takes over (the final structured payload).
   */
  streamingOutput?: string;
  /** Live stderr chunks, streamed separately so the UI can color them. */
  streamingError?: string;
  /** Epoch ms when the call STARTED (event `ts` when available — the runner
   *  clock in background mode) — drives the live elapsed timer. */
  startedAt?: number;
  /** Epoch ms when the call SETTLED (completed/error) — drives the settled
   *  "2.4s" duration badge next to the status mark. */
  endedAt?: number;
}

export type MessagePartType = "thinking" | "text" | "tool" | "reasoning" | "compaction";

/** LEGACY COMPACTION ENTRY (the retired automatic feature): the
 *  persistent timeline entry for one historical compaction cycle. The
 *  automatic system was REMOVED (user directive 2026-12-29 — context
 *  management is now the composer meter + manual Compress button); this
 *  part type + its renderer stay so rows persisted during the feature's
 *  life keep rendering. Rendered as a dedicated activity card inside the
 *  ActivityBar timeline. */
export interface CompactionPartData {
  /** Stable compaction identifier (ties the started/completed events). */
  id: string;
  status: "running" | "completed" | "error";
  /** Measured context tokens when the threshold triggered. */
  tokensBefore: number;
  /** Measured tokens after the swap (completed only). */
  tokensAfter?: number;
  /** The threshold that triggered (model-aware). */
  threshold?: number;
  /** The model that performed the compaction (the turn's selected model). */
  model?: string;
  /** Failure copy (error only). */
  error?: string;
  /** When the agent resumed (completed only). */
  resumedAt?: number;
}

/** One ordered segment of an assistant turn. */
export interface MessagePart {
  id: string;
  type: MessagePartType;
  /** Text for "thinking"/"text" parts. */
  content?: string;
  /** Tool invocation for "tool" parts. */
  toolCall?: ToolCall;
  /** Compaction cycle for "compaction" parts (PRD 128K compaction). */
  compaction?: CompactionPartData;
  /** 1-based agent round this part belongs to (multi-round turns).
   *  Parts from different rounds NEVER merge into one reasoning panel —
   *  each round renders its own panel with its own timing. */
  round?: number;
  /** Epoch ms when the round started (stamped on the first part of a round). */
  roundStartedAt?: number;
  /** Epoch ms when the round ended (stamped when the next round starts or
   *  the turn completes). Frozen thereafter — completed round timing stays. */
  roundEndedAt?: number;
  /** Epoch ms when THIS part's thinking/reasoning stream STOPPED — stamped
   *  the moment the first text delta or tool call arrives after reasoning,
   *  or when the LLM round completes. The reasoning panel flips from
   *  "Thinking…" to "Thought for Ns" and auto-collapses IMMEDIATELY at this
   *  point — it does NOT wait for the whole round/turn to finish. */
  reasoningEndedAt?: number;
}

/** TASK PREVIEW — what a background execution actually did (See Raw PRD §5):
 *  derived at landing from the execution's OWN recorded state (events +
 *  result + meta — never fabricated). Rendered as the compact card under
 *  the landed assistant message; "See Raw" opens the operation inspector. */
export interface ExecSummary {
  execId: string;
  sandboxId: string;
  state: string;
  startedAt: number;
  durationMs: number;
  rounds: number;
  toolCount: number;
  /** Workspace-relative paths the execution created/edited (from recorded
   *  tool calls). Empty for purely conversational turns. */
  files: string[];
  error?: string | null;
}

export interface MapMarker {
  lat: number;
  lng: number;
  label: string;
  description?: string | null;
  color?: string | null;
}

export interface MapSpec {
  kind: "map";
  title: string;
  markers: MapMarker[];
  center?: [number, number] | null;
  zoom?: number | null;
}

export type ChartType = "line" | "bar" | "pie" | "area" | "scatter";

export interface ChartSeries {
  key: string;
  label?: string | null;
  color?: string | null;
}

export interface ChartStyle {
  palette?: string[] | null;
  grid?: boolean;
  legend?: boolean;
  x_label?: string | null;
  y_label?: string | null;
  stacked?: boolean;
}

/** Structured chart payload produced by the agent's `create_chart` tool. */
export interface ChartSpec {
  kind: "chart";
  chart_type: ChartType;
  title: string;
  data: Array<Record<string, unknown>>;
  x_key: string;
  series: ChartSeries[];
  style: ChartStyle;
}

export type WSEventType =
  | "approval_request"
  | "tool_confirm_request"
  | "project_update"
  | "user_prompt"
  | "user_prompt_processed"
  | "model_request_start"
  | "part_start"
  | "text_delta"
  | "thinking_delta"
  | "reasoning_delta"
  | "tool_call_delta"
  | "call_tools_start"
  | "tool_call"
  | "tool_result"
  | "tool_output"
  | "round_retry"
  | "final_result_start"
  | "final_result"
  | "complete"
  | "error"
  | "conversation_created"
  | "message_saved"
  | "tool_approval_required"
  | "ask_user"
  | "media_generation_confirm"
  | "todo_event"
  | "context_usage"
  | "context_compacted"
  // (AUTOMATIC CONTEXT COMPACTION REMOVED — user directive 2026-12-29: the
  //  context_compaction_* / agent_resumed WSEvents no longer exist. The
  //  persisted "compaction" MessagePart + its renderer stay so rows written
  //  during the retired feature's life keep rendering.)
  | "llm_started"
  | "llm_completed"
  | "rate_limited"
  | "execution_state";

export interface WSEvent {
  type: WSEventType;
  data?: unknown;
  timestamp?: string;
}

/**
 * Extract the `generation_id` from a WSEvent's `data` payload.
 *
 * Every event emitted by `runAgentTurn` carries a `generation_id` field inside
 * its `data` object. This ID is generated ONCE at the start of a turn and
 * remains stable for the entire multi-round lifetime of that turn. Consumers
 * (use-chat.ts) use it to discard stale events from a previous generation
 * that arrive after a stop/restart — without this, a delayed `message_saved`
 * from turn N-1 could corrupt the message ID of turn N.
 *
 * Events that don't carry a generation_id (e.g. legacy events, or events
 * emitted before the runtime mints one) return `null` — callers treat null
 * as "always accept" for backward compatibility.
 */
export function getGenerationId(event: WSEvent): string | null {
  if (!event.data || typeof event.data !== "object") return null;
  const gid = (event.data as { generation_id?: unknown }).generation_id;
  return typeof gid === "string" && gid.length > 0 ? gid : null;
}

/**
 * The GRANULAR execution-phase states the runtime broadcasts via
 * `execution_state` events (Unified Execution Flow PRD §4). The shared
 * state machine both sides understand — a model response ending is
 * NEVER confused with the whole agent task completing.
 */
export type ExecutionPhaseState =
  | "INITIALIZING"
  | "RUNNING"
  | "WAITING_FOR_TOOL"
  | "TOOL_RUNNING"
  | "PAUSED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

/** Extract a WSEvent's deduplication key (`data.event_id`). */
export function getEventId(event: WSEvent): string | null {
  if (!event.data || typeof event.data !== "object") return null;
  const id = (event.data as { event_id?: unknown }).event_id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export interface TextDeltaEvent {
  type: "text_delta";
  data: {
    delta: string;
  };
}

export interface ToolCallEvent {
  type: "tool_call";
  data: {
    tool_name: string;
    args: Record<string, unknown>;
  };
}

export interface ToolResultEvent {
  type: "tool_result";
  data: {
    tool_name: string;
    result: unknown;
  };
}

export interface FinalResultEvent {
  type: "final_result";
  data: {
    output: string;
    tool_events: ToolCall[];
  };
}

export interface ChatState {
  messages: ChatMessage[];
  isConnected: boolean;
  isProcessing: boolean;
}

export interface ActionRequest {
  id: string;
  tool_name: string;
  args: Record<string, unknown>;
}

export interface ReviewConfig {
  tool_name: string;
  /** Whether to allow editing the tool arguments */
  allow_edit?: boolean;
  /** Maximum time to wait for decision (seconds) */
  timeout?: number;
}

export interface PendingApproval {
  actionRequests: ActionRequest[];
  reviewConfigs: ReviewConfig[];
}

export type DecisionType = "approve" | "edit" | "reject";

export interface Decision {
  type: DecisionType;
  editedAction?: {
    id: string;
    tool_name: string;
    args: Record<string, unknown>;
  };
}

export interface ToolApprovalRequiredEvent {
  type: "tool_approval_required";
  data: {
    action_requests: ActionRequest[];
    review_configs: ReviewConfig[];
  };
}

export interface AskUserQuestion {
  question: string;
  options: string[];
  /** Whether the user may type a free-form answer instead of picking an option. */
  allowCustom: boolean;
}

export interface AskUserAnswer {
  answer: string;
  skipped: boolean;
}

export interface AskUserEvent {
  type: "ask_user";
  data: {
    questions: { question: string; options: string[]; allow_custom: boolean }[];
  };
}

/** Human-in-the-loop approval gate (PRD §13). Emitted by the execution
 *  layer when a tool call resolves to `approval_required`: the runtime
 *  creates an ApprovalRequest row (bound to the EXACT parameters via
 *  params_hash), emits this event, then WAITS for the user's decision
 *  (15-minute expiry). The UI renders an approval card from this payload;
 *  nothing executes until the decision arrives and the params still
 *  match. */
export interface ApprovalRequestEvent {
  type: "approval_request";
  data: {
    /** ApprovalRequest.id — the decision references this id. */
    approval_id: string;
    tool_name: string;
    /** Human label, e.g. "Delete file". */
    operation_type: string;
    operation_parameters: Record<string, unknown>;
    risk_note: string | null;
    expires_at: string | null;
  };
}

/** Universal ask-before-execute gate (PRD "Universal Ask User Field for All
 *  Tools"). Emitted by the execution layer when a tool call carries
 *  ask_user:true OR the user's ask-before-execute mode is active: the
 *  runtime suspends the call, emits this event, and WAITS for the user's
 *  decision on the interactive argument-editor card. The card answers with
 *  the (possibly edited) approved arguments or a cancellation. */
export interface ToolConfirmRequestEvent {
  type: "tool_confirm_request";
  data: {
    /** The confirm id the response references. */
    confirm_id: string;
    tool_call_id: string | null;
    tool_name: string;
    /** First sentence of the tool description (card subtitle). */
    description: string;
    /** The AI's original generated arguments (Reset target). */
    original_args: Record<string, unknown>;
    /** The tool's JSON schema — the editor derives inputs from it. */
    args_schema: Record<string, unknown> | null;
    /** "ai_flag" = the model set ask_user:true; "user_mode" = the user's
     *  ask-before-execute mode forced the review (no-bypass rule). */
    reason: "ai_flag" | "user_mode";
    source: "chat" | "subagent" | "bridge";
  };
}

/** Projects data layer — emitted when a project row changes (created /
 *  updated / deleted / archived) so project-aware surfaces (sidebar
 *  section, project chrome, history drawer) can refresh without polling. */
export interface ProjectUpdateEvent {
  type: "project_update";
  data: {
    project_id: string;
    kind: "created" | "updated" | "deleted" | "archived";
  };
}

/** media_generation tool ⇄ UI — the mandatory two-step generation
 *  confirmation (prompt preparation + final confirm). The TOOL waits on a
 *  window CustomEvent (pollinations:confirm-response) carrying the user's
 *  decision; nothing executes until the user confirms. */
export interface MediaGenerationConfirmEvent {
  type: "media_generation_confirm";
  data: import("@/lib/pollinations/types").ConfirmRequestPayload;
}

export type ResearchTodoStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface ResearchTodo {
  id: string;
  content: string;
  status: ResearchTodoStatus;
  active_form: string;
  parent_id: string | null;
  depends_on: string[];
}

export interface TodoEventFrame {
  type: "todo_event";
  data: {
    event_type: "created" | "updated" | "status_changed" | "completed" | "deleted";
    todo: ResearchTodo;
    previous: ResearchTodo | null;
    ts: string | null;
  };
}

// ---------------------------------------------------------------------------
// Agent Todo system (PRD "Agent Todo System") — stable IDs, 4 statuses,
// persisted per conversation, displayed via `show_todo` tool previews.
// ---------------------------------------------------------------------------

/** The four user-facing todo states (internal values). */
export type TodoStatus = "not_planned" | "in_progress" | "done" | "not_done";

export interface Todo {
  /** Stable short ID, e.g. `todo_8f42` — returned by creation, reused in
   *  later tool calls across rounds and refreshes. */
  id: string;
  title: string;
  description?: string;
  status: TodoStatus;
  createdAt: number;
  updatedAt: number;
}

/** Human labels for each status (never communicate status by color alone). */
export const TODO_STATUS_LABELS: Record<TodoStatus, string> = {
  not_planned: "Not planned",
  in_progress: "In progress",
  done: "Done",
  not_done: "Not done",
};

export interface ContextUsage {
  pct: number;
  current: number;
  max: number;
}
