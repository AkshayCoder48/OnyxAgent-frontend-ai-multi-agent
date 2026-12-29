"use client";

/**
 * DETACHED SANDBOX RUNS — the "close and resume" architecture (E2B lane).
 *
 * OnyxAgent is a frontend-only app: the foreground agent loop lives in the
 * browser tab, so closing the tab kills it. This module moves the
 * orchestration loop INTO the E2B sandbox:
 *
 *   send ──▶ /api/sandbox agent_start ──▶ detached python3 headless_runner.py
 *                                              │ (survives the app closing)
 *   return ──▶ agent_status + chat_history.json ──▶ synced assistant message
 *
 * The runner (see src/lib/e2b/headless-agent.ts) talks to the LLM gateway
 * directly from inside the sandbox, executes sandbox-native tools
 * (terminal / files / todos), and persists everything to
 * /home/user/chat_history.json + agent_status.json. This client library:
 *
 *   · builds the run config (seed messages from the conversation history),
 *   · starts / stops / polls the runner through the E2BClient,
 *   · ADOPTS a live run: polls to terminal and lands the finished work
 *     INTO the chat bubble in place (adoptDetachedRun) — used both by the
 *     live send path and by the reattach-on-return path in use-chat,
 *   · converts the sandbox history into a native assistant ChatMessage
 *     (tool parts + final text),
 *   · merges sandbox todos.json (agent + cron-scheduled todos) into the
 *     conversation's Dexie todo list.
 *
 * NOT-CUT-MID-RUN guarantees this lane rides on (server side, /api/sandbox):
 *   · agent_start resets the sandbox window to 24h (pause-on-timeout, not
 *     kill; the next connect auto-resumes),
 *   · pause + rotation guards skip sandboxes hosting a live runner,
 *   · the runner persists history + status after EVERY round.
 *
 * Durable state of record: the Dexie `detached_runs` table (survives reloads
 * and app restarts). The live UI mirror lives in `detached-run-store`.
 */

import { nanoid } from "nanoid";
import { CONVERSATION_WINDOW_SIZE } from "@/hooks/use-conversations";
import type { AgentStatusResponse, SandboxHistoryMessage } from "@/lib/workspace/client";
import { getE2BClient } from "@/lib/workspace/client";
import { CLOUDFLARE_CONNECTED_SENTINEL, getEffectiveE2BKey } from "@/lib/workspace/env-key";
import { getDB, type DetachedRunRow } from "@/lib/db";
import type { ChatMessage, MessagePart, ToolCall } from "@/types/chat";
import type { SandboxStreamEvent } from "@/lib/agent/sandbox-stream-events";
import {
  laneForProvider,
  laneFromRunConfig,
  type RunnerLane,
  type RunnerProvider,
} from "@/lib/agent/runner-provider";
import { clearDetachedActive, markDetachedActive } from "@/lib/agent/detached-active";
import { useDetachedRunStore } from "@/stores/detached-run-store";
import { notifyConversationsChanged } from "@/lib/chat-events";
import { logError, logInfo } from "@/lib/client-logger";
import {
  normalizeLifecycleState,
  persistExecutionRecord,
} from "@/lib/agent/execution-lifecycle";

// ---------------------------------------------------------------------------
// Run config (what gets written to /home/user/.onyx/agent/run.json)
// ---------------------------------------------------------------------------

export interface DetachedRunConfig {
  run_id: string;
  /** The RUNNER PROVIDER STAMP (the E2B Cloud Runner PRD): which
   *  architecture owns this execution — "cloudflare" (the workspace
   *  bridge) or "e2b" (the runner executes inside the E2B sandbox
   *  through /api/e2b/sandbox's own exec controller). Written ONCE at
   *  dispatch so the poll, the SSE bridge and every reattach resolve the
   *  SAME lane for this run, regardless of later mode switches. */
  runner_provider?: string;
  /** Task 41 (unified execution engine): per-execution isolation — when set,
   *  the runner executes inside .onyx/exec/<exec_id>/ (its own events/
   *  history/meta/result) through the unified controller. Concurrent runs
   *  in different chats no longer collide on the shared single-run files. */
  exec_id?: string;
  exec_type?: string;
  /** The owning user — the runner's meta carries it and the per-user
   *  concurrency cap counts by it (live-found: it was missing, making the
   *  per-user cap inert for the chat dispatch lane). */
  user_id?: string;
  conversation_id: string;
  prompt: string;
  /** Final chat-completions URL (baseUrl + /chat/completions — the caller
   *  resolves the provider's noPrefix rule, mirroring runtime.ts). */
  chat_url: string;
  api_key: string;
  model: string;
  /** Extra model ids the runner rotates to when the primary is unavailable
   *  (rung 0 of its retry ladder — e.g. the Kilo anon tier's concrete :free
   *  fallbacks when the virtual tier id rotates). */
  fallback_models?: string[];
  system_prompt: string;
  /** Seed = system + prior conversation + the NEW user message. The runner
   *  appends its own assistant/tool messages after these. */
  seed_messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature?: number | null;
  max_rounds?: number;
  /** The app's public origin — the runner's NATIVE web_search calls its
   *  /api/search proxy (the same engine the in-app tool uses), so web
   *  research works with no browser connected. */
  app_url?: string;
  /** Hugging Face token — enables the runner's NATIVE workspace snapshot
   *  tools (push_workspace / git_commit / retrieve_workspace / git_pull,
   * v20). Empty when the user has no HF token configured: those tools stay
   *  bridged to the open app session. */
  hf_token?: string;
  /** Optional explicit HF dataset repo id (Settings "Workspace repo"). */
  hf_repo?: string;
  /** Follow-up PRD (2026-12-24): the browser-vault E2B API key rides with
   *  the background job submission. The Worker drives the job's E2B
   *  sandbox with it — the E2B_API_KEY secret injected at provisioning is
   *  primary; this per-job copy keeps E2B execution alive even when the
   *  Worker lost its secret (independent recovery paths). */
  e2b_api_key?: string;
  /** Browser-registry tool defs exposed as BRIDGED tools (they execute in
   *  the user's open app session through the browser bridge). */
  bridge_tools?: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>;
  /** ASK-BEFORE-EXECUTE (PRD-A): the user's mode at dispatch time. True →
   *  the runner gates EVERY tool call (no-bypass rule); native handlers
   *  route through a browser confirm round-trip first. */
  ask_mode?: boolean;
}

/** Hard limits for the seed (bounded history so the run config stays light
 *  and every gateway accepts it). The runner re-sends exactly these
 *  messages each round. */
const SEED_MAX_MESSAGES = 30;
const SEED_MAX_MESSAGE_CHARS = 12_000;

/** Compress one history row into a plain-text seed entry. Assistant rows
 *  carrying tool calls are summarized (their tool results are too heavy and
 *  the runner cannot replay foreign tool_call ids anyway). */
export function buildSeedMessages(
  systemPrompt: string,
  history: Array<{ role: string; content: string }>,
  newPrompt: string,
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const seed: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
  if (systemPrompt.trim()) seed.push({ role: "system", content: systemPrompt });

  const recent = history
    .filter((m) => m.role === "user" || m.role === "assistant")
    .filter((m) => (m.content ?? "").trim().length > 0)
    .slice(-SEED_MAX_MESSAGES)
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: (m.content ?? "").slice(0, SEED_MAX_MESSAGE_CHARS),
    }));
  seed.push(...recent);
  seed.push({ role: "user", content: newPrompt.slice(0, SEED_MAX_MESSAGE_CHARS) });
  return seed;
}

// ---------------------------------------------------------------------------
// History → assistant ChatMessage conversion (the sync path)
// ---------------------------------------------------------------------------

/** Parse a tool-call arguments string safely. */
function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { raw };
  }
}

export interface ConvertedAssistantMessage {
  content: string;
  parts: MessagePart[];
  toolCalls: ToolCall[];
  failed: boolean;
  /** Concatenated chain-of-thought from thinking-model assistant turns —
   *  written to the row's thinking field so the existing thinking UI renders
   *  it ("not even showing full thinking" fix). */
  thinking: string;
}

/**
 * Convert the NEW slice of the sandbox chat history (everything after the
 * seed) into one native assistant message payload: one tool part per
 * executed tool call (with its result), then a final text part. Mirrors how
 * the foreground runtime builds parts, so the existing tool-call cards
 * render detached results identically.
 */
/** Normalize Unix timestamps (seconds or milliseconds) into epoch ms. */
export function normalizeTsMs(ts: unknown): number | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
}

/** Resolve honest run timing from real sandbox/event timestamps so reopening
 *  a chat hours later NEVER reports "Failed after 6h" / "Worked 2h" for a
 *  30-second run. */
export function resolveRunTiming(opts: {
  rowStartedAt: number;
  sandboxCompletedAt?: number | null;
  events?: Array<{ ts?: number } | null | undefined>;
  parts?: MessagePart[];
  now?: number;
}): { startedAt: number; completedAt: number; durationMs: number } {
  const now = opts.now ?? Date.now();
  let firstEventTs: number | null = null;
  let lastEventTs: number | null = null;
  for (const ev of opts.events ?? []) {
    const t = normalizeTsMs(ev?.ts);
    if (t === null) continue;
    if (firstEventTs === null || t < firstEventTs) firstEventTs = t;
    if (lastEventTs === null || t > lastEventTs) lastEventTs = t;
  }

  let firstPartTs: number | null = null;
  let lastPartTs: number | null = null;
  for (const p of opts.parts ?? []) {
    const candidates = [
      normalizeTsMs(p.roundStartedAt),
      normalizeTsMs(p.reasoningEndedAt),
      p.type === "tool" ? normalizeTsMs(p.toolCall?.startedAt) : null,
      p.type === "tool" ? normalizeTsMs(p.toolCall?.endedAt) : null,
    ];
    for (const t of candidates) {
      if (t === null) continue;
      if (firstPartTs === null || t < firstPartTs) firstPartTs = t;
      if (lastPartTs === null || t > lastPartTs) lastPartTs = t;
    }
  }

  const sandboxEnd = normalizeTsMs(opts.sandboxCompletedAt);
  const runnerEnd = sandboxEnd ?? lastEventTs ?? lastPartTs;
  const startedAt =
    firstEventTs !== null && runnerEnd !== null && runnerEnd >= firstEventTs
      ? firstEventTs
      : firstPartTs !== null && runnerEnd !== null && runnerEnd >= firstPartTs
        ? firstPartTs
        : opts.rowStartedAt;

  const completedAt =
    runnerEnd !== null && runnerEnd >= startedAt
      ? runnerEnd
      : Math.max(startedAt, now);

  return {
    startedAt,
    completedAt,
    durationMs: Math.max(0, completedAt - startedAt),
  };
}

export function convertHistoryToAssistantMessage(
  history: SandboxHistoryMessage[],
  fallbackTs?: number,
): ConvertedAssistantMessage {
  const parts: MessagePart[] = [];
  const toolCalls: ToolCall[] = [];
  let finalText = "";
  let sawFailure = false;
  let thinking = "";
  let round = 0;
  const stamp = normalizeTsMs(fallbackTs) ?? Date.now();

  for (const msg of history) {
    if (msg.role !== "assistant") continue;
    round += 1;
    const toolCallSpecs = msg.tool_calls ?? [];

    const reasoning = (msg.reasoning ?? "").trim();
    if (reasoning) {
      thinking += (thinking ? "\n\n" : "") + reasoning;
      parts.push({
        id: `part_${nanoid(8)}`,
        type: "thinking" as const,
        content: reasoning,
        round,
        roundStartedAt: stamp,
        reasoningEndedAt: stamp,
      });
    }

    const msgText = (msg.content ?? "").trim();

    if (toolCallSpecs.length > 0) {
      if (msgText) {
        parts.push({
          id: `part_${nanoid(8)}`,
          type: "text",
          content: msgText,
          round,
        });
      }
      finalText = "";
      for (const spec of toolCallSpecs) {
        const name = spec.function?.name ?? "unknown";
        const args = parseArgs(spec.function?.arguments);
        const result = findToolResult(history, spec.id);
        const isError = typeof result === "string" && result.startsWith("error:");
        if (isError) sawFailure = true;
        const toolCall: ToolCall = {
          id: spec.id || `call_${nanoid(8)}`,
          name,
          args,
          result,
          status: isError ? "error" : "completed",
          startedAt: stamp,
          endedAt: stamp,
        };
        toolCalls.push(toolCall);
        parts.push({
          id: `part_${nanoid(8)}`,
          type: "tool",
          toolCall,
        });
      }
    } else if (msgText) {
      finalText = msgText;
    }
  }

  if (finalText) {
    parts.push({
      id: `part_${nanoid(8)}`,
      type: "text",
      content: finalText,
    });
  }

  return {
    content: finalText,
    parts,
    toolCalls,
    failed: sawFailure,
    thinking,
  };
}

/** Find the tool-role message answering a tool_call id. */
function findToolResult(history: SandboxHistoryMessage[], toolCallId: string): string | undefined {
  const hit = history.find((m) => m.role === "tool" && m.tool_call_id === toolCallId);
  if (!hit) return undefined;
  return typeof hit.content === "string" ? hit.content : JSON.stringify(hit.content ?? "");
}

// ---------------------------------------------------------------------------
// Sandbox todos.json → conversation todo list (scheduled-task visibility)
// ---------------------------------------------------------------------------

interface SandboxTodo {
  id?: string;
  title?: string;
  description?: string;
  status?: string;
}

/** Map the sandbox runner's status vocabulary onto the app's Todo statuses. */
function mapTodoStatus(status: string | undefined): "not_planned" | "in_progress" | "done" | "not_done" {
  switch (status) {
    case "in_progress":
      return "in_progress";
    case "done":
      return "done";
    case "not_done":
      return "not_done";
    default:
      return "not_planned";
  }
}

/**
 * Merge the sandbox's todos.json into the conversation's Dexie todo list.
 * Only sandbox-managed ids (`sched-…` from cron scripts, `todo-…` from the
 * detached runner) are touched — foreground todos keep their own ids
 * (`todo_XXXX`, different format) and are never overwritten. New sandbox
 * todos are appended; known ones are refreshed in place.
 */
export async function mergeSandboxTodosIntoConversation(
  conversationId: string,
  sandboxTodos: unknown,
): Promise<number> {
  if (!Array.isArray(sandboxTodos) || sandboxTodos.length === 0) return 0;
  const { restoreTodos, persistTodos } = await import("@/lib/tools/todos");
  const existing = await restoreTodos(conversationId);
  const byId = new Map(existing.map((t) => [t.id, t]));
  let changed = 0;

  for (const raw of sandboxTodos as SandboxTodo[]) {
    const id = typeof raw?.id === "string" ? raw.id : null;
    const title = typeof raw?.title === "string" ? raw.title : null;
    if (!id || !title) continue;
    // Only sandbox-managed namespaces (cron scripts use `sched-<ts>`, the
    // detached runner's manage_todo uses `todo-<ts>`).
    if (!id.startsWith("sched-") && !id.startsWith("todo-")) continue;
    const now = Date.now();
    const mapped = {
      id,
      title,
      description: typeof raw.description === "string" ? raw.description : undefined,
      status: mapTodoStatus(raw.status),
      createdAt: now,
      updatedAt: now,
    };
    const cur = byId.get(id);
    if (!cur) {
      byId.set(id, { ...mapped, createdAt: now, updatedAt: now });
      changed++;
    } else if (
      cur.title !== mapped.title ||
      cur.status !== mapped.status ||
      cur.description !== mapped.description
    ) {
      byId.set(id, { ...cur, ...mapped, createdAt: cur.createdAt });
      changed++;
    }
  }

  if (changed > 0) {
    await persistTodos(conversationId, [...byId.values()]);
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Dexie run records
// ---------------------------------------------------------------------------

/** The most recent detached-run row for a conversation (any status). */
export async function getDetachedRunForConversation(
  userId: string,
  conversationId: string,
): Promise<DetachedRunRow | null> {
  try {
    const db = getDB();
    const rows = await db.detached_runs
      .where("conversation_id")
      .equals(conversationId)
      .and((r) => r.user_id === userId)
      .sortBy("started_at");
    let row = rows[rows.length - 1] ?? null;
    if (!row) {
      // USER-ID DRIFT FALLBACK (the refresh auto-stop bug): a run dispatched
      // under the transient pre-auth id ("local-user") while this session
      // resolved to the real id made the user-scoped miss fall through to
      // the interrupted-settle path — a LIVE run landed as "interrupted" on
      // every reload. Conversation ids are nanoid-unique, so a
      // conversation-scoped match is provably this conversation's run.
      const any = await db.detached_runs
        .where("conversation_id")
        .equals(conversationId)
        .sortBy("started_at");
      row = any[any.length - 1] ?? null;
    }
    return row;
  } catch {
    return null;
  }
}

export async function saveRunRow(row: DetachedRunRow): Promise<void> {
  try {
    const db = getDB();
    await db.detached_runs.put(row);
  } catch (err) {
    console.warn("[detached-run] failed to persist run row:", err);
  }
}

// ---------------------------------------------------------------------------
// Start / poll / stop
// ---------------------------------------------------------------------------

export interface StartDetachedRunInput {
  userId: string;
  conversationId: string;
  /** The runner provider this turn dispatches through (E2B Cloud Runner
   *  PRD §17): "e2b" routes the submission through the E2B-direct bridge
   *  (/api/e2b/sandbox — the agent loop executes inside the sandbox);
   *  "cloudflare" (or undefined) keeps the default workspace lane. */
  runner?: RunnerProvider;
  prompt: string;
  systemPrompt: string;
  chatUrl: string;
  apiKey: string;
  model: string;
  /** Extra model ids the runner may rotate to when the primary is
   *  unavailable (the Kilo anon tier reroutes server-side; concrete :free
   *  ids rotate over time). */
  fallbackModels?: readonly string[];
  temperature?: number | null;
  /** Pre-resolved effective workspace key (PRD §5 — round-start latency):
   *  the sender already resolved it for the lane decision; resolving again
   *  here paid a second vault read + connection check on every send.
   *  Undefined → resolve as before. */
  e2bKey?: string | null;
  /** Prior conversation history (Dexie rows) — used for the seed. */
  history: Array<{ role: string; content: string }>;
  maxRounds?: number;
  /** The app's public origin — gives the runner's NATIVE web_search a
   *  server-proxied engine (its /api/search, the same one the in-app
   *  tool uses) so research works with NO browser connected. */
  appUrl?: string;
  /** Hugging Face token (decrypted from the vault at dispatch). When present
   *  the runner registers push_workspace / git_commit / retrieve_workspace /
   *  git_pull as NATIVE tools (v20 — "commit to hf" works with no browser
   *  connected; runs without it keep the browser-bridge versions). Never
   *  persisted outside the sandbox run config, never part of any schema. */
  hfToken?: string | null;
  /** Optional explicit HF dataset repo id override (Settings → API Keys
   *  "Workspace repo"); the runner's default resolution matches the
   *  browser engine's (legacy repo with content, else the canonical
   *  <user>/onyxagent-workspace, created private on first use). */
  hfRepo?: string | null;
  /** Browser-registry tool defs (name/description/schema — from
   *  collectBridgeableTools) exposed to the model as BRIDGED tools: they
   *  execute in the user's open app session through the browser bridge. */
  bridgeTools?: ReadonlyArray<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>;
  /** ASK-BEFORE-EXECUTE (PRD-A): the user's ask-before-execute mode at
   *  dispatch time. When true the runner gates EVERY tool call (the
   *  no-bypass rule) — sandbox-native calls route through a browser confirm
   *  round-trip before their handler runs, bridged calls are gated by the
   *  browser bridge itself. Turn scope: a mid-run /askbeforeexec toggle
   * applies from the NEXT turn. */
  askMode?: boolean;
}

export interface StartDetachedRunResult {
  ok: boolean;
  runId: string;
  sandboxId: string | null;
  error?: string;
}

/** Resolve the chat's E2B client for a conversation (same shared sandbox
 *  the chat's sandbox tools use — matching runtime.ts's "shared" mode).
 *
 *  RUNNER LANE (the E2B Cloud Runner PRD): lane "e2b" resolves the REAL
 *  E2B key (vault copy or the USE_SERVER_ENV sentinel) and the E2B-direct
 *  client (/api/e2b/sandbox — the sandbox's own exec controller hosts the
 *  agent loop); the default "workspace" lane keeps the Cloudflare Worker
 *  bridge (/api/sandbox). Both clients implement the same unified exec
 *  contract (exec_create/get/events/cancel/recover), so every consumer
 *  below works unchanged on either lane. */
export type RunnerLaneClient = ReturnType<typeof getE2BClient>;

export async function chatE2BClient(
  userId: string,
  conversationId: string,
  lane: RunnerLane = "workspace",
): Promise<RunnerLaneClient | null> {
  if (lane === "e2b") {
    const { getEffectiveE2BKey: resolveDirectKey } = await import("@/lib/e2b/env-key");
    const directKey = await resolveDirectKey(userId);
    if (!directKey) return null;
    const { getE2BClient: getDirectE2BClient } = await import("@/lib/e2b/client");
    // Structural cast: the E2B-direct client implements the SAME unified
    // exec-controller vocabulary; its literal signatures differ in a few
    // optional-field spellings, so the two lanes converge on this seam.
    return getDirectE2BClient(directKey, conversationId, "shared") as unknown as RunnerLaneClient;
  }
  const e2bKey = await getEffectiveE2BKey(userId);
  if (!e2bKey) return null;
  return getE2BClient(e2bKey, conversationId, "shared");
}

/**
 * Start a detached run: resolve the E2B key, deploy the runner (version-
 * stamped), write the run config + launch the detached process, persist the
 * Dexie row + store view + the pagehide-pause exemption flag. The server
 * resets the sandbox window to 24h at start (pause-on-timeout — the run is
 * never cut mid-flight by the E2B lifetime cap).
 */
/** Read the user's E2B API key from the browser vault (best-effort — an
 *  empty string simply means the Worker must rely on its injected secret). */
async function readVaultE2BKey(userId: string): Promise<string> {
  try {
    const { settingsService } = await import("@/lib/services");
    return (await settingsService.getDecryptedSandboxKey(userId)) ?? "";
  } catch {
    return "";
  }
}

/**
 * Build the runner's run.json config from a send-path input. Extracted
 * verbatim from startDetachedRun so the OAR (Onyx Agent Runtime) lane
 * submits the EXACT same config shape to its own runtime — one config
 * contract, one runner, two execution lanes. Pure apart from the
 * vault-key read.
 */
export async function buildDetachedRunConfig(
  input: StartDetachedRunInput,
  ids: { runId: string; execId: string },
): Promise<DetachedRunConfig> {
  const seed = buildSeedMessages(input.systemPrompt, input.history, input.prompt);
  return {
    run_id: ids.runId,
    exec_id: ids.execId,
    exec_type: "background",
    // RUNNER PROVIDER STAMP (the E2B Cloud Runner PRD): which lane owns
    // this execution — read back by the adopt/reattach path to resolve
    // the SAME bridge this dispatch used, even after the user switches
    // the mode for future turns.
    runner_provider: input.runner ?? "cloudflare",
    // USER ID (live-found): without it the runner's meta carries
    // user_id:"" and the per-user concurrency cap never counts chat-lane
    // runs (they only ever hit the global cap).
    user_id: input.userId,
    conversation_id: input.conversationId,
    prompt: input.prompt,
    chat_url: input.chatUrl,
    api_key: input.apiKey,
    model: input.model,
    fallback_models: [...(input.fallbackModels ?? [])],
    system_prompt: input.systemPrompt,
    seed_messages: seed,
    temperature: input.temperature ?? null,
    max_rounds: input.maxRounds ?? 400,
    // NATIVE web research (no browser needed): the server-side search proxy.
    app_url: input.appUrl ?? "",
    // NATIVE workspace snapshots (v20): with an HF token the runner pushes/
    // retrieves against the Hub directly — no open app session required.
    hf_token: input.hfToken ?? "",
    hf_repo: input.hfRepo ?? "",
    // Follow-up PRD: browser-vault E2B key for the Worker's sandbox lane.
    e2b_api_key: await readVaultE2BKey(input.userId),
    // BRIDGED registry tools — execute in the user's open app session.
    bridge_tools: [...(input.bridgeTools ?? [])],
    // ASK-BEFORE-EXECUTE mode flag (PRD-A) — gates every tool call in the
    // runner (no-bypass), sandbox-native ones via a browser confirm trip.
    ask_mode: Boolean(input.askMode),
  };
}

export async function startDetachedRun(
  input: StartDetachedRunInput,
): Promise<StartDetachedRunResult> {
  const runId = `run_${nanoid(10)}`;
  // PER-EXECUTION ISOLATION (Task 41 — unified execution PRD): every run
  // gets its own execution directory inside the sandbox. The legacy lane
  // (rows without exec_id) keeps the old single-run paths — old rows still
  // re-adopt after this upgrade.
  const execId = `x_${nanoid(12)}`;
  // RUNNER LANE (the E2B Cloud Runner PRD §17): "e2b" submits through the
  // E2B-direct bridge — the headless agent runtime executes INSIDE the
  // sandbox and the browser is only an observer; the default stays on the
  // workspace (Cloudflare Worker) lane. The key resolution differs per
  // lane: the E2B lane needs the REAL E2B key (the CLOUDFLARE_CONNECTED
  // sentinel is meaningless against /api/e2b/sandbox).
  const runner = input.runner ?? "cloudflare";
  const lane = laneForProvider(runner);
  const passedKey = input.e2bKey !== undefined ? input.e2bKey : null;
  const laneKey =
    passedKey && !(lane === "e2b" && passedKey === CLOUDFLARE_CONNECTED_SENTINEL)
      ? passedKey
      : lane === "e2b"
        ? await (await import("@/lib/e2b/env-key")).getEffectiveE2BKey(input.userId)
        : await getEffectiveE2BKey(input.userId);
  if (!laneKey) {
    return {
      ok: false,
      runId,
      sandboxId: null,
      error:
        lane === "e2b"
          ? "E2B Cloud Runner needs an E2B API key — add one in Settings → API Keys → E2B Sandbox (or set E2B_API_KEY on the server)."
          : "Cloudflare Workers infrastructure is not connected. Add your Cloudflare API Token and Account ID in Settings → API Keys → Cloudflare.",
    };
  }

  const config = await buildDetachedRunConfig(input, { runId, execId });

  // Same shared sandbox the chat's sandbox tools resolve to. The e2b lane
  // swaps in the E2B-DIRECT client (/api/e2b/sandbox — the sandbox's own
  // exec controller); both implement the same unified exec vocabulary.
  let client: RunnerLaneClient;
  if (lane === "e2b") {
    const { getE2BClient: getDirectE2BClient } = await import("@/lib/e2b/client");
    client = getDirectE2BClient(laneKey, input.conversationId, "shared") as unknown as RunnerLaneClient;
  } else {
    client = getE2BClient(laneKey, input.conversationId, "shared");
  }
  try {
    // UNIFIED CONTROLLER DISPATCH (Task 41): exec_create deploys the runner
    // + launches it INSIDE its own per-execution dir — idempotent per
    // execution id (a re-fired dispatch is a server-side no-op, never a
    // duplicate runner) and isolated from every other execution's files.
    const started = await client.execCreate(execId, config as unknown as Record<string, unknown>);
    // QUEUED ≠ FAILED (the refresh-auto-stop fix): at the concurrency cap
    // the execution is durably persisted + the sandbox daemon spawns it
    // when a slot frees. Failing the turn here made every over-cap send
    // die instantly while its zombie execution later ran with no viewer.
    if (!started.started && started.queued !== true) {
      return {
        ok: false,
        runId,
        sandboxId: started.sandboxId ?? null,
        error: `The sandbox runner failed to launch (${started.error ?? "see Settings → Logs"}).`,
      };
    }
    const sandboxId = started.sandboxId;
    const now = Date.now();

    const row: DetachedRunRow = {
      id: runId,
      user_id: input.userId,
      conversation_id: input.conversationId,
      sandbox_id: sandboxId,
      exec_id: execId,
      status: "running",
      prompt: input.prompt.slice(0, 4000),
      seed_count: config.seed_messages.length,
      provider_model: input.model,
      chat_url: input.chatUrl,
      started_at: now,
      updated_at: now,
      // CLIENT FALLBACK BUNDLE (PRD §4/§5): lets exec_recover resume on a
      // replacement sandbox even when the server mirror is cold.
      run_config: config as unknown as Record<string, unknown>,
    };
    await saveRunRow(row);
    // PERSISTENT POINTER (PRD layer 3) — written at DISPATCH time (before any
    // event streams) so even a refresh seconds into a run has a recovery
    // handle. This survives Dexie failures (quota, locked DB, a failed
    // upgrade) — the row write above can silently fail in exactly the
    // browsers that then freeze on refresh ("only a reasoning block
    // survived"), while localStorage keeps working.
    writeStreamRef(input.conversationId, {
      runId,
      sandboxId,
      lastEventId: 0,
    });

    // UI mirror + pagehide-pause exemption (the sandbox must NOT be paused
    // on app close — the whole point is that the runner keeps working).
    useDetachedRunStore.getState().setRun(input.conversationId, {
      runId,
      sandboxId,
      status: "running",
      stage: "starting",
      startedAt: now,
    });
    markDetachedActive(sandboxId);

    return { ok: true, runId, sandboxId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, runId, sandboxId: null, error: message };
  }
}

/** Light status poll (no history) for live progress. */
export async function pollDetachedRunStatus(
  userId: string,
  conversationId: string,
): Promise<AgentStatusResponse | null> {
  try {
    // The row's provider stamp routes the status poll to the run's OWN
    // bridge (E2B Cloud Runner rows poll the sandbox directly).
    const row = await getDetachedRunForConversation(userId, conversationId);
    const client = await chatE2BClient(userId, conversationId, laneFromRunConfig(row?.run_config));
    if (!client) return null;
    return await client.agentStatus({ includeHistory: false });
  } catch {
    return null;
  }
}

/** User-initiated stop (the chat Stop button while a sandbox run is live). */
export async function stopDetachedRun(
  userId: string,
  conversationId: string,
  opts?: { reason?: "messages_deleted" },
): Promise<boolean> {
  const store = useDetachedRunStore.getState();
  const view = store.runs[conversationId];
  if (!view) return false;
  const currentRow = await getDetachedRunForConversation(userId, conversationId);
  // RUNNER LANE: stop must reach the SAME bridge the run dispatches on
  // (the row's provider stamp) — a cooperative cancel sent to the wrong
  // lane silently missed the E2B runner.
  const lane = laneFromRunConfig(currentRow?.run_config);
  try {
    const client = await chatE2BClient(userId, conversationId, lane);
    if (client) {
      // EXEC LANE (Task 41): COOPERATIVE cancellation — the runner notices
      // the cancel flag before its next round/tool/stream-chunk and stops
      // cleanly, preserving every completed round in its history (the PRD's
      // "never blindly rerun / preserve completed operations" rule).
      // Legacy rows keep the pkill stop.
      if (currentRow?.exec_id) {
        await client.execCancel(currentRow.exec_id);
      } else {
        await client.agentStop();
      }
    }
  } catch {
    // best-effort — the runner may already be gone
  }
  // AUTO-PERSIST (PRD §8.3): a user Stop on a live detached run settles
  // OUTSIDE executionHub.finishExecution — push the final workspace state
  // here immediately, not "whenever the next AI response happens".
  void import("@/lib/hf/auto-persist").then(({ finalizeWorkspaceCheckpoint }) =>
    finalizeWorkspaceCheckpoint({
      userId,
      conversationId,
      source: "auto",
      reason: "detached:user_stop",
    }),
  );
  const now = Date.now();
  store.patchRun(conversationId, { status: "stopped", error: null });
  const row = await getDetachedRunForConversation(userId, conversationId);
  if (row && row.id === view.runId) {
    await saveRunRow({
      ...row,
      status: "stopped",
      finished_at: now,
      updated_at: now,
      ...(opts?.reason ? { cancel_reason: opts.reason } : {}),
    });
  }
  clearDetachedActive(view.sandboxId);
  return true;
}

// ---------------------------------------------------------------------------
// Adoption — poll a live run to terminal and land the finished work
// ---------------------------------------------------------------------------

export interface AdoptDetachedRunInput {
  userId: string;
  conversationId: string;
  /** The streaming assistant row the run is rendering into (the
   *  placeholder bubble). Null → the append path (syncDetachedRun) lands
   *  the result as a NEW assistant message instead. */
  messageId: string | null;
  /** Breaks the poll loop (unmount / navigation). The next mount re-adopts
   *  from the persisted Dexie row. */
  isCancelled: () => boolean;
  /** Live progress tick — the caller rewrites the bubble's status line. */
  onProgress?: (status: NonNullable<AgentStatusResponse["status"]>) => void;
  /** LIVE EVENT BRIDGE — sandbox runner events (response.delta tokens,
   *  tool.started / tool.result, round.started, terminal markers) forwarded
   *  in real time from the SSE stream. Purely additive live view: the
   *  authoritative landing happens from chat_history.json at terminal, so a
   *  dropped or late event never corrupts the final message. */
  onEvent?: (ev: SandboxStreamEvent) => void;
  /** EVENT SOURCE INJECTION (OAR lane — Onyx Agent Runtime PRD): when
   *  provided, replaces this module's own SSE bridge as the live event
   *  source. The OAR lane forwards the SAME SandboxStreamEvent vocabulary
   *  from its own runtime's stream, so every consumer below (feeder, bridge
   *  dispatcher, checkpointer) works unchanged. Returns a close function or
   *  null. Unused by the existing lanes. */
  openEventStream?: (
    onEvent: (ev: SandboxStreamEvent) => void,
  ) => (() => void) | null;
  /** The run's sandbox (row.sandbox_id) — helps the SSE bridge resolve the
   *  sandbox on a serverless cold start. */
  sandboxId?: string | null;
  /** LOST-ROW RECOVERY (PRD §7): when the Dexie detached_runs row is
   *  missing/settled but this fresh localStorage pointer exists, adopt from
   *  it instead of no-op-ing — the run may still be alive in the sandbox
   *  with no other adoption handle. The first status poll gates everything:
   *  a dead ref burns the noSandbox/dead grace and settles honestly. */
  fallbackRef?: BgStreamRef | null;
  /** True while the execution is USER-PAUSED: the poll sleeps WITHOUT
   *  probing — a paused sandbox must not be auto-resumed by any connect
   *  (exec_get/Sandbox.connect resumes it), and must never accumulate
   *  dead-streak evidence (a frozen runner is not a dead runner). */
  isPaused?: () => boolean;
  /** RESPONSE-COMPLETION INTEGRITY (the missing-tail fix): awaited ONCE,
   *  immediately before the terminal landing writes anything — the caller
   *  flushes its live execution state (the processor's buffered text deltas
   *  into the store, then the store's FULL streamed message into the Dexie
   *  row as one final unthrottled checkpoint). Without this the settle-
   *  in-place path kept the THROTTLED checkpoint (up to 2.5s stale — the
   *  final paragraphs of the answer never reached the row, and the refresh
   *  repainted the tail-less copy). The adoption loop drains the SSE
   *  bridge first, so the store is complete by the time this fires. */
  flushBeforeLand?: () => Promise<void>;
  /** LIVE-STATE SOURCE (the "response replaced ~0.5s after it landed" fix):
   *  reads the execution store's CURRENT streamed assistant message —
   *  fresher than any Dexie round-trip (flushBeforeLand's write is
   *  best-effort and can silently skip: a Dexie hiccup, an early store
   *  flag settle). The landing treats it as an INDEPENDENT evidence
   *  source so an empty row + an empty history fetch can never erase
   *  what the user just watched stream. */
  getLiveStreamedState?: () => {
    content: string;
    thinking: string;
    parts: import("@/types").MessagePart[];
  } | null;
}

/** One structured event from the runner's replay log (agent_events.jsonl),
 *  forwarded by the SSE bridge (/api/sandbox?stream=1). `i` is the 1-based
 *  event id — the SSE Last-Event-ID — so reconnects replay exactly the
 *  missing tail. (Defined in sandbox-stream-events.ts; re-exported here as
 *  the historical import site.) */
export type { SandboxStreamEvent } from "@/lib/agent/sandbox-stream-events";

export interface AdoptDetachedRunResult {
  /** Terminal runner status ("completed" | "failed" | "stopped"). */
  status: "completed" | "failed" | "stopped";
  error?: string | null;
  /** True when the poll loop broke early (cancelled) — nothing was landed. */
  cancelled: boolean;
}

// FETCH FAST (user directive): 2s watchdog cadence — the terminal landing
// and the proof-status painting land quickly after the run finishes, while
// the loop stays cheap (exec_get is one small sandbox call).
const ADOPT_POLL_MS = 2000;
/** The FIRST poll of a fresh adoption happens even sooner — the runner's
 *  startup events (round.started, the first reasoning deltas) usually
 *  arrive within a second, and an early poll catches a failed start fast. */
const ADOPT_FIRST_POLL_MS = 150;

// ── BACKGROUND-TAB WAKE SIGNAL (PRD §6/§7 — background-tab freeze) ───────
// Hidden tabs throttle setTimeout to ~1/minute, so a backgrounded tab's 2s
// adopt-watchdog collapses to ~1 poll/min while the cloud execution keeps
// running — recovery actions (sandbox-loss detection needs 2 consecutive
// no-sandbox polls) can take minutes. When the page becomes visible again,
// `wakeDetachedAdopters()` pokes every active adopt loop to poll
// IMMEDIATELY — the tab resyncs in ~150ms, not at the next throttled tick.
const adoptWakeListeners = new Set<() => void>();

/** Wake every active adopt loop (visibilitychange → visible / pageshow). */
export function wakeDetachedAdopters(): void {
  for (const fn of [...adoptWakeListeners]) {
    try {
      fn();
    } catch {
      // a broken listener never blocks the others
    }
  }
}

/** Subscribe an adopt loop's wake callback; returns the unsubscribe. */
function onDetachedAdoptWake(fn: () => void): () => void {
  adoptWakeListeners.add(fn);
  return () => {
    adoptWakeListeners.delete(fn);
  };
}

/** A wake-raceable sleep: resolves after `ms` OR immediately when the
 *  background-tab wake fires — whichever comes first. */
function sleepPollOrWake(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      off();
      clearTimeout(timer);
      resolve();
    };
    const off = onDetachedAdoptWake(finish);
    const timer = setTimeout(finish, ms);
  });
}

/** Consecutive "no sandbox resolvable" polls tolerated before failing. */
const ADOPT_NO_SANDBOX_GRACE = 15;
/** SUSTAINED-STALL GRACE (V2 continuation fix): a hung runner keeps its
 *  heartbeat fresh forever (the heartbeat is a separate thread) — status
 *  "running" + runnerAlive while the execution's last_progress_at NEVER
 *  advances. The runner's own stall watchdog (RUN_STALL_LIMIT, 45 min)
 *  lands it first; this client-side grace is the second line for a dead
 *  watchdog: 50 minutes of sustained no-progress polling lands an honest
 *  failure instead of a fake working state forever (PRD §8). Generous on
 *  purpose — the worst LEGIT silent stretch (a 900s tool + 3×240s provider
 *  retries + backoffs) is ~25 min. */
const ADOPT_STALL_GRACE_MS = 50 * 60_000;

/** SUSTAINED-STALL DETECTOR: true only when the run's reported progress
 *  failed to advance across polls for longer than the grace window.
 *  PROGRESS-UNKNOWN (no last_progress_at — an older runner, the legacy
 *  lane's status poll, a sandbox mid-pause-resume) never accumulates
 *  stall evidence: only a run that REPORTS progress and then stops
 *  advancing can ever trip it. */
export function createStallDetector(graceMs: number) {
  let lastProgressAt: number | null | undefined = undefined;
  let stalledSince: number | null = null;
  return (progressAt: number | null | undefined, now = Date.now()): boolean => {
    if (progressAt === null || progressAt === undefined || progressAt !== lastProgressAt) {
      stalledSince = null;
      lastProgressAt = progressAt;
      return false;
    }
    if (stalledSince === null) stalledSince = now;
    return now - stalledSince >= graceMs;
  };
}
/** Consecutive "no status file + dead runner" polls before declaring the
 *  run dead (covers a wiped sandbox / killed runner mid-boot). */
const ADOPT_DEAD_GRACE = 5;
/** DEAD-WHILE-RUNNING grace (PRD §7): polls of status=="running/starting"
 *  while pgrep says the runner process is GONE before the loop lands an
 *  honest failure. Generous (16 × 2s ≈ 32s) on purpose: agent_start writes an
 *  early "starting" status before the process spawns, a cold-sandbox boot
 *  (resume + redeploy) legitimately takes tens of seconds, and a false
 *  "failed" on a live run is far worse than a 32s-late honest landing.
 *  (Was 8, tuned for the old 4s poll — the poll cadence dropped to 2s and
 *  the constant didn't follow, halving the grace to 16s and causing
 *  false-mid-run failure landings on cold boots = "random auto-stop".) */
const ADOPT_DEAD_WHILE_RUNNING_GRACE = 16;
// A queued (cap-limited) execution waits at most ~15 min before an honest
// stalled-queue landing (450 × the 2s poll — was 225 for the old 4s poll,
// i.e. an accidental 7.5 min cap that failed legitimately-queued runs).
const ADOPT_QUEUED_GRACE = 450;
/** KEY-RESOLUTION GRACE: how long adoptDetachedRun retries the E2B key
 *  resolution (vault decrypt still warming on a cold reload) before giving
 *  up. 30s comfortably covers the Dexie read + vault session restore. */
const KEY_RESOLUTION_GRACE_MS = 30_000;
const KEY_RESOLUTION_RETRY_MS = 2_000;

/** localStorage ref (PRD persistence layer 3) — the lightweight pointer a
 * reload reads to know a live run exists for a conversation. Written at
 * dispatch and from the event stream (throttled to ~1/s). */
export interface BgStreamRef {
  runId: string | null;
  sandboxId: string | null;
  lastEventId: number;
  updatedAt: number;
}

/** Freshness window for trusting a stream ref on reload: runs are minutes,
 * not hours — an older ref points at a run that already landed or a sandbox
 * that already expired. */
export const BG_STREAM_REF_MAX_AGE_MS = 30 * 60_000;

export function writeStreamRef(conversationId: string, ref: Record<string, unknown>) {
  try {
    const key = `onyx-bg-stream:${conversationId}`;
    const prev = window.localStorage.getItem(key);
    const prevTs = prev ? (JSON.parse(prev) as { updatedAt?: number }).updatedAt ?? 0 : 0;
    if (Date.now() - prevTs < 1000) return;
    window.localStorage.setItem(key, JSON.stringify({ ...ref, updatedAt: Date.now() }));
  } catch {
    // best-effort
  }
}

/** The lost-row recovery read: the localStorage pointer written at dispatch
 * and on every streamed event. Used by the reattach effect when the Dexie
 * detached_runs row is missing or unreadable — the run may still be alive in
 * the sandbox with no other adoption handle. */
export function readStreamRef(conversationId: string): BgStreamRef | null {
  try {
    const raw = window.localStorage.getItem(`onyx-bg-stream:${conversationId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BgStreamRef>;
    if (typeof parsed.updatedAt !== "number") return null;
    return {
      runId: typeof parsed.runId === "string" ? parsed.runId : null,
      sandboxId: typeof parsed.sandboxId === "string" ? parsed.sandboxId : null,
      lastEventId: typeof parsed.lastEventId === "number" ? parsed.lastEventId : -1,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

/** Drop the pointer — after a landing (the run is over) or when the ref is
 * provably stale (no live run, no fresh sandbox to adopt). */
export function clearStreamRef(conversationId: string) {
  try {
    window.localStorage.removeItem(`onyx-bg-stream:${conversationId}`);
  } catch {
    // best-effort
  }
}

/** The history slice a landing converts: everything the run produced past
 * its seed. `seedCount >= 0` (the persisted row) slices by index; a
 * ref-synthesized row carries `seed_count: -1` (unknown) and slices from
 * after the LAST user message — buildSeedMessages always ends the seed with
 * the new prompt, so that index is exactly where the run's output starts. */
export function sliceNewRunMessages<T extends { role?: string }>(
  history: T[],
  seedCount: number,
): T[] {
  if (seedCount >= 0) return history.slice(seedCount);
  let lastUser = -1;
  for (let k = history.length - 1; k >= 0; k--) {
    if (history[k]?.role === "user") {
      lastUser = k;
      break;
    }
  }
  return history.slice(lastUser + 1);
}

/** Open the LIVE EVENT BRIDGE (SSE) for an adopted run. Returns a closer.
 *
 * The endpoint tails /home/user/agent_events.jsonl and forwards each event
 * with its `i` as the SSE id — an EventSource auto-reconnect replays the
 * missing tail via Last-Event-ID, so a network blip or the server's 240s
 * connection cap loses nothing. When the bridge answers `done` with
 * {noSandbox} while the adoption loop is still polling (a pausing sandbox),
 * we back off and reconnect a few times before giving up on the live view —
 * the status-poll watchdog (adoptDetachedRun's loop) remains the source of
 * truth either way. */
export function openAgentEventStream(
  input: AdoptDetachedRunInput,
  runId: string | null,
  onEvent: (ev: SandboxStreamEvent) => void,
): () => void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return () => undefined;
  }
  let closed = false;
  let es: EventSource | null = null;
  let lastId = -1; // highest delivered event id — manual reopens resume after it
  let sawTerminalDone = false; // a plain `done` = terminal status — never reopen
  // RETRY-WHILE-ADOPTING (PRD §5D): a COLD sandbox resume — the app was
  // closed long enough for E2B to pause the sandbox, and the dispatch just
  // kicked the auto-resume — makes Sandbox.connect throw mid-transition
  // for tens of seconds, so the bridge's first opens answer
  // `done {noSandbox}`. The old FIXED 6-attempt ladder (~50s) could
  // exhaust before the resume finished: the live view then died for the
  // ENTIRE run while the status poll still landed it at the end — exactly
  // the reported "the stream stopped and only the final answer appeared".
  // The stream's lifetime is bounded by its closer (the adoption loop's
  // finally), so retrying unbounded while the loop polls is safe: short
  // first delay for clean blips, ~1.5× growth capped at 15s for cold
  // resumes, reset to the floor the moment events flow again.
  let retryDelayMs = 500;
  const backoff = () => {
    const d = retryDelayMs;
    retryDelayMs = Math.min(15_000, Math.floor(retryDelayMs * 1.5));
    return d;
  };

  const open = async () => {
    if (closed) return;
    try {
      // Network diagnostics: every (re)open of the live event stream is
      // noted — a reconnect storm shows up instantly in __onyxNetStats().
      const { noteNet } = await import("@/lib/workspace/net-log");
      noteNet("sse_open", 0, 0, 0);
      const { getEffectiveE2BKey } = await import("@/lib/workspace/env-key");
      const key = await getEffectiveE2BKey(input.userId);
      if (!key || closed) return;
      const params = new URLSearchParams({
        stream: "1",
        key,
        conversationId: input.conversationId,
        mode: "shared",
      });
      if (input.sandboxId) params.set("sandboxId", input.sandboxId);
      // Resume AFTER the last delivered event — a manual reopen (bridge
      // error / noSandbox retry) replays exactly the missing tail instead
      // of the whole run. Clean network drops rely on the browser's native
      // EventSource reconnect, which sends Last-Event-ID automatically.
      if (lastId >= 0) params.set("after", String(lastId));
      // The sandbox bridge (NOT /api/cloudflare/jobs/events — that route is
      // the Cloudflare background-jobs lane and requires jobId; both E2B
      // adoption lanes were mis-wired to it in d854afe and always 400'd).
      es = new EventSource(`/api/sandbox?${params.toString()}`);
      es.addEventListener("agent", (e) => {
        retryDelayMs = 1500; // events are flowing — reset the backoff floor
        try {
          const ev = JSON.parse((e as MessageEvent).data as string) as SandboxStreamEvent;
          if (typeof ev.i === "number" && ev.i > lastId) lastId = ev.i;
          onEvent(ev);
          writeStreamRef(input.conversationId, {
            runId,
            sandboxId: input.sandboxId ?? null,
            lastEventId: ev.i,
          });
        } catch {
          // torn line — the next poll re-forwards it
        }
      });
      es.addEventListener("done", (e) => {
        es?.close();
        es = null;
        let payload: { noSandbox?: boolean } = {};
        try {
          payload = JSON.parse((e as MessageEvent).data as string) as { noSandbox?: boolean };
        } catch {
          /* empty payload is fine */
        }
        if (!closed && payload.noSandbox) {
          // The sandbox is mid-pause/resume — keep retrying on the
          // backoff ladder while the adoption loop is still polling.
          setTimeout(() => void open(), backoff());
        } else if (!payload.noSandbox) {
          // Terminal done — the run is over; the connection close that
          // follows must not trigger a pointless reopen.
          sawTerminalDone = true;
        }
      });
      // BRIDGE FAILURE RECOVERY — an HTTP-level failure (serverless function
      // crash, proxy 5xx, throttled 429) makes the browser close the
      // EventSource PERMANENTLY; with no onerror handler the live view froze
      // silently mid-run (the observed "stream stopped after refresh and
      // never caught up"). Reopen on the backoff ladder, resuming after the
      // cursor. The status-poll watchdog (adoptDetachedRun's loop) remains
      // the source of truth and lands the run either way.
      es.onerror = () => {
        if (sawTerminalDone) return;
        es?.close();
        es = null;
        if (!closed) {
          setTimeout(() => void open(), backoff());
        }
      };
    } catch {
      if (!closed) {
        setTimeout(() => void open(), backoff());
      }
    }
  };
  void open();
  // TAB-FREEZE NUDGE: a hidden tab gets frozen by the browser (timers
  // coalesce, connections die). When the user returns, a pending backoff
  // timer may be minutes away from firing — reconnect IMMEDIATELY and
  // reset the ladder so the live view catches up the missed events right
  // away instead of looking stuck at the point where the tab was left.
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    if (closed || sawTerminalDone || es) return;
    retryDelayMs = 500;
    void open();
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    closed = true;
    document.removeEventListener("visibilitychange", onVisible);
    es?.close();
    es = null;
  };
}

// ---------------------------------------------------------------------------
// EXEC LANE (Task 41 — unified execution engine): per-execution adapter.
// Rows with exec_id poll/stream through the unified controller (exec_get +
// the exec-scoped SSE bridge) instead of the legacy single-run files —
// everything downstream (the bubble status line, onProgress, landing)
// consumes the SAME shapes via the adapter below, so the exec lane is a
// drop-in for the existing, battle-tested adoption loop.
// ---------------------------------------------------------------------------

/** Map an exec_get result onto the legacy AgentStatusResponse shape the
 *  adoption loop + bubble-status consumers already understand. The runner
 *  writes a legacy-shaped status.json inside the exec dir, so the mapping
 *  is a direct projection; meta.state is the fallback source of truth. */
export function execGetToStatusResponse(
  g: {
    noSandbox?: boolean;
    notFound?: boolean;
    runnerAlive?: boolean;
    statusProjection?: Record<string, unknown> | null;
    meta?: Record<string, unknown> | null;
  } | null | undefined,
): AgentStatusResponse {
  if (!g) {
    return { sandboxId: "", noSandbox: true, status: null, history: null, logTail: null, sandboxTodos: null, runnerAlive: false };
  }
  const projection = g.statusProjection ?? null;
  const metaState = typeof g.meta?.state === "string" ? (g.meta.state as string) : null;
  // Terminal mapping: cancelled → the legacy "stopped" vocabulary the loop
  // + landing already branch on (the runner writes both states honestly —
  // cancelled is a CLEAN stop with completed work preserved, never failed).
  const LEGACY_STATES = ["starting", "running", "completed", "failed", "stopped"];
  let status: string | null = null;
  const projected = typeof projection?.status === "string" ? projection.status : null;
  if (projected && LEGACY_STATES.includes(projected)) status = projected;
  if (!status && metaState) {
    status = ["completed", "failed", "cancelled", "interrupted"].includes(metaState)
      ? metaState === "cancelled"
        ? "stopped"
        : metaState === "interrupted"
          ? "failed"
          : metaState
      : metaState === "queued" || metaState === "initializing" || metaState === "starting"
        ? "starting"
        : "running";
  }
  // Surface honest user-facing recovery / cancellation / stale-heartbeat stages
  // (PRD Part A §4 & Part B §7/§16) rather than generic spinning or false stops.
  const rawStage =
    typeof projection?.stage === "string"
      ? (projection.stage as string)
      : typeof g.meta?.stage === "string"
        ? (g.meta.stage as string)
        : undefined;
  const heartbeatAt = typeof g.meta?.heartbeat_at === "number" ? (g.meta.heartbeat_at as number) : null;
  const heartbeatStale =
    (status === "running" || status === "starting") &&
    heartbeatAt !== null &&
    Date.now() - heartbeatAt > 45_000;
  const stage =
    metaState === "recovering" || metaState === "reconnecting"
      ? rawStage && /recover|restor/i.test(rawStage)
        ? rawStage
        : "Background Worker checkpointing — resuming from last state..."
      : metaState === "cancel_requested"
        ? "Cancelling safely..."
        : heartbeatStale && rawStage !== "queued"
          ? "Waiting for execution update..."
          : rawStage;
  const round =
    typeof projection?.round === "number" ? projection.round : undefined;
  return {
    sandboxId: "",
    noSandbox: g.noSandbox === true,
    status: status
      ? {
          status: status as "starting" | "running" | "completed" | "failed" | "stopped",
          stage,
          round,
          total_rounds: typeof projection?.total_rounds === "number" ? projection.total_rounds : undefined,
          current_tool: typeof projection?.current_tool === "string" ? projection.current_tool : undefined,
          finished_at: typeof projection?.finished_at === "number" ? projection.finished_at : null,
          error: typeof projection?.error === "string" ? projection.error : null,
          run_id: typeof g.meta?.run_id === "string" ? g.meta.run_id : undefined,
          last_progress_at:
            typeof g.meta?.last_progress_at === "number"
              ? (g.meta.last_progress_at as number)
              : undefined,
        }
      : null,
    history: null,
    logTail: null,
    sandboxTodos: null,
    runnerAlive: g.runnerAlive === true,
  };
}

/** Open the EXEC-SCOPED LIVE EVENT BRIDGE (Task 41) — a fetch-based SSE
 *  reader for /api/sandbox?stream=1&exec=<id>. Why fetch (not EventSource):
 *  the E2B key travels in the x-e2b-key REQUEST HEADER — out of the URL,
 *  where the legacy EventSource lane leaks it to server logs. Same recovery
 *  semantics as openAgentEventStream: `after=<lastId>` cursor replay on
 *  every reopen, exponential backoff (reset when events flow), noSandbox
 *  retries while the adoption loop polls, terminal `done` never reopens,
 *  and the closer stops everything. The status-poll watchdog (the adoption
 *  loop) remains the source of truth regardless of the live view. */
export interface ParsedSseBlock {
  eventName: string;
  id: number | null;
  data: string;
}

/**
 * Pure UTF-8 + CRLF-safe SSE chunk decoder (PRD §15).
 * Safely handles multi-byte UTF-8 sequences split across chunks, multiple
 * events packed into one chunk, `\r\n\r\n` vs `\n\n` delimiters, and trailing
 * bytes flushed at EOF.
 */
export function createSseBlockDecoder(onBlock: (block: ParsedSseBlock) => void): {
  push: (chunk: Uint8Array) => void;
  flush: () => void;
} {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buf = "";

  const emitRaw = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let eventName = "";
    let id: number | null = null;
    const dataLines: string[] = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith(":")) continue; // SSE comment / heartbeat
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("id:")) {
        const parsed = Number.parseInt(line.slice(3).trim(), 10);
        if (Number.isFinite(parsed)) id = parsed;
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (!eventName && dataLines.length === 0 && id === null) return;
    onBlock({ eventName, id, data: dataLines.join("\n") });
  };

  const drain = () => {
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      emitRaw(block);
    }
  };

  return {
    push(chunk: Uint8Array) {
      buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      drain();
    },
    flush() {
      buf += decoder.decode().replace(/\r\n/g, "\n");
      drain();
      if (buf.trim()) {
        emitRaw(buf);
        buf = "";
      }
    },
  };
}

export function openExecEventStream(
  input: {
    userId: string;
    conversationId: string;
    sandboxId?: string | null;
    sandboxIdRef?: { current: string | null };
  },
  runId: string | null,
  execId: string,
  onEvent: (ev: SandboxStreamEvent) => void,
  opts?: {
    /** RUNNER LANE (the E2B Cloud Runner PRD): "e2b" tails the
     *  execution's event log through the E2B-direct bridge
     *  (/api/e2b/sandbox — the sandbox hosting the agent loop itself);
     *  the default "workspace" lane keeps the Cloudflare Worker bridge
     *  (/api/sandbox). Cursor/replay semantics are IDENTICAL on both. */
    lane?: RunnerLane;
  },
): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }
  const lane = opts?.lane ?? "workspace";
  let closed = false;
  let lastId = -1;
  let sawTerminalDone = false;
  let retryDelayMs = 500;
  // WEBVIEW STREAMING FIX (2026-12-28): Android WebView buffers fetch()
  // response bodies — the reader below saw NOTHING for the whole run and
  // then the entire SSE tail arrived as one burst ("the completed thing
  // appears at once"). streamingFetch runs the bridge over XHR-onprogress
  // in WebView environments (incremental in every engine); xhrForced is
  // also set by the no-first-byte watchdog below for marker-less WebViews.
  let xhrForced = false;
  let activeCtrl: AbortController | null = null;
  const currentSandboxId = () => input.sandboxIdRef?.current ?? input.sandboxId ?? null;
  const backoff = () => {
    const d = retryDelayMs;
    retryDelayMs = Math.min(15_000, Math.floor(retryDelayMs * 1.5));
    return d;
  };

  const open = async () => {
    if (closed) return;
    try {
      const { noteNet } = await import("@/lib/workspace/net-log");
      noteNet("sse_open", 0, 0, 0);
      // RUNNER LANE KEY RESOLUTION: the e2b lane authenticates against the
      // E2B-direct bridge with the REAL E2B key (vault copy or the
      // USE_SERVER_ENV sentinel — the CLOUDFLARE_CONNECTED workspace
      // sentinel is meaningless there); the workspace lane keeps its
      // worker-context resolution.
      let key: string | null = null;
      if (lane === "e2b") {
        const { getEffectiveE2BKey: resolveDirectKey } = await import("@/lib/e2b/env-key");
        key = await resolveDirectKey(input.userId);
      } else {
        const { getEffectiveE2BKey: resolveWorkspaceKey } = await import(
          "@/lib/workspace/env-key"
        );
        key = await resolveWorkspaceKey(input.userId);
      }
      if (!key || closed) return;
      const sid = currentSandboxId();
      const params = new URLSearchParams({
        stream: "1",
        exec: execId,
        conversationId: input.conversationId,
        mode: "shared",
      });
      if (sid) params.set("sandboxId", sid);
      if (lastId >= 0) params.set("after", String(lastId));
      const headers: Record<string, string> = { "x-onyx-user-id": input.userId };
      if (lastId >= 0) headers["Last-Event-ID"] = String(lastId);
      const endpoint = lane === "e2b" ? "/api/e2b/sandbox" : "/api/sandbox";
      if (lane === "e2b") {
        // The E2B-direct bridge: the key rides the x-e2b-key HEADER (out
        // of server access logs, out of the URL) — no Worker context
        // applies; the sandbox itself owns the execution + its event log.
        headers["x-e2b-key"] = key;
      } else {
        // SELF-SUFFICIENT WINDOWS: attach the vault's worker record on EVERY
        // (re)open — each 55s window is a fresh serverless invocation that
        // may land on a COLD instance with no cached worker context. Without
        // the headers the bridge cannot reach the Worker, and (before the
        // jobUnknown fix) answered the rollover with a bogus terminal
        // done{FAILED} that killed this pump permanently — long jobs then
        // streamed nothing while they kept running server-side.
        const { getVaultWorkerContext } = await import("@/lib/workspace/env-key");
        const vaultWorker = await getVaultWorkerContext(input.userId);
        if (vaultWorker?.workerUrl && vaultWorker.workerAuthSecret) {
          headers["x-onyx-worker-url"] = vaultWorker.workerUrl;
          headers["x-onyx-worker-secret"] = vaultWorker.workerAuthSecret;
        }
      }
      // Sandbox bridge — see the EventSource lane note above.
      const ctrl = new AbortController();
      activeCtrl = ctrl;
      const { streamingFetch } = await import("@/lib/net/streaming-fetch");
      const resp = await streamingFetch(
        `${endpoint}?${params.toString()}`,
        { headers, signal: ctrl.signal },
        { forceXhr: xhrForced },
      );
      if (!resp.ok || !resp.body) throw new Error(`bridge HTTP ${resp.status}`);
      const reader = resp.body.getReader();
      // ZERO-FIRST-BYTE WATCHDOG (WebView fetch-buffering self-heal): the
      // bridge emits on its very first poll iteration (a `: heartbeat`
      // comment fires immediately) and at least every 15s after — an OPEN
      // stream that has delivered nothing for 20s is not slow, its fetch
      // transport is BUFFERED (a WebView hoarding the body). Abort + reopen
      // over XHR from the ?after= cursor: an idempotent replay, so no event
      // is lost or duplicated. The verdict sticks for the page session.
      //
      // BACKGROUND-TAB HYGIENE (PRD §7): the watchdog only runs while the
      // tab is VISIBLE — a hidden tab's timers are throttled to ~1/minute,
      // so a 2s watchdog there burns wake-up budget without ever painting,
      // and a stream that went quiet only because the tab was hidden is NOT
      // a buffered transport. On the visibility return the TAB-FREEZE NUDGE
      // below re-establishes the connection immediately anyway.
      let lastByteAt = Date.now();
      let watchdog = 0;
      const startWatchdogIfVisible = () => {
        if (watchdog || closed || sawTerminalDone) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        watchdog = window.setInterval(() => {
          if (closed || sawTerminalDone) {
            clearInterval(watchdog);
            watchdog = 0;
            return;
          }
          if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            // The tab hid mid-watch — pause; the visibility nudge owns
            // reconnection from here.
            clearInterval(watchdog);
            watchdog = 0;
            return;
          }
          if (Date.now() - lastByteAt > 20_000) {
            xhrForced = true;
            clearInterval(watchdog);
            watchdog = 0;
            ctrl.abort(); // the read throws → the backoff ladder reopens
          }
        }, 2_000);
      };
      startWatchdogIfVisible();
      let sawDone = false;
      try {
      const sseDecoder = createSseBlockDecoder(({ eventName, id, data }) => {
        if (eventName === "agent") {
          retryDelayMs = 500;
          try {
            const ev = JSON.parse(data) as SandboxStreamEvent;
            const seq = typeof ev.i === "number" ? ev.i : id;
            if (typeof seq === "number" && seq <= lastId) return;
            if (typeof seq === "number" && seq > lastId) lastId = seq;
            onEvent(ev);
            writeStreamRef(input.conversationId, {
              runId,
              sandboxId: currentSandboxId(),
              lastEventId: typeof seq === "number" ? seq : lastId,
            });
          } catch {
            // torn line — the next poll re-forwards it
          }
        } else if (eventName === "done") {
          sawDone = true;
          if (typeof id === "number" && id > lastId) lastId = id;
          let payload: { status?: string; noSandbox?: boolean } = {};
          try {
            payload = JSON.parse(data) as { status?: string; noSandbox?: boolean };
          } catch {
            /* empty payload is fine */
          }
          if (payload.noSandbox) {
            setTimeout(() => void open(), backoff());
          } else if (
            typeof payload.status === "string" &&
            // Case-lenient: the Worker's vocabulary is uppercase, but the
            // bridge must never mistake a real terminal for an unknown
            // shape and reopen past a finished run.
            ["COMPLETED", "FAILED", "CANCELLED"].includes(payload.status.toUpperCase())
          ) {
            sawTerminalDone = true; // terminal — never reopen
          } else {
            // A done WITHOUT a recognized terminal status is a transient
            // close (window rollover on a degraded bridge, an unknown
            // frame shape) — reopen from the cursor, NEVER die here: the
            // job almost certainly keeps running server-side, and killing
            // the pump on an unrecognized frame was the "long jobs stream
            // nothing but complete in the background" failure.
            setTimeout(() => void open(), backoff());
          }
        } else if (typeof id === "number" && id > lastId) {
          lastId = id;
        }
      });

        for (;;) {
          if (closed) {
            await reader.cancel().catch(() => undefined);
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            sseDecoder.flush();
            break;
          }
          if (value) {
            lastByteAt = Date.now();
            sseDecoder.push(value);
          }
        }
      } finally {
        if (watchdog) {
          clearInterval(watchdog);
          watchdog = 0;
        }
      }
      // Stream ended (serverless lifetime cap / connection drop): reopen on
      // the backoff ladder unless a `done` block already handled it (the
      // terminal done never reopens; a noSandbox done scheduled its own
      // reopen above — exactly one, not two).
      if (!closed && !sawTerminalDone && !sawDone) {
        setTimeout(() => void open(), backoff());
      }
    } catch {
      if (!closed && !sawTerminalDone) {
        setTimeout(() => void open(), backoff());
      }
    }
  };
  void open();
  // TAB-FREEZE NUDGE (PRD §5–§7): a hidden tab gets its timers frozen
  // (throttled to ~1/minute, and a page frozen by the browser stops
  // entirely), so the backoff ladder's pending `setTimeout(open, …)` can
  // sit minutes away when the user returns — and the connection that was
  // open when the tab hid may be silently dead (the serverless window
  // rolled over, the OS reclaimed the socket while the page was frozen
  // — a resumed `reader.read()` can hang forever without ever
  // settling). On the visibility return: ABORT whatever connection is
  // still attached (an idempotent kill — the reopen replays from the
  // ?after= cursor, so no event is lost or duplicated) and reconnect
  // IMMEDIATELY with the backoff reset to its floor. The UI catches up
  // the missed events right away instead of sitting on a stale
  // checkpoint until a throttled timer finally fires.
  let nudging = false;
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    if (closed || sawTerminalDone) return;
    if (nudging) return; // one nudge at a time — the reopen is idempotent anyway
    nudging = true;
    try {
      retryDelayMs = 500;
      // A live-healthy stream is cheap to cycle: abort + reopen from the
      // cursor is an idempotent replay. A dead/hung one is exactly what
      // this is for.
      activeCtrl?.abort();
      activeCtrl = null;
      void open().finally(() => {
        nudging = false;
      });
    } catch {
      nudging = false;
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    closed = true;
    activeCtrl?.abort(); // tear down the live bridge connection
    document.removeEventListener("visibilitychange", onVisible);
  };
}

/**
 * ADOPT A DETACHED RUN — the one loop both live paths ride on:
 *
 *   · the live send path (use-chat runDetachedTurn) calls it right after a
 *     successful start while the user watches the bubble;
 *   · the reattach-on-return path calls it when the app reopens a
 *     conversation whose Dexie row is still starting/running (the sandbox
 *     kept working while the app was closed).
 *
 * Polls agent_status (the server reconnects to the sandbox — auto-resuming
 * it if E2B paused it at the 24h timeout — and never mints a new one) while
 * the SSE bridge streams token-level events into the live view. On a
 * terminal status the sandbox history's NEW slice (past the seed) is
 * converted to tool parts + final text and written INTO the bubble row in
 * place (or appended when no bubble was given), the sandbox todos merge,
 * and the Dexie row settles to synced.
 */
export async function adoptDetachedRun(
  input: AdoptDetachedRunInput,
): Promise<AdoptDetachedRunResult> {
  let row = await getDetachedRunForConversation(input.userId, input.conversationId);
  const rowIsLive =
    !!row &&
    (row.status === "running" || row.status === "starting") &&
    !row.result_message_id;
  if (!rowIsLive) {
    // LOST-ROW RECOVERY — the Dexie row is missing (write failed: quota,
    // locked DB, failed upgrade), unreadable, or a STALE settled row from an
    // older run survived while the new run's row write failed. The localStorage
    // stream ref (written at dispatch + on every event, independent of Dexie)
    // still points at the live run. Synthesize the adoption row from it; the
    // landing slices the history from the last user message (seed unknown).
    // Without this, adoptDetachedRun returned a silent no-op and the bubble
    // froze at its checkpoint forever — the reported "only a single
    // reasoning block survived the refresh".
    const ref = input.fallbackRef ?? null;
    const refFresh =
      !!ref?.sandboxId && Date.now() - ref.updatedAt < BG_STREAM_REF_MAX_AGE_MS;
    // ALREADY-LANDED GUARD (idempotent finalization — the double-
    // completion fix, 2026-12-09): the row on file is SETTLED, which means
    // this run's landing already happened (result_message_id recorded; the
    // landing clears the ref). A ref that nonetheless points at the SAME
    // run must NOT re-adopt it — the second landing would rewrite the
    // bubble or, with the bubble already settled, APPEND a duplicate
    // completed message. Ref-based adoption stays reserved for a run the
    // row does not know at all (no row, or a DIFFERENT newer run id).
    const refPointsAtLandedRun = !!row && (!ref?.runId || ref.runId === row.id);
    if (!refFresh || refPointsAtLandedRun) {
      const landedStatus =
        row?.status === "failed" ? "failed" : row?.status === "stopped" ? "stopped" : "completed";
      return { status: landedStatus, cancelled: false };
    }
    const now = Date.now();
    row = {
      id: ref!.runId ?? `ref_${input.conversationId}`,
      user_id: input.userId,
      conversation_id: input.conversationId,
      sandbox_id: ref!.sandboxId!,
      status: "running",
      prompt: "",
      seed_count: -1, // unknown — sliceNewRunMessages slices from the last user message
      provider_model: "",
      chat_url: "",
      started_at: ref!.updatedAt,
      updated_at: now,
    };
  }
  // Type-narrowing guard: row is live, synthesized above, or we returned.
  if (!row) {
    return { status: "completed", cancelled: false };
  }
  // KEY-RESOLUTION GRACE (the cold-reload vault race): the vault key decrypt
  // (Dexie row read + session restore + WebCrypto) can still be in flight
  // when a refresh's reattach effect first calls in — failing instantly here
  // burned the ONE reattach attempt for the whole page view and the bubble
  // froze at its checkpoint (the reported "stopped after refresh" while the
  // run kept working in the sandbox). Retry with backoff before giving up;
  // an explicit user stop still exits immediately.
  // RUNNER LANE (the E2B Cloud Runner PRD): the run config's provider
  // stamp — written at dispatch — decides which server bridge this
  // adoption polls/streams through for the REST OF THIS RUN (the sandbox
  // itself owns the execution either way). A missing stamp (legacy rows,
  // OAR rows, ref-synthesized rows) is the default workspace lane.
  const lane = laneFromRunConfig(row.run_config);
  let client = await chatE2BClient(input.userId, input.conversationId, lane);
  if (!client) {
    const deadline = Date.now() + KEY_RESOLUTION_GRACE_MS;
    while (!client && Date.now() < deadline) {
      if (input.isCancelled()) return { status: "completed", cancelled: true };
      await new Promise((r) => setTimeout(r, KEY_RESOLUTION_RETRY_MS));
      client = await chatE2BClient(input.userId, input.conversationId, lane);
    }
  }
  if (!client) {
    return {
      status: "failed",
      error:
        lane === "e2b"
          ? "E2B Cloud Runner is unavailable — no E2B API key could be resolved (Settings → E2B Cloud Runner)."
          : "Cloudflare Worker deployment unavailable — cannot reach background job.",
      cancelled: false,
    };
  }

  // LIVE EVENT BRIDGE — OPTIONAL by design (the non-streaming PRD): with
  // NO onEvent consumer this is a pure POLL + LAND engine — the execution
  // runs server-side with zero streaming dependency; the caller just polls
  // exec_get to terminal and lands the durably-persisted result. The
  // legacy/scheduled lanes that DO want events open the bridge here.
  const activeSandboxIdRef = { current: input.sandboxId ?? row.sandbox_id ?? null };
  let lastEventAt = 0; // the last SSE event arrival — the drain gate below
  const onEventForward = (ev: SandboxStreamEvent) => {
    lastEventAt = Date.now();
    try {
      input.onEvent?.(ev);
    } catch {
      // the live view must never break the adoption loop
    }
  };
  const closeStream = input.onEvent
    ? input.openEventStream
      ? input.openEventStream(onEventForward)
      : row.exec_id
        ? openExecEventStream(
            { ...input, sandboxId: activeSandboxIdRef.current, sandboxIdRef: activeSandboxIdRef },
            row.id,
            row.exec_id,
            onEventForward,
            { lane },
          )
        : openAgentEventStream(
            { ...input, sandboxId: activeSandboxIdRef.current },
            row.id,
            onEventForward,
          )
    : null;

  // ── FINALIZING — the response-completion lifecycle's terminal gate ──
  // Between the poll seeing terminal and the landing's authoritative write
  // two tail-loss bugs lived (the reported "the last parts of the AI's
  // response are missing"):
  //   (1) the SSE DRAIN: the runner flushes its final batched events into
  //       events.jsonl BEFORE writing the terminal result, but the bridge
  //       may still be delivering them — landing at the first terminal poll
  //       persisted a store state missing the run's tail. Wait for the
  //       stream to go QUIET (bounded: 600ms of silence, a 4s hard cap —
  //       never an unbounded wait).
  //   (2) the FINAL FLUSH (input.flushBeforeLand): the caller pushes the
  //       processor's buffered text deltas into the store, then writes the
  //       store's COMPLETE message into the Dexie row as one final
  //       unthrottled checkpoint. Without it the settle-in-place path kept
  //       the ≤2.5s-stale throttled checkpoint — the final paragraphs of
  //       the answer never reached the persisted row.
  const mirrorRecord = (
    rawState: string,
    stage: string | null,
    opts?: {
      error?: string | null;
      completedAt?: number | null;
      lastEventSeq?: number;
      heartbeatAt?: number | null;
      lastProgressAt?: number | null;
    },
  ) => {
    const nowMs = Date.now();
    const lifecycleState = normalizeLifecycleState(rawState);
    persistExecutionRecord({
      executionId: row.exec_id ?? row.id,
      runId: row.id ?? null,
      taskId: null,
      conversationId: input.conversationId,
      messageId: row.result_message_id ?? null,
      mode: "background",
      lifecycleState,
      stage: stage ?? rawState,
      provider: null,
      model: null,
      sandboxId: input.sandboxId ?? row.sandbox_id ?? null,
      startedAt: row.started_at ?? nowMs,
      updatedAt: nowMs,
      lastHeartbeatAt: opts?.heartbeatAt ?? nowMs,
      lastEventSeq: opts?.lastEventSeq ?? 0,
      lastCheckpointSeq: 0,
      completedTools: 0,
      pendingTools: 0,
      retryCount: 0,
      recoveryAttempts: 0,
      failureStage: lifecycleState === "FAILED" ? (stage ?? "error") : null,
      failureMessage: opts?.error ?? null,
      stopRequestedAt: lifecycleState === "CANCELLED" ? nowMs : null,
      workspaceBackup: null,
    });
  };

  mirrorRecord(row.status || "running", "reconnecting");

  const finishLanding = async (
    status: "completed" | "failed" | "stopped",
    error: string | null,
    sandboxCompletedAt?: number | null,
  ): Promise<AdoptDetachedRunResult> => {
    if (input.isCancelled()) return { status: "completed", cancelled: true };
    const drainDeadline = Date.now() + 2_500;
    while (lastEventAt > 0 && Date.now() < drainDeadline) {
      if (Date.now() - lastEventAt >= 400) break; // stream quiet — caught up
      if (input.isCancelled()) return { status: "completed", cancelled: true };
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      await input.flushBeforeLand?.();
    } catch {
      // best-effort — the landing's evidence chain still protects content
    }
    mirrorRecord(status, status, {
      error,
      completedAt: sandboxCompletedAt ?? Date.now(),
    });
    return await landDetachedRun(input, row, status, error, sandboxCompletedAt ?? null);
  };

  let noSandboxStreak = 0;
  let deadStreak = 0;
  let deadWhileRunningStreak = 0;
  let queuedStreak = 0;
  let recoveryAttempts = 0;
  const MAX_CLIENT_RECOVERY_ATTEMPTS = 4;
  let firstPoll = true;
  const stalled = createStallDetector(ADOPT_STALL_GRACE_MS);

  /**
   * Automatic E2B Sandbox Recovery (E2B Auto-Stop & Recovery PRD):
   * Invokes server-side exec_recover which:
   *   1) Attempts to reconnect / auto-resume the existing E2B sandbox first
   *   2) If permanently destroyed/reset, provisions a replacement E2B sandbox,
   *      restores verified workspace + mirrored checkpoint/history/tool_ledger,
   *      and relaunches headless_runner.py v17 inside E2B.
   * Updates activeSandboxIdRef + Dexie row + localStorage protection flags so
   * polling and SSE resume cleanly on the recovered/replacement sandbox.
   */
  const attemptE2BRecovery = async (
    triggerReason: "no_sandbox" | "dead_runner",
  ): Promise<{ recovered: boolean; exhausted: boolean; error?: string }> => {
    if (!row.exec_id || typeof client.execRecover !== "function") {
      return { recovered: false, exhausted: true };
    }
    if (recoveryAttempts >= MAX_CLIENT_RECOVERY_ATTEMPTS) {
      return {
        recovered: false,
        exhausted: true,
        error: `Sandbox recovery exhausted after ${recoveryAttempts}/${MAX_CLIENT_RECOVERY_ATTEMPTS} attempts.`,
      };
    }
    recoveryAttempts++;
    mirrorRecord("RECOVERING", "Recovering sandbox", { heartbeatAt: Date.now() });
    input.onProgress?.({
      status: "running",
      stage: "Recovering sandbox",
    });
    try {
      const rec = await client.execRecover(row.exec_id, {
        lastSandboxId: activeSandboxIdRef.current,
        maxRecoveryAttempts: MAX_CLIENT_RECOVERY_ATTEMPTS,
        // COLD-MIRROR FALLBACK (AI Runner Stability PRD §4/§5): the Dexie
        // row carries the original run config — with it, recovery Path B
        // can hydrate a replacement sandbox + resume from the last
        // committed checkpoint even when the server mirror lost the bundle
        // (fresh serverless instance, closed tab). Previously this
        // recovered as no_persisted_checkpoint and the task restarted.
        fallbackRunConfig: (row.run_config ?? null) as Record<string, unknown> | null,
      });
      if (rec.recovered) {
        if (rec.sandboxId && rec.sandboxId !== activeSandboxIdRef.current) {
          const prevId = activeSandboxIdRef.current;
          activeSandboxIdRef.current = rec.sandboxId;
          row.sandbox_id = rec.sandboxId;
          if (prevId) clearDetachedActive(prevId);
          markDetachedActive(rec.sandboxId);
          writeStreamRef(input.conversationId, {
            runId: row.id,
            sandboxId: rec.sandboxId,
            lastEventId: -1,
          });
          try {
            const db = getDB();
            await db.detached_runs.update(row.id, {
              sandbox_id: rec.sandboxId,
              updated_at: Date.now(),
            });
          } catch {
            // best-effort Dexie sandbox_id update
          }
        }
        if (rec.workspaceRestored) {
          mirrorRecord("RECOVERING", "Restoring workspace", { heartbeatAt: Date.now() });
          input.onProgress?.({
            status: "running",
            stage: "Restoring workspace",
          });
        }
        mirrorRecord("RECOVERING", "Continuing execution", { heartbeatAt: Date.now() });
        input.onProgress?.({
          status: "running",
          stage: "Continuing execution",
        });
        logInfo(
          "detached-run",
          `E2B recovery succeeded (${rec.mode}, trigger=${triggerReason}, attempt=${rec.recoveryAttempt}, sandbox=${rec.sandboxId ?? "same"})`,
        );
        return { recovered: true, exhausted: false };
      }
      return {
        recovered: false,
        exhausted: rec.exhausted === true || recoveryAttempts >= MAX_CLIENT_RECOVERY_ATTEMPTS || rec.reason === "cancelled_by_user" || rec.reason === "no_persisted_checkpoint",
        error: rec.error,
      };
    } catch (err) {
      return {
        recovered: false,
        exhausted: recoveryAttempts >= MAX_CLIENT_RECOVERY_ATTEMPTS,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  try {
    for (;;) {
      if (input.isCancelled()) return { status: "completed", cancelled: true };
      if (input.isPaused?.()) {
        noSandboxStreak = 0;
        deadStreak = 0;
        deadWhileRunningStreak = 0;
        // BACKGROUND-TAB WAKE (PRD §6/§7): the paused sleep is wake-raceable
        // so returning to the tab polls immediately instead of at the next
        // throttled tick.
        await sleepPollOrWake(5000);
        continue;
      }
      await sleepPollOrWake(firstPoll ? ADOPT_FIRST_POLL_MS : ADOPT_POLL_MS);
      firstPoll = false;
      if (input.isCancelled()) return { status: "completed", cancelled: true };

      let res: AgentStatusResponse;
      try {
        res = row.exec_id
          ? execGetToStatusResponse(
              await client.execGet(row.exec_id, { includeHistory: false }),
            )
          : await client.agentStatus({ includeHistory: false });
      } catch {
        continue; // transient — the next poll retries
      }

      if (res.noSandbox) {
        mirrorRecord("RECONNECTING", "Recovering sandbox");
        input.onProgress?.({
          status: "running",
          stage: "Recovering sandbox",
        });
        noSandboxStreak++;
        // Trigger automatic E2B recovery after a brief grace window (2 polls)
        // instead of letting the execution auto-stop!
        if (row.exec_id && noSandboxStreak >= 2 && recoveryAttempts < MAX_CLIENT_RECOVERY_ATTEMPTS) {
          const rec = await attemptE2BRecovery("no_sandbox");
          if (rec.recovered) {
            noSandboxStreak = 0;
            deadWhileRunningStreak = 0;
            deadStreak = 0;
            continue;
          }
          if (rec.exhausted) {
            return await finishLanding(
              "failed",
              rec.error ??
                "The sandbox could not be recovered after bounded recovery attempts. Any completed work above has been preserved.",
              Date.now(),
            );
          }
        }
        if (noSandboxStreak >= ADOPT_NO_SANDBOX_GRACE) {
          return await finishLanding(
            "failed",
            "The sandbox could not be reached after reconnection attempts — it may have reset or expired. Any completed work above has been preserved.",
            Date.now(),
          );
        }
        continue;
      }
      noSandboxStreak = 0;

      const st = res.status?.status ?? null;
      if (st === "running" || st === "starting") {
        if (res.status?.stage === "queued") {
          deadWhileRunningStreak = 0;
          deadStreak = 0;
          if (++queuedStreak >= ADOPT_QUEUED_GRACE) {
            return {
              status: "failed",
              error:
                "The execution stayed queued past the concurrency limit for 15 minutes — try again or let the running tasks finish first.",
              cancelled: false,
            };
          }
          input.onProgress?.(res.status!);
          continue;
        }
        queuedStreak = 0;
        const isRecoveringStage =
          typeof res.status?.stage === "string" &&
          /recover|relaunch|restor|continuing/i.test(res.status.stage);
        if (res.runnerAlive || isRecoveringStage) {
          deadWhileRunningStreak = 0;
        } else {
          deadWhileRunningStreak++;
          if (
            row.exec_id &&
            deadWhileRunningStreak >= 2 &&
            recoveryAttempts < MAX_CLIENT_RECOVERY_ATTEMPTS
          ) {
            const rec = await attemptE2BRecovery("dead_runner");
            if (rec.recovered) {
              deadWhileRunningStreak = 0;
              deadStreak = 0;
              continue;
            }
            if (rec.exhausted) {
              return await finishLanding(
                "failed",
                rec.error ??
                  "The sandbox runner process stopped mid-run and recovery attempts were exhausted. Here is the work completed before it stopped.",
                res.status?.finished_at ?? res.status?.last_update ?? null,
              );
            }
          }
          if (deadWhileRunningStreak >= ADOPT_DEAD_WHILE_RUNNING_GRACE) {
            return await finishLanding(
              "failed",
              "The sandbox runner process stopped mid-run (its status still said 'running'). Here is the work it completed before it stopped.",
              res.status?.finished_at ?? res.status?.last_update ?? null,
            );
          }
        }
        deadStreak = 0;
        if (stalled(res.status?.last_progress_at ?? null)) {
          return await finishLanding(
            "failed",
            "The execution stopped making progress (its runner was alive but no longer advancing — a dead connection or a hung operation). Here is the work it completed before it stalled.",
            res.status?.last_progress_at ?? res.status?.last_update ?? null,
          );
        }
        mirrorRecord(
          res.status?.stage === "tool" ? "WAITING_FOR_TOOL" : "RUNNING",
          res.status?.stage ?? "running",
          {
            lastEventSeq: res.status?.last_event_id ?? 0,
            heartbeatAt: res.status?.last_update ?? Date.now(),
            lastProgressAt: res.status?.last_progress_at ?? Date.now(),
          },
        );
        input.onProgress?.(res.status!);
        continue;
      }
      if (st === "completed" || st === "failed" || st === "stopped") {
        return await finishLanding(
          st,
          res.status?.error ?? null,
          res.status?.finished_at ?? res.status?.last_update ?? null,
        );
      }

      // No status file — the runner is only alive if pgrep says so.
      if (res.runnerAlive) {
        deadStreak = 0;
        continue;
      }
      if (++deadStreak >= ADOPT_DEAD_GRACE) {
        return await finishLanding("failed", "the sandbox runner vanished before producing a status");
      }
    }
  } finally {
    closeStream?.();
  }
}

/** The seed window for a detached turn over the FLAT conversation rows
 *  (message-simplification PRD — regenerate + edit & send):
 *    · reuse (reuseUserMessageId — regenerate AND edit): everything
 *      STRICTLY BEFORE the reused user prompt. The stale reply never
 *      re-enters the model's context — Response A can never be replayed
 *      into Response B — and for an edit the reused row itself already
 *      carries the edited content (the runner gets it as the prompt);
 *    · normal send: the full list (append semantics).
 *  A reuse id that is not in the list (stale/legacy) degrades to the full
 *  list — never an empty seed for an ordinary send. */
export function buildDetachedSeedRows<T extends { id: string }>(
  activeRows: T[],
  opts: { reuseUserMessageId?: string | null },
): T[] {
  if (opts.reuseUserMessageId) {
    const at = activeRows.findIndex((r) => r.id === opts.reuseUserMessageId);
    if (at >= 0) return activeRows.slice(0, at);
  }
  return activeRows;
}

// ---------------------------------------------------------------------------
// PERSISTENT AGENT MEMORY (2026-12-26 PRD — "the AI forgets everything
// after every response"): the next background submission used to carry ONLY
// {role, content} text — the tool calls and results the assistant made in
// earlier turns (stored as parts on the DB rows for the UI cards) were
// DROPPED at dispatch, so every message started a context-isolated
// execution: the model re-read Onyx.md, re-discovered files, re-ran
// research. buildDetachedHistory renders each assistant row's tool parts
// into compact activity blocks appended to its text, so the model's own
// prior work re-enters its context. Plain text (not tool_call messages) —
// every gateway accepts it and no foreign tool_call ids need replaying.
// ---------------------------------------------------------------------------

/** Per-tool-result excerpt rendered into the seed (enough to remember WHAT
 * was found; the sandbox still holds the full files). */
const TOOL_RESULT_EXCERPT_CHARS = 500;
/** Per assistant row — keeps even a 30-part mega-turn inside the seed cap. */
const TOOL_BLOCKS_PER_ROW = 8;
/** Total extra budget per row before the tool blocks are cut off. */
const TOOL_BLOCKS_TOTAL_CHARS = 4_000;

function stringifyToolValue(value: unknown, maxChars: number): string {
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

export interface DetachedHistoryRow {
  id?: string;
  role: string;
  content?: string | null;
  parts?: Array<{
    type?: string;
    content?: string;
    toolCall?: {
      name?: string;
      args?: Record<string, unknown>;
      result?: unknown;
      status?: string;
    };
  }> | null;
}

/** One compact tool-activity block: `[Tool read_file {path: Onyx.md} → …]`. */
export function renderToolBlock(
  tc: NonNullable<DetachedHistoryRow["parts"]>[number]["toolCall"],
): string | null {
  if (!tc?.name) return null;
  const args = tc.args ? ` ${stringifyToolValue(tc.args, 160)}` : "";
  const status = tc.status === "error" ? " (error)" : "";
  const result =
    tc.result === undefined || tc.result === null
      ? status || " (no result)"
      : ` → ${stringifyToolValue(tc.result, TOOL_RESULT_EXCERPT_CHARS)}`;
  return `[Tool ${tc.name}${args}${result}]`;
}

/** Map conversation rows to the submission's history, preserving prior tool
 * activity. User rows pass through untouched; assistant rows carry their
 * tool blocks. Bounded so a large chat never bloats the run config. */
export function buildDetachedHistory(
  rows: DetachedHistoryRow[],
): Array<{ role: string; content: string }> {
  return rows.map((r) => {
    const base = (r.content ?? "").slice(0, SEED_MAX_MESSAGE_CHARS);
    if (r.role !== "assistant" || !r.parts?.length) {
      return { role: r.role, content: base };
    }
    const blocks: string[] = [];
    let budget = TOOL_BLOCKS_TOTAL_CHARS;
    for (const part of r.parts) {
      if (part?.type !== "tool") continue;
      const block = renderToolBlock(part.toolCall);
      if (!block) continue;
      if (blocks.length >= TOOL_BLOCKS_PER_ROW || budget <= 0) break;
      budget -= block.length;
      blocks.push(block);
    }
    if (!blocks.length) return { role: r.role, content: base };
    const activity = `\n\n${blocks.join("\n")}`;
    return {
      role: r.role,
      content: `${base.slice(0, Math.max(0, SEED_MAX_MESSAGE_CHARS - activity.length))}${activity}`,
    };
  });
}

/** Assemble a run's final answer text from its DURABLE event log
 *  (events.jsonl — append-immediate, written by the runner inside the
 *  sandbox; independent of chat_history.json AND of the browser
 *  checkpointer's throttled writes). PRD §3 "completion validation": a
 *  missing history fetch is NEVER proof that no response was produced —
 *  the event log is the authoritative streaming record.
 *
 *  FIELD NOTE: the runner's response.delta records carry the chunk on
 *  `data.text` (the SSE mapper renames it to `content` for the processor
 *  vocabulary). Read BOTH — the raw event log (exec_events) uses `text`,
 *  and any future/proxy shape using `content` still assembles. */
/** Append a delta piece while guarding against exact duplicate replays
 *  (e.g. a provider retry or chunk re-delivery repeating the same prefix). */
function appendDedupDelta(buf: string, piece: string): string {
  if (!piece) return buf;
  if (piece.length >= 24 && buf.endsWith(piece)) return buf;
  return buf + piece;
}

/** Assemble ONLY the final non-tool round's answer text from the durable event
 *  log (events.jsonl). Intermediate narration emitted BEFORE tool calls and
 *  aborted partial deltas before a provider retry are NEVER stitched onto the
 *  final answer. */
export function assembleTextFromEvents(
  events: Array<{ type?: string; data?: unknown } | null | undefined>,
): string {
  let currentRoundText = "";
  let sawAnyTool = false;
  let lastRoundHadTool = false;
  for (const ev of events) {
    if (!ev) continue;
    if (ev.type === "round.started") {
      currentRoundText = "";
      lastRoundHadTool = false;
      continue;
    }
    if (ev.type === "provider.request_retry") {
      currentRoundText = "";
      continue;
    }
    if (ev.type === "tool.started" || ev.type === "tool.result") {
      sawAnyTool = true;
      lastRoundHadTool = true;
      currentRoundText = "";
      continue;
    }
    if (ev.type !== "response.delta") continue;
    const chunk = ev.data as { text?: unknown; content?: unknown } | undefined;
    const piece =
      typeof chunk?.text === "string"
        ? chunk.text
        : typeof chunk?.content === "string"
          ? chunk.content
          : "";
    currentRoundText = appendDedupDelta(currentRoundText, piece);
    // FINAL-TAIL RECOVERY (PRD §4): text arriving AFTER a tool call is the
    // final answer segment, NOT an aborted tool round — clear the tool
    // marker so the answer survives. The old code kept lastRoundHadTool
    // through post-tool text and returned "" for every run whose answer
    // streamed after a mid-round tool (the "response not showing" /
    // repeat-the-question failure class: the answer was assembled away, so
    // the next turn re-asked what had already been done).
    if (piece) lastRoundHadTool = false;
  }
  // Only a segment that ENDED on tool calls (tool calls with no final text
  // after them) is an incomplete round — its buffered text is narration of
  // an in-flight loop, not an answer.
  if (sawAnyTool && lastRoundHadTool) return "";
  return currentRoundText;
}

/** Assemble the run's CHAIN OF THOUGHT from the durable event log, discarding
 *  aborted retry attempts and separating distinct rounds cleanly. */
export function assembleThinkingFromEvents(
  events: Array<{ type?: string; data?: unknown } | null | undefined>,
): string {
  const rounds: string[] = [];
  let current = "";
  for (const ev of events) {
    if (!ev) continue;
    if (ev.type === "round.started") {
      if (current.trim()) rounds.push(current.trim());
      current = "";
      continue;
    }
    if (ev.type === "provider.request_retry") {
      current = "";
      continue;
    }
    if (ev.type !== "reasoning.delta") continue;
    const chunk = ev.data as { text?: unknown; reasoning?: unknown; content?: unknown } | undefined;
    const piece =
      typeof chunk?.text === "string"
        ? chunk.text
        : typeof chunk?.reasoning === "string"
          ? chunk.reasoning
          : typeof chunk?.content === "string"
            ? chunk.content
            : "";
    current = appendDedupDelta(current, piece);
  }
  if (current.trim()) rounds.push(current.trim());
  return rounds.join("\n\n");
}

/** Assemble the run's TOOL CARDS from the durable event log using real runner
 *  timestamps (never Date.now() for endedAt, so away-gaps never fake hours). */
export function assembleToolPartsFromEvents(
  events: Array<{ type?: string; data?: unknown; ts?: number } | null | undefined>,
): MessagePart[] {
  const results = new Map<string, { text: string; ts: number | null; isError: boolean }>();
  for (const ev of events) {
    if (!ev || ev.type !== "tool.result") continue;
    const d = ev.data as { call_id?: unknown; result?: unknown; ok?: unknown; error?: unknown } | undefined;
    const id = typeof d?.call_id === "string" ? d.call_id : "";
    if (!id) continue;
    const text = typeof d?.result === "string" ? d.result : JSON.stringify(d?.result ?? "");
    results.set(id, {
      text,
      ts: normalizeTsMs(ev.ts),
      isError: d?.ok === false || typeof d?.error === "string" || text.startsWith("error:"),
    });
  }
  const parts: MessagePart[] = [];
  const seenIds = new Set<string>();
  for (const ev of events) {
    if (!ev || ev.type !== "tool.started") continue;
    const d = ev.data as { call_id?: unknown; name?: unknown; args?: unknown } | undefined;
    const id = typeof d?.call_id === "string" ? d.call_id : "";
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const res = results.get(id);
    const startedAt = normalizeTsMs(ev.ts) ?? res?.ts ?? Date.now();
    const endedAt = res
      ? (res.ts !== null && res.ts >= startedAt ? res.ts : startedAt)
      : startedAt;
    const toolCall: ToolCall = {
      id,
      name: typeof d?.name === "string" ? d.name : "unknown",
      args:
        d && typeof d.args === "object" && d.args !== null
          ? (d.args as Record<string, unknown>)
          : {},
      result: res ? res.text : "Interrupted before result",
      status: res ? (res.isError ? "error" : "completed") : "error",
      startedAt,
      endedAt,
    };
    parts.push({ id: `part_${nanoid(8)}`, type: "tool", toolCall });
  }
  // Preserve orphan tool.result entries whose tool.started was missing
  for (const ev of events) {
    if (!ev || ev.type !== "tool.result") continue;
    const d = ev.data as { call_id?: unknown; name?: unknown } | undefined;
    const id = typeof d?.call_id === "string" ? d.call_id : "";
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const res = results.get(id);
    if (!res) continue;
    const stamp = res.ts ?? Date.now();
    parts.push({
      id: `part_${nanoid(8)}`,
      type: "tool",
      toolCall: {
        id,
        name: typeof d?.name === "string" ? d.name : "tool",
        args: {},
        result: res.text,
        status: res.isError ? "error" : "completed",
        startedAt: stamp,
        endedAt: stamp,
      },
    });
  }
  return parts;
}

/** Assemble the FULL chronological parts timeline from events.jsonl:
 *  thinking blocks (with real roundStartedAt + reasoningEndedAt), intermediate
 *  pre-tool narration seated BEFORE its tool cards (so it stays inside
 *  ActivityBar and NEVER leaks outside), tool cards with real timestamps, and
 *  ONLY the final tool-less round's text at the end. */
export function assembleChronologicalPartsFromEvents(
  events: Array<{ type?: string; data?: unknown; ts?: number } | null | undefined>,
): { parts: MessagePart[]; finalText: string; thinking: string } {
  const toolResults = new Map<string, { text: string; ts: number | null; isError: boolean }>();
  for (const ev of events) {
    if (!ev || ev.type !== "tool.result") continue;
    const d = ev.data as { call_id?: unknown; result?: unknown; ok?: unknown; error?: unknown } | undefined;
    const id = typeof d?.call_id === "string" ? d.call_id : "";
    if (!id) continue;
    const text = typeof d?.result === "string" ? d.result : JSON.stringify(d?.result ?? "");
    toolResults.set(id, {
      text,
      ts: normalizeTsMs(ev.ts),
      isError: d?.ok === false || typeof d?.error === "string" || text.startsWith("error:"),
    });
  }

  const parts: MessagePart[] = [];
  const thinkingChunks: string[] = [];
  let round = 1;
  let roundThinking = "";
  let roundThinkingStart: number | null = null;
  let roundThinkingEnd: number | null = null;
  let roundText = "";
  let roundHadTool = false;

  const flushThinking = (endTs?: number | null) => {
    const trimmed = roundThinking.trim();
    if (!trimmed) {
      roundThinking = "";
      roundThinkingStart = null;
      roundThinkingEnd = null;
      return;
    }
    thinkingChunks.push(trimmed);
    const start = roundThinkingStart ?? normalizeTsMs(endTs) ?? Date.now();
    const end = roundThinkingEnd ?? normalizeTsMs(endTs) ?? start;
    parts.push({
      id: `part_${nanoid(8)}`,
      type: "thinking",
      content: trimmed,
      round,
      roundStartedAt: start,
      reasoningEndedAt: Math.max(start, end),
    });
    roundThinking = "";
    roundThinkingStart = null;
    roundThinkingEnd = null;
  };

  const flushIntermediateText = () => {
    const trimmed = roundText.trim();
    if (trimmed) {
      parts.push({
        id: `part_${nanoid(8)}`,
        type: "text",
        content: trimmed,
        round,
      });
    }
    roundText = "";
  };

  const seenToolIds = new Set<string>();
  for (const ev of events) {
    if (!ev) continue;
    const evTs = normalizeTsMs(ev.ts);
    if (ev.type === "round.started") {
      flushThinking(evTs);
      if (roundHadTool) {
        roundText = "";
      } else if (roundText.trim()) {
        flushIntermediateText();
      }
      round++;
      roundHadTool = false;
      continue;
    }
    if (ev.type === "provider.request_retry") {
      roundThinking = "";
      roundThinkingStart = null;
      roundThinkingEnd = null;
      roundText = "";
      continue;
    }
    if (ev.type === "reasoning.delta") {
      const chunk = ev.data as { text?: unknown; reasoning?: unknown; content?: unknown } | undefined;
      const piece =
        typeof chunk?.text === "string"
          ? chunk.text
          : typeof chunk?.reasoning === "string"
            ? chunk.reasoning
            : typeof chunk?.content === "string"
              ? chunk.content
              : "";
      if (piece) {
        if (roundThinkingStart === null) roundThinkingStart = evTs;
        if (evTs !== null) roundThinkingEnd = evTs;
        roundThinking = appendDedupDelta(roundThinking, piece);
      }
      continue;
    }
    if (ev.type === "response.delta") {
      const chunk = ev.data as { text?: unknown; content?: unknown } | undefined;
      const piece =
        typeof chunk?.text === "string"
          ? chunk.text
          : typeof chunk?.content === "string"
            ? chunk.content
            : "";
      if (piece) {
        flushThinking(evTs);
        roundText = appendDedupDelta(roundText, piece);
      }
      continue;
    }
    if (ev.type === "tool.started") {
      flushThinking(evTs);
      if (roundText.trim()) flushIntermediateText();
      roundHadTool = true;
      const d = ev.data as { call_id?: unknown; name?: unknown; args?: unknown } | undefined;
      const id = typeof d?.call_id === "string" ? d.call_id : "";
      if (!id || seenToolIds.has(id)) continue;
      seenToolIds.add(id);
      const res = toolResults.get(id);
      const startedAt = evTs ?? res?.ts ?? Date.now();
      const endedAt = res
        ? (res.ts !== null && res.ts >= startedAt ? res.ts : startedAt)
        : startedAt;
      const toolCall: ToolCall = {
        id,
        name: typeof d?.name === "string" ? d.name : "unknown",
        args:
          d && typeof d.args === "object" && d.args !== null
            ? (d.args as Record<string, unknown>)
            : {},
        result: res ? res.text : "Interrupted before result",
        status: res ? (res.isError ? "error" : "completed") : "error",
        startedAt,
        endedAt,
      };
      parts.push({ id: `part_${nanoid(8)}`, type: "tool", toolCall });
    }
  }

  for (const ev of events) {
    if (!ev || ev.type !== "tool.result") continue;
    const d = ev.data as { call_id?: unknown; name?: unknown } | undefined;
    const id = typeof d?.call_id === "string" ? d.call_id : "";
    if (!id || seenToolIds.has(id)) continue;
    seenToolIds.add(id);
    const res = toolResults.get(id);
    if (!res) continue;
    const stamp = res.ts ?? Date.now();
    parts.push({
      id: `part_${nanoid(8)}`,
      type: "tool",
      toolCall: {
        id,
        name: typeof d?.name === "string" ? d.name : "tool",
        args: {},
        result: res.text,
        status: res.isError ? "error" : "completed",
        startedAt: stamp,
        endedAt: stamp,
      },
    });
  }

  flushThinking(null);
  const finalText = roundHadTool ? "" : roundText.trim();
  if (finalText) {
    parts.push({ id: `part_${nanoid(8)}`, type: "text", content: finalText, round });
  }
  return {
    parts,
    finalText,
    thinking: thinkingChunks.join("\n\n"),
  };
}

/** Terminal landing shared by adoptDetachedRun: fetch the full history,
 *  convert the new slice, write it into the bubble (or append), settle the
 *  Dexie row + store + pause-exemption flag. */
// ── STREAMED-EVIDENCE MERGE (the "response replaced ~0.5s after landing"
//    fix) ──────────────────────────────────────────────────────────────────
//
// The landing's preserve-the-streamed-message rule used to read ONE source:
// the bubble's Dexie row. That row is written by the throttled checkpointer
// (~2.5s) and flushed once by flushBeforeLand — but that flush is
// best-effort and can silently skip, and a FAST run can complete before the
// FIRST throttled tick ever fired. An empty row + an empty/failed history
// fetch then landed the no-response placeholder line over
// a full answer the user had just watched stream. The fix: the execution
// store (what the UI actually rendered) is an independent evidence source,
// and the landing keeps the richest of each field.

/** One source's snapshot of the streamed assistant message. */
export interface StreamedEvidence {
  content: string;
  thinking: string;
  parts: import("@/types").MessagePart[];
}

/** Field-wise keep-the-richest merge of the row's and the live store's
 *  streamed state. All-empty inputs mean NO evidence → null (the honest
 *  empty-response line stays reachable exactly then). Exported for the
 *  landing-regression suite. */
export function mergeStreamedEvidence(
  row: StreamedEvidence | null,
  live: StreamedEvidence | null,
): StreamedEvidence | null {
  const evidenceless = (e: StreamedEvidence) =>
    !e.content.trim() && !e.thinking.trim() && e.parts.length === 0;
  if (row && live) {
    if (evidenceless(row) && evidenceless(live)) return null;
    if (evidenceless(live)) return row;
    if (evidenceless(row)) return live;
    return {
      content: live.content.length >= row.content.length ? live.content : row.content,
      thinking: live.thinking.length >= row.thinking.length ? live.thinking : row.thinking,
      parts: live.parts.length >= row.parts.length ? live.parts : row.parts,
    };
  }
  const single = row ?? live;
  if (!single || evidenceless(single)) return null;
  return single;
}

/** Read the caller's live streamed state defensively — a throwing getter
 *  must never break the landing. */
function readLiveStreamedEvidence(
  input: AdoptDetachedRunInput,
): StreamedEvidence | null {
  try {
    const live = input.getLiveStreamedState?.();
    if (!live) return null;
    return {
      content: (live.content ?? "").trim(),
      thinking: (live.thinking ?? "").trim(),
      parts: live.parts ?? [],
    };
  } catch {
    return null;
  }
}

async function landDetachedRun(
  input: AdoptDetachedRunInput,
  row: DetachedRunRow,
  finalStatus: "completed" | "failed" | "stopped",
  runnerError: string | null,
  knownSandboxCompletedAt: number | null = null,
): Promise<AdoptDetachedRunResult> {
  const client = await chatE2BClient(input.userId, input.conversationId);
  let history: SandboxHistoryMessage[] = [];
  let sandboxTodos: unknown[] | null = null;
  let sandboxCompletedAt: number | null = normalizeTsMs(knownSandboxCompletedAt);
  if (client) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (row.exec_id) {
          const full = await client.execGet(row.exec_id, { includeHistory: true });
          history = Array.isArray(full.history)
            ? (full.history as SandboxHistoryMessage[])
            : [];
          sandboxTodos = (full.sandboxTodos as unknown[] | null) ?? null;
          const fullAny = full as unknown as {
            result?: { finished_at?: number; completed_at?: number } | null;
            meta?: { finished_at?: number; updated_at?: number } | null;
            status?: { finished_at?: number; updated_at?: number } | null;
          };
          const cand =
            normalizeTsMs(fullAny.result?.finished_at) ??
            normalizeTsMs(fullAny.result?.completed_at) ??
            normalizeTsMs(fullAny.status?.finished_at) ??
            normalizeTsMs(fullAny.meta?.finished_at) ??
            normalizeTsMs(fullAny.status?.updated_at) ??
            normalizeTsMs(fullAny.meta?.updated_at);
          if (cand !== null) sandboxCompletedAt = cand;
        } else {
          const full = await client.agentStatus({ includeHistory: true });
          history = full.history ?? [];
          sandboxTodos = full.sandboxTodos ?? null;
          const cand =
            normalizeTsMs(full.status?.finished_at) ??
            normalizeTsMs(full.status?.last_update);
          if (cand !== null) sandboxCompletedAt = cand;
        }
        if (history.length > 0 || finalStatus !== "completed" || attempt === 2) break;
        await new Promise((r) => setTimeout(r, 700));
      } catch {
        if (attempt < 2) await new Promise((r) => setTimeout(r, 700));
      }
    }
  }

  // TASK PREVIEW (the See-Raw PRD): derive the execution summary from the
  // execution's OWN recorded state — result + events (rounds + file
  // artifacts from recorded tool calls) + the row's association. Exec lane
  // only; legacy rows land without a summary (nothing fabricated).
  let fetchedEvents: Array<{ type?: string; data?: unknown; ts?: number }> = [];
  let execSummary: import("@/types/chat").ExecSummary | null = null;
  if (row.exec_id && client) {
    try {
      const evs = await client.execEvents(row.exec_id, -1);
      fetchedEvents = Array.isArray(evs.events) ? evs.events : [];
      const rounds = fetchedEvents.filter((e) => e.type === "round.started").length;
      const files = fetchedEvents
        .filter(
          (e) =>
            e.type === "tool.started" &&
            (e.data as { name?: string } | undefined)?.name === "create_file",
        )
        .map(
          (e) =>
            ((e.data as { args?: { path?: string } } | undefined)?.args ?? {}).path ?? "",
        )
        .filter(Boolean)
        .slice(0, 20);
      const toolCount = fetchedEvents.filter((e) => e.type === "tool.result").length;
      const summaryTiming = resolveRunTiming({
        rowStartedAt: row.started_at,
        sandboxCompletedAt,
        events: fetchedEvents,
      });
      execSummary = {
        execId: row.exec_id,
        sandboxId: row.sandbox_id,
        state: finalStatus,
        startedAt: summaryTiming.startedAt,
        durationMs: summaryTiming.durationMs,
        rounds,
        toolCount,
        files,
        error: finalStatus === "failed" ? runnerError : null,
      };
    } catch {
      // best-effort — the summary is a convenience, never a landing gate
    }
  }

  const newSlice = sliceNewRunMessages(history, row.seed_count);
  const converted = convertHistoryToAssistantMessage(
    newSlice,
    sandboxCompletedAt ?? row.started_at,
  );
  const hasAssistantText = Boolean(converted.content.trim());

  let eventText = "";
  let eventThinking = "";
  let eventToolResults = 0;
  let eventToolParts: MessagePart[] = [];
  let eventChronoParts: MessagePart[] = [];
  if (fetchedEvents.length > 0) {
    const assembled = assembleChronologicalPartsFromEvents(fetchedEvents);
    eventText = assembled.finalText.trim();
    eventThinking = assembled.thinking.trim();
    eventChronoParts = assembled.parts;
    eventToolParts = assembleToolPartsFromEvents(fetchedEvents);
    eventToolResults = fetchedEvents.filter((e) => e?.type === "tool.result").length;
  }

  // PRESERVE-THE-STREAMED-MESSAGE (the "(the run finished without a final
  // message)" wipe fix): the history fetch can still come back without the
  // run's text (a sibling run in the shared sandbox rewrote
  // chat_history.json, or both fetch attempts failed) — but the bubble row
  // HOLDS the run's real generated state: the checkpointer cached the
  // replayed content, reasoning blocks and tool cards into it the whole
  // time. NEVER replace that with an empty/placeholder message. When the
  // history has no final text, settle the EXISTING streamed state in place
  // and only fall back to the history conversion when the bubble is empty
  // too.
  let preserveExisting = false;
  let streamedToolParts: MessagePart[] = [];
  let bubbleContent = "";
  let bubbleThinking = "";
  // BEST-STATE EVIDENCE (the "~0.5s wipe"): row ∪ live-store, field-wise
  // richest. The live store is INDEPENDENT of the flushBeforeLand
  // round-trip — a failed/absent final checkpoint no longer empties the
  // evidence and fires the no-response line.
  let bestStreamed: StreamedEvidence | null = null;
  if (input.messageId) {
    let rowEvidence: StreamedEvidence = { content: "", thinking: "", parts: [] };
    try {
      const { conversationService: cs } = await import("@/lib/services");
      const bubbleRow = (await cs.getMessagesTail(input.conversationId, 60, input.userId)).find(
        (r) => r.id === input.messageId,
      );
      const existingParts =
        ((bubbleRow as { parts?: MessagePart[] | null } | null)?.parts ?? []);
      const rowContent = ((bubbleRow as { content?: string } | null)?.content ?? "").trim();
      // The reasoning ALSO lives in thinking PARTS (the live stream's
      // shape) — a bubble can hold zero thinking-string and still carry
      // full reasoning blocks as parts (appendThinkingDelta writes those).
      let rowThinking = (
        (bubbleRow as { thinking?: string | null } | null)?.thinking ?? ""
      ).trim();
      const partThinking = existingParts
        .filter((p) => p.type === "thinking")
        .map((p) => (p.content ?? "").trim())
        .join("");
      if (partThinking.length > rowThinking.length) rowThinking = partThinking;
      rowEvidence = { content: rowContent, thinking: rowThinking, parts: existingParts };
    } catch {
      // best-effort — the live store below is an independent source
    }
    bestStreamed = mergeStreamedEvidence(rowEvidence, readLiveStreamedEvidence(input));
    if (bestStreamed) {
      bubbleContent = bestStreamed.content;
      bubbleThinking = bestStreamed.thinking;
      streamedToolParts = bestStreamed.parts.filter((p) => p.type === "tool");
      // Tool-call preservation guard: if the streamed/checkpointed parts lost
      // tool cards that exist in the durable event log, recover them before
      // any trailing answer text so tool calls never disappear after refresh/cut.
      if (streamedToolParts.length < eventToolParts.length) {
        const existingToolIds = new Set(
          streamedToolParts.map((p) => p.toolCall?.id).filter((id): id is string => Boolean(id)),
        );
        const missingToolParts = eventToolParts.filter(
          (p) => p.toolCall?.id && !existingToolIds.has(p.toolCall.id),
        );
        if (missingToolParts.length > 0) {
          const lastIdx = bestStreamed.parts.length - 1;
          const hasTrailingText = lastIdx >= 0 && bestStreamed.parts[lastIdx]?.type === "text";
          bestStreamed = {
            ...bestStreamed,
            parts: hasTrailingText
              ? [
                  ...bestStreamed.parts.slice(0, lastIdx),
                  ...missingToolParts,
                  bestStreamed.parts[lastIdx]!,
                ]
              : [...bestStreamed.parts, ...missingToolParts],
          };
          streamedToolParts = bestStreamed.parts.filter((p) => p.type === "tool");
        }
      }
    }
    if (!hasAssistantText && (bubbleContent || (bestStreamed?.parts.length ?? 0) > 0)) {
      preserveExisting = true;
    }
  }

  // STALE-PRESERVE GUARD (the tail-loss backstop): the event log is the
  // AUTHORITATIVE record of everything the runner streamed — text AND
  // reasoning. If the persisted bubble holds a TRUNCATED copy of it (the
  // SSE bridge was still delivering the tail when the final flush fired,
  // or a throttled checkpoint lost the race), settling in place would
  // persist the shorter intermediate version FOREVER — the reported
  // "the last parts of the response are missing" and the reported
  // "delete all the reasoning and normal generated text, keeps only the
  // tool call" (a mid-replay checkpoint holds the tool cards but not the
  // trailing text/reasoning deltas). When the durable log proves
  // meaningfully more EVIDENCE than the bubble holds, do NOT preserve:
  // the event-log assembly below lands the full answer with the bubble's
  // tool cards (PRD §3C — never settle for a shorter intermediate version
  // of a longer response).
  if (preserveExisting && !hasAssistantText && (eventText || eventThinking)) {
    const bubbleEvidence = bubbleContent.length + bubbleThinking.length;
    const logEvidence = eventText.length + eventThinking.length;
    if (bubbleEvidence + 24 < logEvidence) {
      preserveExisting = false;
    }
  }

  // Honest closing copy for runs that never produced a final message.
  let content = converted.content;
  let parts: MessagePart[] = converted.parts;
  let thinking = converted.thinking;

  // TOOL RECOVERY WHEN HISTORY HAS TEXT: if chat_history.json flattened or
  // omitted tool calls (WIRE_SANITIZE, seed_count drift, cut mid-tool), the
  // durable event log still holds every tool.started/tool.result in order.
  if (hasAssistantText && !preserveExisting && eventToolParts.length > converted.toolCalls.length) {
    const eventHasTools = eventChronoParts.some((p) => p.type === "tool");
    if (eventHasTools) {
      const recovered = [...eventChronoParts];
      const trimmedContent = content.trim();
      const lastIdx = recovered.length - 1;
      if (trimmedContent) {
        if (lastIdx >= 0 && recovered[lastIdx]?.type === "text") {
          if (trimmedContent.length >= (recovered[lastIdx]!.content ?? "").length) {
            recovered[lastIdx] = { ...recovered[lastIdx]!, content: trimmedContent };
          }
        } else {
          recovered.push({ id: `part_${nanoid(8)}`, type: "text", content: trimmedContent });
        }
      }
      parts = recovered;
      if (!thinking.trim() && eventThinking) thinking = eventThinking;
    } else {
      const existingToolIds = new Set(
        parts
          .filter((p) => p.type === "tool" && p.toolCall?.id)
          .map((p) => p.toolCall!.id),
      );
      const missingTools = eventToolParts.filter(
        (p) => p.toolCall?.id && !existingToolIds.has(p.toolCall.id),
      );
      if (missingTools.length > 0) {
        const lastIdx = parts.length - 1;
        const hasTrailingText = lastIdx >= 0 && parts[lastIdx]?.type === "text";
        parts = hasTrailingText
          ? [...parts.slice(0, lastIdx), ...missingTools, parts[lastIdx]!]
          : [...parts, ...missingTools];
      }
    }
  }

  // EVENT-LOG ASSEMBLY — UNGATED (the "empty response replaced the real
  // one" fix): the history fetch can fail WHOLESALE (converted empty) or
  // lose only the final text while keeping tool results — in BOTH shapes
  // the durable event log holds the streamed answer. Assemble it ahead of
  // whatever tool evidence exists (the history conversion's parts, else
  // the streamed bubble's), so the empty-response line can NEVER fire
  // while real output exists in any durable source. The assembled
  // REASONING rides as a thinking part + the thinking string — the same
  // shape the live stream produced, so the reasoning panel renders it
  // identically after the landing.
  if (!hasAssistantText && !preserveExisting && (eventText || eventThinking || eventChronoParts.length > 0)) {
    if (converted.parts.length === 0 && eventChronoParts.length > 0) {
      parts = eventChronoParts;
      content = eventText;
      if (eventThinking) thinking = eventThinking;
    } else {
      const toolEvidence: MessagePart[] =
        converted.parts.length > 0
          ? converted.parts
          : streamedToolParts.length > 0
            ? streamedToolParts
            : eventToolParts;
      const evidenceHasThinking = toolEvidence.some((p) => p.type === "thinking");
      const fallbackStamp = sandboxCompletedAt ?? row.started_at;
      const thinkingPart: MessagePart[] =
        eventThinking && !evidenceHasThinking
          ? [
              {
                id: `part_${nanoid(8)}`,
                type: "thinking" as const,
                content: eventThinking,
                round: 1,
                roundStartedAt: fallbackStamp,
                reasoningEndedAt: fallbackStamp,
              },
            ]
          : [];
      const textPart: MessagePart[] = eventText
        ? [{ id: `part_${nanoid(8)}`, type: "text", content: eventText }]
        : [];
      parts = [...thinkingPart, ...toolEvidence, ...textPart];
      content = eventText || converted.content;
      if (eventThinking) thinking = eventThinking;
    }
  }

  if (finalStatus === "completed" && !hasAssistantText && !preserveExisting && parts.length === 0) {
    // Truly nothing — no history text, no event-log text, no streamed
    // bubble state: one honest line of fact (not a failure claim, not a
    // summary).
    content = "The run completed without producing a response.";
    parts = [{ id: `part_${nanoid(8)}`, type: "text", content }];
  }
  if (
    finalStatus === "completed" &&
    !hasAssistantText &&
    !preserveExisting &&
    !eventText &&
    parts.length > 0 &&
    !content.trim()
  ) {
    // Tool work survived but NO source has final text: keep the tool cards
    // (never destroy them) and add an honest closing note.
    const note = "The run completed its tool work without a final text response.";
    parts = [...parts, { id: `part_${nanoid(8)}`, type: "text", content: note }];
    content = note;
  }
  if (finalStatus === "failed" && !hasAssistantText) {
    if (preserveExisting || eventText || eventToolResults > 0) {
      // REAL partial work exists — never destroy it with a bare error
      // line. The ungated assembly above (or the preserved bubble) already
      // holds the evidence; append the honest failure note AFTER it.
      const note = `The background run failed before finishing: ${
        runnerError ?? "it stopped before producing a complete reply."
      }`;
      const evidence =
        parts.length > 0
          ? parts
          : [
              ...streamedToolParts,
              ...converted.parts.filter((p) => p.type === "tool"),
            ];
      parts = [
        ...evidence,
        { id: `part_${nanoid(8)}`, type: "text", content: note } as MessagePart,
      ];
      content = [...(content.trim() ? [content.trim()] : []), note].join("\n\n");
    } else {
      content = `The background run failed: ${runnerError ?? "it failed before producing a reply."}`;
      parts = [{ id: `part_${nanoid(8)}`, type: "text", content }];
    }
  } else if (finalStatus === "stopped" && !hasAssistantText) {
    // KEEP EVERYTHING assembled so far (the ungated assembly's text part +
    // tool evidence — the old filter(p => p.type === "tool") DROPPED the
    // assembled answer text), then the honest stop note after it.
    const hadWork =
      converted.toolCalls.length > 0 ||
      eventToolResults > 0 ||
      parts.length > 0 ||
      !!content.trim();
    const stopNote = hadWork
      ? "The sandbox run was stopped — here is the work it completed first."
      : "The sandbox run was stopped before it produced any output.";
    parts = [...parts, { id: `part_${nanoid(8)}`, type: "text", content: stopNote }];
    content = [...(content.trim() ? [content.trim()] : []), stopNote].join("\n\n");
  }

  // STRUCTURED LANDING DIAGNOSTICS (PRD §8) — metadata only, never content.
  // UI-STABILIZATION PRD §12.2: failed runs log at ERROR level — the old
  // single logInfo classified TASK_FAILED as informational, so the Error
  // logs panel counted zero errors while failed bg-runs piled up under the
  // Info filter with neutral (i) icons.
  const landingContext = {
    context: {
      run_id: row.id,
      conversation_id: input.conversationId,
      user_id: input.userId,
      status: finalStatus,
      preserve_existing: preserveExisting,
      has_history_text: hasAssistantText,
      history_len: history.length,
      live_content_len: bestStreamed?.content.length ?? 0,
      content_len: content.length,
      parts: parts.length,
      exec_id: row.exec_id ?? "",
    },
  };
  if (finalStatus === "completed") {
    logInfo("bg-run", "TASK_COMPLETED", landingContext);
  } else {
    logError("bg-run", "TASK_FAILED", landingContext);
  }

  // The tool calls the landing persists into the Dexie tool_calls table
  // (the FILES footer / tool history). Prefer the richest evidence across
  // bestStreamed (row ∪ live-store ∪ event recovery), converted, and events.
  let toolCallsToPersist = converted.toolCalls;
  if (preserveExisting) {
    const fromBest = (bestStreamed?.parts ?? [])
      .filter((p) => p.type === "tool" && p.toolCall)
      .map((p) => (p as { toolCall: ToolCall }).toolCall);
    if (fromBest.length > 0) {
      toolCallsToPersist = fromBest;
    } else if (eventToolParts.length > 0) {
      toolCallsToPersist = eventToolParts
        .filter((p) => p.type === "tool" && p.toolCall)
        .map((p) => (p as { toolCall: ToolCall }).toolCall);
    } else {
      try {
        const { conversationService: cs } = await import("@/lib/services");
        const bubbleRow = (await cs.getMessagesTail(input.conversationId, 60, input.userId)).find(
          (r) => r.id === input.messageId,
        );
        toolCallsToPersist = (((bubbleRow as { parts?: MessagePart[] | null } | null)?.parts ?? [])
          .filter((p) => p.type === "tool" && p.toolCall)
          .map((p) => (p as { toolCall: ToolCall }).toolCall));
      } catch {
        // best-effort — no tool rows on the preserve path
        toolCallsToPersist = [];
      }
    }
  } else {
    // The landed PARTS are the authority: the event-log assembly can carry
    // tool cards the history conversion never saw (a failed fetch) — the
    // FILES footer must not silently lose them.
    const fromParts = parts
      .filter((p) => p.type === "tool" && p.toolCall)
      .map((p) => (p as { toolCall: ToolCall }).toolCall);
    if (fromParts.length > toolCallsToPersist.length) toolCallsToPersist = fromParts;
  }

  const now = Date.now();
  const finalPartsForTiming = preserveExisting && bestStreamed ? bestStreamed.parts : parts;
  const runTiming = resolveRunTiming({
    rowStartedAt: row.started_at,
    sandboxCompletedAt,
    events: fetchedEvents,
    parts: finalPartsForTiming,
    now,
  });
  const sealThinkingParts = (ps: MessagePart[]): MessagePart[] =>
    ps.map((p) =>
      (p.type === "thinking" || p.type === "reasoning") && p.reasoningEndedAt === undefined
        ? { ...p, reasoningEndedAt: runTiming.completedAt }
        : p,
    );
  parts = sealThinkingParts(parts);
  if (bestStreamed) {
    bestStreamed = { ...bestStreamed, parts: sealThinkingParts(bestStreamed.parts) };
  }
  let resultMessageId: string | null = input.messageId;

  // ── DELETED-MESSAGE GUARDS (message-simplification PRD §8) ─────────────
  // A background execution completing after the user deleted its messages
  // must NEVER recreate them:
  //   · cancel_reason "messages_deleted" — delete-from-here stopped this
  //     run: land NOTHING (no update, no append, no tool rows);
  //   · the claimed bubble row no longer exists — the messages were
  //     deleted while this run was paused/cold: writing would either
  //     no-op onto a deleted row (update path) or APPEND a resurrected
  //     reply (no-bubble path). Land nothing either way.
  if (row.cancel_reason === "messages_deleted") {
    await saveRunRow({ ...row, status: "stopped", finished_at: now, updated_at: now });
    return { status: "stopped", cancelled: false };
  }
  if (input.messageId) {
    const bubbleStillExists = await getDB().messages.get(input.messageId);
    if (!bubbleStillExists) {
      await saveRunRow({ ...row, status: "stopped", finished_at: now, updated_at: now });
      return { status: "stopped", cancelled: false };
    }
  }

  try {
    const { conversationService } = await import("@/lib/services");
    if (input.messageId) {
      if (preserveExisting) {
        // SETTLE IN PLACE (the never-wipe rule): the bubble's streamed
        // content, reasoning blocks and tool cards ARE the run's real final
        // state. The row is written from the MERGED evidence (row ∪ live
        // store): when the final checkpoint landed, this is a no-op rewrite
        // of identical data; when flushBeforeLand silently skipped (the
        // reported 0.5s wipe), it REPAIRS the stale row with the full
        // streamed state instead of settling a truncated copy forever.
        // The failure flag honestly marks a backend-confirmed failure.
        const patch: Record<string, unknown> = {
          is_streaming: false,
          generation: {
            startedAt: runTiming.startedAt,
            completedAt: runTiming.completedAt,
            durationMs: runTiming.durationMs,
            failed: finalStatus === "failed",
            ...(finalStatus === "stopped" ? { stopped: true } : {}),
          },
          exec_summary: execSummary ?? undefined,
        };
        if (bestStreamed) {
          patch.content = bestStreamed.content;
          patch.parts = bestStreamed.parts;
          if (bestStreamed.thinking.trim()) patch.thinking = bestStreamed.thinking;
        }
        await conversationService.updateMessage(input.messageId, patch as never);
      } else {
        // LAND IN PLACE — rewrite the streaming placeholder bubble into the
        // finished message (tool parts + final text + thinking + generation
        // meta). THINKING KEY SAFETY: updateMessage spreads the patch over
        // the row, so `thinking: undefined` (a history conversion without
        // reasoning) would WIPE the checkpointed thinking string — the
        // reported "it delete all the reasoning". Pass the key only when a
        // source actually holds thinking (the conversion's, else the
        // event-log assembly's).
        const patch: Record<string, unknown> = {
          content,
          parts,
          is_streaming: false,
          generation: {
            startedAt: runTiming.startedAt,
            completedAt: runTiming.completedAt,
            durationMs: runTiming.durationMs,
            failed: finalStatus === "failed",
            ...(finalStatus === "stopped" ? { stopped: true } : {}),
          },
          exec_summary: execSummary ?? undefined,
        };
        if (thinking && thinking.trim()) patch.thinking = thinking;
        await conversationService.updateMessage(input.messageId, patch as never);
      }
      // Tool-call rows (Dexie tool_calls table) — replace prior checkpoint
      // rows cleanly so no stale pending/running rows or duplicates survive.
      if (toolCallsToPersist.length > 0) {
        const db = getDB();
        await db.tool_calls.where("message_id").equals(input.messageId!).delete();
        await db.tool_calls.bulkAdd(
          toolCallsToPersist.map((tc) => ({
            id: nanoid(),
            message_id: input.messageId!,
            tool_call_id: tc.id,
            tool_name: tc.name,
            args: tc.args,
            result: typeof tc.result === "string" ? tc.result : JSON.stringify(tc.result ?? null),
            status: tc.status === "error" ? "failed" : "completed",
            started_at: new Date(row.started_at).toISOString(),
            completed_at: new Date(now).toISOString(),
            duration_ms: 0,
          })),
        );
      }
    } else {
      // No bubble (placeholder settled / missing) — append a NEW assistant
      // message with the full payload.
      // APPEND IDEMPOTENCY (the regenerate+refresh duplicate fix,
      // 2026-12-20): this branch is the one place a landing can ADD a row.
      // A run whose result already landed once (a second tab / a stale
      // adoption re-landing the same run id, or the regenerate tail-delete
      // colliding with a late adoption) must not stack a SECOND copy of
      // the same answer above/below the new one. The run's exec id (or
      // run id) is stamped into exec_summary — if any existing row
      // already carries it, this landing is a replay: keep the existing
      // row and skip the append.
      const dedupeKey = execSummary?.execId ?? row.id ?? null;
      let alreadyLandedId: string | null = null;
      if (dedupeKey) {
        try {
          const existingRows = await getDB().messages
            .where("conversation_id")
            .equals(input.conversationId)
            .toArray();
          alreadyLandedId =
            existingRows.find(
              (r) =>
                (r as { exec_summary?: { execId?: string } | null }).exec_summary?.execId ===
                dedupeKey,
            )?.id ?? null;
        } catch {
          // best-effort — on read failure append as before
        }
      }
      if (alreadyLandedId) {
        resultMessageId = alreadyLandedId;
      } else {
        const saved = await conversationService.addMessage(input.conversationId, input.userId, {
          role: "assistant",
          content,
          parts,
          thinking: (thinking && thinking.trim()) || undefined,
          toolCalls: toolCallsToPersist.map((tc) => ({
            id: tc.id,
            name: tc.name,
            args: tc.args,
            result: tc.result,
            status: tc.status === "error" ? ("error" as const) : ("completed" as const),
          })),
          generation: {
            startedAt: runTiming.startedAt,
            completedAt: runTiming.completedAt,
            durationMs: runTiming.durationMs,
            failed: finalStatus === "failed",
            ...(finalStatus === "stopped" ? { stopped: true } : {}),
          },
          exec_summary: execSummary ?? undefined,
        });
        resultMessageId = saved.id;
      }
    }

    // Surface it in the live UI when the user is viewing this conversation.
    const { useConversationStore, useChatStore } = await import("@/stores");
    if ((useConversationStore.getState().currentConversationId ?? null) === input.conversationId) {
      const { conversationMessageToChatMessage } = await import("@/lib/conversation-to-chat");
      if (input.messageId) {
        // In-place landing — reload the rows so the rewritten bubble shows.
        // WINDOWED FETCH: repaint the newest window, not the whole thread —
        // this store write is what the UI re-renders from.
        const refreshed = await conversationService.getMessagesTail(
          input.conversationId,
          CONVERSATION_WINDOW_SIZE,
          input.userId,
        );
        useChatStore.setState({
          messages: refreshed.map((r) =>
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
        });
      } else {
        const latest = await conversationService.getMessages(input.conversationId, input.userId);
        const savedRow = latest.find((r) => r.id === resultMessageId);
        if (savedRow) {
          useChatStore
            .getState()
            .addMessage(
              conversationMessageToChatMessage(
                savedRow as Parameters<typeof conversationMessageToChatMessage>[0],
              ),
            );
        }
      }
    }
    notifyConversationsChanged();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { status: finalStatus, error: message, cancelled: false };
  }

  // Merge the sandbox todos (agent + scheduled `sched-` entries).
  try {
    await mergeSandboxTodosIntoConversation(input.conversationId, sandboxTodos);
  } catch {
    // best-effort — todos are a nice-to-have on top of the message
  }

  // Settle: row synced, store cleared, sandbox allowed to auto-pause again.
  await saveRunRow({
    ...row,
    status: "synced",
    updated_at: Date.now(),
    finished_at: now,
    result_message_id: resultMessageId,
    error: runnerError ?? null,
  });
  clearDetachedActive(row.sandbox_id);
  useDetachedRunStore.getState().clearRun(input.conversationId);
  // The run is over — drop the localStorage recovery pointer (it must not
  // outlive the run and trigger a stale adoption on the next reload).
  clearStreamRef(input.conversationId);

  return { status: finalStatus, error: runnerError ?? null, cancelled: false };
}
