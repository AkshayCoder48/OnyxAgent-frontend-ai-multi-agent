"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ToolCall } from "@/types";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { chipClass, CollapsePanel, LetterStream, useTypewriter } from "@/components/assistant-ui/elements";
import { toolCaption } from "@/lib/agent-step-captions";
import { friendlyStep } from "@/lib/agent-friendly-steps";
import { toolDisplayName } from "@/lib/tool-display-names";
import { resolveEffectiveToolCall } from "@/lib/agent/tool-umbrella";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { ToolIcon as PremiumToolIcon } from "./tool-icons";
import { TodoPreview, parseTodoResult } from "./todo-preview";
import { ToolDurationBadge } from "./tool-duration";
import { parseChartResult } from "./chart-message";
import { ApprovalCard } from "@/components/assistant-ui/elements/tool-call";
import { parseWebSearch } from "./tool-results/web-search";
import { LoadSkillResult, formatSkillName } from "./tool-results/skills";
import { AskUserResult } from "./tool-results/ask-user";
import { GenericToolResult, RawToolView } from "./tool-results/generic";
import { RunPythonResult } from "./tool-results/run-python";
import { parseFileDownloadResult } from "./tool-results/file-download";
import { MemoryResult } from "./tool-results/memory";
import { mediaOperationLabel } from "./tool-results/media-generation";
import { GenerativeToolPayload, hasGenerativePayload, useGenerativeToolPayload } from "./generative-tool-payload";
import { ToolResultBoundary, toSafeText } from "./safe-text";
import { deriveEditDiff } from "@/lib/agent-tool-steps";
import { useAuthStore } from "@/stores/auth-store";
import { isComposioToolName, useComposioBranding } from "@/lib/composio/branding";
import { ComposioToolBadge } from "./tool-results/composio-branding";

interface ToolCallCardProps {
  /** Detail-only mode for rows that already have their own trigger (the
   *  timeline's step rows, 2026-12-19): the card's summary row is HIDDEN
   *  and the details disclosure starts OPEN — the special payload UI
   *  (charts, media, memory chips, downloads) renders directly. */
  embedded?: boolean;
  toolCall: ToolCall;
  /** Conversation id — used by the todo tools to read the LIVE todo store
   *  so TodoPreview statuses update in real time (PRD §7). */
  turnId?: string | null;
}

// ── STREAMING ARG HINTS (Runtime PRD §19–§28) ──────────────────────────────
/** Argument keys whose value is the tool's "primary target" — the path a
 *  file tool writes, the URL a fetch reads, the KV key, the app name… Ordered
 *  by priority; the first one present wins the chip. */
const PRIMARY_ARG_KEYS = [
  "path",
  "file_path",
  "url",
  "query",
  "key",
  "app_name",
  "name",
  "pattern",
  "command",
  "action",
] as const;

/** Extract the primary-arg hint from SETTLED args (post tool_call event). */
function settledArgHint(args: ToolCall["args"]): string | null {
  if (!args || typeof args !== "object") return null;
  const a = args as Record<string, unknown>;
  for (const k of PRIMARY_ARG_KEYS) {
    const v = a[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}

/** Extract a COMPLETE string value for a primary key from a PARTIAL JSON
 *  arguments string while the model is still generating (Runtime PRD §21–§24:
 *  the filename must appear as soon as `"path": "src/App.tsx"` exists, and
 *  WITHOUT a full JSON.parse per token). A lightweight regex scan bounded to
 *  the first ~4 KB — cheap enough to run once per 16 ms args batch. */
const STREAM_HINT_RE =
  /"(?:path|file_path|url|query|key|app_name|name|pattern|command)"\s*:\s*"((?:[^"\\]|\\.){0,512})"/;
function streamingArgHint(partial: string): string | null {
  if (!partial) return null;
  const m = STREAM_HINT_RE.exec(partial.slice(0, 4096));
  if (!m || !m[1]) return null;
  try {
    // Unescape the minimal JSON string escapes (\n, \", \\, \uXXXX).
    return JSON.parse('"' + m[1] + '"') as string;
  } catch {
    return m[1];
  }
}

/** The live phase + primary-arg hint for a running/settled tool call.
 *  While arguments are still streaming the tool part carries
 *  `{ _streaming: "<partial json>" }` (the event-processor's 16 ms arg
 *  batch) — the live chip reads the partial string; once the final
 *  `tool_call` lands, `args` is the parsed object and the phase becomes
 *  "executing". PRD §120: never invent filenames — the hint comes only from
 *  actually-streamed argument bytes. */
function liveArgsPhase(toolCall: ToolCall): {
  hint: string | null;
  phase: "generating" | "executing";
} {
  const streaming = (toolCall.args as { _streaming?: string } | undefined)?._streaming;
  if (toolCall.status === "pending" || toolCall.status === "running") {
    if (typeof streaming === "string") {
      return { hint: streamingArgHint(streaming), phase: "generating" };
    }
    return { hint: settledArgHint(toolCall.args), phase: "executing" };
  }
  return { hint: settledArgHint(toolCall.args), phase: "executing" };
}

/* ------------------------------------------------------------------ */
/* LIVE WRITING PREVIEW (user directive 2026-10-02: "the tool calls   */
/* writing isn't visible — the card appears when the AI completes     */
/* writing"). While the model streams a tool call's arguments, the    */
/* payload being written (file content / code / spec) is now shown    */
/* LIVE inside the card — the user literally watches the AI write,    */
/* instead of a static caption followed by a sudden finished card.    */
/* ------------------------------------------------------------------ */

/** Argument fields whose string value is the thing being "written". */
const WRITE_FIELD_RE =
  /"(?:content|new_content|new_string|code|html|text|body|diff|spec|command|script)"\s*:\s*"/g;

/** Single-pass JSON string unescape for an OPEN (unterminated) value —
 *  a trailing partial escape ("…\\u00e" / bare "…\\") is dropped first
 *  so the tail never shows escape garbage mid-write. */
function unescapeOpenJsonString(s: string): string {
  let str = s;
  const dangling = /\\(?:u[0-9a-fA-F]{0,3})?$/.exec(str);
  if (dangling) str = str.slice(0, str.length - dangling[0]!.length);
  return str.replace(
    /\\(u[0-9a-fA-F]{4}|n|r|t|b|f|"|\\)/g,
    (_m, g: string) => {
      if (g[0] === "u") {
        return String.fromCharCode(Number.parseInt(g.slice(1), 16));
      }
      if (g === "n") return "\n";
      if (g === "r") return "\r";
      if (g === "t") return "\t";
      if (g === "b") return "\b";
      if (g === "f") return "\f";
      return g; // " and \\
    },
  );
}

export interface LiveWriteStream {
  /** The unescaped payload text written so far (may be huge). */
  text: string;
  /** Raw JSON length of the value (cheap live counter). */
  rawLen: number;
}

/** Extract the growing write-payload (file content, code, spec…) from a
 *  PARTIAL JSON arguments string. Bounded work per 16 ms batch: the field
 *  locator scans only the first 4 KB; the value walk is a single pass.
 *  Returns the LONGEST write field found (the payload, not a label), or
 *  null when nothing big enough is streaming yet. */
function extractWriteStream(partial: string): LiveWriteStream | null {
  if (!partial || partial.length < 80) return null;
  const scan = partial.slice(0, 4096);
  WRITE_FIELD_RE.lastIndex = 0;
  let best: LiveWriteStream | null = null;
  let m: RegExpExecArray | null;
  while ((m = WRITE_FIELD_RE.exec(scan)) !== null) {
    const rest = partial.slice(m.index + m[0]!.length);
    // Walk to the closing unescaped quote (or the end while still open).
    let end = rest.length;
    for (let i = 0; i < rest.length; i++) {
      const c = rest[i]!;
      if (c === "\\") {
        i++; // skip the escaped char
        continue;
      }
      if (c === '"') {
        end = i;
        break;
      }
    }
    const raw = rest.slice(0, end);
    if (raw.length > (best?.rawLen ?? 0)) {
      best = { text: unescapeOpenJsonString(raw), rawLen: raw.length };
    }
  }
  if (!best || best.text.trim().length < 80) return null;
  return best;
}

/** How much of the written payload to show live (the TAIL — the write
 *  head is always at the bottom, like a terminal). */
const LIVE_WRITE_TAIL = 900;

/** LIVE WRITING PREVIEW — the growing payload, auto-scrolled to the write
 *  head, with a char/line counter. Shown while the model is still
 *  generating the tool call's arguments (phase "generating"). */
function LiveWritePreview({
  stream,
  label,
}: {
  stream: LiveWriteStream;
  label: string | null;
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const text = stream.text;
  useEffect(() => {
    if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [text]);
  const tail = text.length > LIVE_WRITE_TAIL ? `…${text.slice(-LIVE_WRITE_TAIL)}` : text;
  const lines = (text.match(/\n/g) ?? []).length + 1;
  return (
    <div className="mt-1.5 ml-5 min-w-0 overflow-hidden rounded-lg border border-[var(--glass-border)] glass-well">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--glass-border)] px-2.5 py-1.5">
        <span className="flex min-w-0 items-center gap-1.5 text-[0.625rem] font-medium tracking-wide uppercase text-muted-foreground">
          <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary/80" aria-hidden />
          {label && (
            <span className="min-w-0 truncate font-mono normal-case tracking-normal text-foreground/60">{label}</span>
          )}
        </span>
        <span className="shrink-0 font-mono text-[0.625rem] tabular-nums text-muted-foreground/80">
          {stream.rawLen.toLocaleString()} chars · {lines.toLocaleString()} lines
        </span>
      </div>
      <pre
        ref={preRef}
        className="scrollbar-thin max-h-40 overflow-y-auto p-2.5 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words text-foreground/85"
      >
        {tail}
        <span className="ml-0.5 inline-block h-3 w-1.5 align-middle animate-pulse rounded-xs bg-primary/70" aria-hidden />
      </pre>
    </div>
  );
}

/**
 * ToolCallCard — ONE card per tool call, in exactly ONE style per display
 * mode (the "no duplicates" rule):
 *
 *   simple    → a single non-expandable plain-language line (plus inline
 *               content payloads like the todo plan, memory chips, charts,
 *               downloads). No chevron, no disclosure, no raw output —
 *               nothing about it can be expanded.
 *
 *   technical → the classic disclosure line (chevron · tool name · primary
 *               arg chip · status · raw `</>` toggle). Collapsed by default;
 *               expanding shows the tool's ARGUMENTS and OUTPUT (the raw
 *               view) or a specialized renderer when one exists (CodeDiff,
 *               web-search results, charts…).
 */
export const ToolCallCard = React.memo(function ToolCallCard({
  toolCall,
  turnId,
  embedded = false,
}: ToolCallCardProps) {
  const displayMode = useToolDisplayStore((s) => s.mode);
  // HITL APPROVAL GATE (Task 2-d / PRD §13.4): while the call is PAUSED at
  // the approval gate, the card is replaced by the interactive approval card
  // (real params + risk note + Approve/Reject) — the gate's tool_call event
  // (status "awaiting_approval") flips a card into this state, and the
  // subsequent tool_result event flips it back to the normal rendering.
  if (toolCall.status === "awaiting_approval") {
    // Plain UI label — the raw registry identifier never reaches the card.
    return (
      <ApprovalCard
        toolCallId={toolCall.id}
        toolName={toolDisplayName(toolCall.name)}
      />
    );
  }
  if (displayMode === "simple") {
    return <SimpleToolCallCard toolCall={toolCall} turnId={turnId} embedded={embedded} />;
  }
  return <TechnicalToolCallCard toolCall={toolCall} turnId={turnId} />;
});

// ---------------------------------------------------------------------------
// SIMPLE MODE — one non-expandable friendly line per tool call.
// ---------------------------------------------------------------------------

/** React #31 guard: ONE malformed structured tool response must never
 *  crash the message section ("This section failed to load") — the
 *  boundary swaps the crashed renderer for a clean notice + the raw
 *  payload, still preserving every other tool call in the message. */
function ToolResultSafety({
  label,
  toolCall,
  children,
}: {
  label: string;
  toolCall: ToolCall;
  children: React.ReactNode;
}) {
  return (
    <ToolResultBoundary label={label} detail={resultDetailOf(toolCall)}>
      {children}
    </ToolResultBoundary>
  );
}

function resultDetailOf(toolCall: ToolCall): string {
  const r = (toolCall as { result?: unknown }).result;
  if (r === undefined || r === null) return "";
  return typeof r === "string" ? r : toSafeText(r);
}



function SimpleToolCallCard({ toolCall: rawToolCall, turnId, embedded = false }: ToolCallCardProps) {
  // UMBRELLA RESOLUTION (tool consolidation): an umbrella call like
  // `files {action:"read_file", path}` renders EXACTLY like a granular
  // `read_file` call — every name-matching flag, verb and spec parser below
  // sees the resolved call. Non-umbrella calls pass through by reference.
  const toolCall = useMemo(() => resolveEffectiveToolCall(rawToolCall), [rawToolCall]);
  const isRunning =
    toolCall.status === "running" || toolCall.status === "pending";
  const isRetrying = toolCall.status === "retrying";
  const isError = toolCall.status === "error";
  const isCancelled = toolCall.status === "cancelled";
  const isTimedOut = toolCall.status === "timed_out";
  const isCompleted = toolCall.status === "completed";
  // Honest settle badge (PRD §9): the execution's real state, never a
  // blanket "done" — errors, cancellations and timeouts each say so.
  const settleBadge = isError
    ? "Failed"
    : isCancelled
      ? "Cancelled"
      : isTimedOut
        ? "Timed out"
        : null;
  // GENERATIVE PAYLOAD (resolved ONCE — shape-keyed, memoized by the hook):
  // the OLD code gated the card on the NAME-keyed hasGenerativePayload()
  // while the resolver is SHAPE-keyed — whenever the two disagreed (an
  // object-shaped search result after a refresh, a truncated JSON
  // envelope, an edit_file with 0 replacements) NEITHER the card NOR the
  // raw fallback rendered: an empty panel with no way to see the output in
  // Simple mode. The resolved node is now the single source of truth
  // (2026-12-21 bug-hunt).
  const generativeNode = useGenerativeToolPayload(toolCall);
  const hasCard = generativeNode !== null;

  // Composio platform branding (PRD §18–§23, §25): composio_* calls show
  // the REAL app logo + name, resolved dynamically from Composio metadata —
  // never the generic agent glyph when a valid logo exists.
  // Subscribe reactively (NOT getState-in-render): cards mounted before
  // login used to keep a stale/null userId until the branding store
  // bumped its version (2026-12-21 bug-hunt).
  const authUserId = useAuthStore((s) => s.user?.id);
  const branding = useComposioBranding(authUserId, toolCall);
  const isComposio = isComposioToolName(toolCall.name);
  // The friendly narration for the settled line ("Searched the web for
  // "weather"") — the PREMIUM SVG glyph comes from the shared icon
  // collection (PRD Part D): consistent strokes, theme-aware, animated
  // ONLY while this execution runs.
  const step = useMemo(() => friendlyStep(toolCall), [toolCall]);
  // PENDING-NAME GUARD (plain-names directive): the runtime pre-emits tool
  // calls before the name streams, naming them `pending-<n>`. That internal
  // placeholder must never reach the user ("Running Pending-0") — show a
  // neutral composing caption until the real name arrives.
  const isPendingName = !toolCall.name || toolCall.name.startsWith("pending-");
  const liveCaption = isPendingName
    ? "Preparing the next step…"
    : toolCaption(toolCall.name);
  // Live streamed-argument phase + primary-arg hint (Runtime PRD §21–§28):
  // memoized on the toolCall identity — recomputes only on this tool's own
  // 16 ms arg batches, never on sibling text tokens.
  const { hint: liveHint, phase: livePhase } = useMemo(
    () => liveArgsPhase(toolCall),
    [toolCall],
  );

  // LIVE WRITING PREVIEW (user directive 2026-10-02): while the model is
  // still WRITING this call's arguments, the payload itself (file content /
  // code / spec) streams visibly inside the card — the user watches the AI
  // write in real time instead of a caption-only wait followed by a sudden
  // finished card.
  const liveWrite = useMemo(
    () =>
      livePhase === "generating"
        ? extractWriteStream(
            (toolCall.args as { _streaming?: string })?._streaming ?? "",
          )
        : null,
    [livePhase, toolCall],
  );

  // ── Inline payloads ──────────────────────────────────────────────────
  // A few tools produce CONTENT (not chrome) that belongs in the main
  // response: the todo plan, remembered-memory chips and Q&A transcripts
  // render beneath the line; EVERY other generative card (charts, images,
  // downloads, web/image/video search results, pages, diffs, …) renders
  // through the ONE centralized <GenerativeToolPayload> resolver below —
  // same card in both tool UI types, always visible (user PRD 2026-12-20).
  const parsedTodo = useMemo(
    () =>
      (toolCall.name === "show_todo" || toolCall.name === "manage_todo" || toolCall.name === "manage_todos")
        ? parseTodoResult(toolCall.result)
        : null,
    [toolCall.name, toolCall.result],
  );
  const showTodoIds = useMemo(() => {
    if (toolCall.name !== "show_todo") return undefined;
    const ids =
      (Array.isArray(toolCall.args?.todo_ids) && toolCall.args.todo_ids) ||
      (Array.isArray(toolCall.args?.todoIds) && toolCall.args.todoIds) ||
      [];
    if (toolCall.args?.all === true || ids.length === 0) return undefined;
    return ids.map((v) => String(v));
  }, [toolCall.name, toolCall.args]);
  const runPythonAnswer = useMemo(() => {
    if (toolCall.name !== "run_python" || !isCompleted) return null;
    const resultText =
      typeof toolCall.result === "string"
        ? toolCall.result
        : (() => {
            try {
              return JSON.stringify(toolCall.result, null, 2);
            } catch {
              return String(toolCall.result ?? "");
            }
          })();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(resultText);
    } catch {
      /* not JSON */
    }
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    const output = typeof obj?.stdout === "string" ? obj.stdout : "";
    return output ? output.replace(/^result: /, "").trim() || null : null;
  }, [toolCall.name, isCompleted, toolCall.result]);

  const isShowTodo = toolCall.name === "show_todo";
  const isManageTodo = toolCall.name === "manage_todo" || toolCall.name === "manage_todos";
  // Merged manage_memory actions keep the old per-tool rendering paths:
  // save → "added" chip, list → "existing" chips, search → disclosure chips.
  const memoryAction = toolCall.name === "manage_memory" ? String(toolCall.args?.action ?? "") : null;
  const isMemorySave = toolCall.name === "memory_save" || memoryAction === "save";
  const isMemoryList = toolCall.name === "memory_list" || memoryAction === "list";
  const isMemorySearch = toolCall.name === "memory_search" || memoryAction === "search";
  const isAskUser = toolCall.name === "ask_user";
  // ROW DISCLOSURE (Task 24): the simple line is now a full expandable row —
  // tapping anywhere on it reveals the tool's details (name · status ·
  // duration · arguments · output) exactly like the technical row, just
  // with the friendly sentence as the label.
  //
  // AUTO-ENLARGE → AUTO-COLLAPSE (user directive 2026-12-29: "make every
  // tool call at initial to be enlarged and when its output is done it
  // auto collapse"): the details OPEN the moment the call starts running
  // (the user watches the live output/args without clicking) and FOLD back
  // to the compact row the moment the output is done (completed/error).
  // Manual toggles DURING the run are honored — the settle only folds cards
  // the auto-expand opened (manualDuringRun), so a user who deliberately
  // opened/closed keeps their choice. EMBEDDED rows (payload-only contexts)
  // stay open regardless. Render-time "adjust state when a prop changes"
  // pattern (React docs) — no effect, no cascading renders.
  const isRunningNow = toolCall.status === "running" || toolCall.status === "pending";
  const [detailsOpen, setDetailsOpen] = useState(embedded || isRunningNow);
  const [prevRunning, setPrevRunning] = useState(isRunningNow);
  const [manualDuringRun, setManualDuringRun] = useState(false);
  if (isRunningNow !== prevRunning) {
    setPrevRunning(isRunningNow);
    if (isRunningNow) {
      // Start (idle/pending → running): enlarge.
      setManualDuringRun(false);
      setDetailsOpen(true);
    } else if (!manualDuringRun && !embedded) {
      // Output done (running → completed/error): collapse back.
      setDetailsOpen(false);
    }
  }
  const toggleDetails = () => {
    if (isRunningNow) setManualDuringRun(true);
    setDetailsOpen((v) => !v);
  };

  return (
    <div data-slot="tool-call" className={cn(isRunning && "step-card-in", "min-w-0 max-w-full")}>
      {/* The row — icon + friendly sentence + status. The WHOLE row toggles
          the details (no chevron, no separate button). A div with
          role="button" (NOT a native <button>): keeps full a11y while the
          nested details may hold interactive elements. */}
      {!embedded && (
      <div
        role="button"
        tabIndex={0}
        aria-expanded={detailsOpen}
        onClick={(e) => {
          if (e.target !== e.currentTarget && (e.target as HTMLElement).closest("button")) return;
          toggleDetails();
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleDetails();
          }
        }}
        className="mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors glass-chip-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {isComposio ? (
          <ComposioToolBadge branding={branding} size={14} />
        ) : (
          <PremiumToolIcon
            name={toolCall.name}
            args={(toolCall.args ?? undefined) as Record<string, unknown> | undefined}
            running={isRunning}
            size={14}
            className={cn(
              "shrink-0",
              isError ? "text-destructive/80" : "text-muted-foreground",
            )}
          />
        )}
        {/* Platform identity chip — the app name rides next to the badge
            (PRD §26: “GitHub — …”), before the friendly sentence. */}
        {isComposio && branding?.appName ? (
          <span className="glass-chip text-foreground/75 inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium">
            {branding.appName}
          </span>
        ) : null}
        {isRunning ? (
          <>
            {/* STATIC running caption (Realtime PRD §16): plain foreground
                text — never a shimmer. Liveness = the elapsed badge. */}
            <span className="text-foreground/90 min-w-0 truncate text-sm font-medium">
              {liveCaption}
            </span>
            {/* Live streamed-arg hint (Runtime PRD §21–§23): the real
                path/URL/key from the PARTIAL arguments — visible the moment
                it exists in the arg stream, never a fabricated filename.
                No "preparing arguments" filler while it hasn't arrived
                (clean row, 2026-11-14). */}
            {liveHint ? (
              <span className="font-mono text-xs text-foreground/60 max-w-[45%] truncate">{liveHint}</span>
            ) : null}
          </>
        ) : isRetrying ? (
          // PRD 3 (retry continuity): the failed operation is being
          // re-attempted — a live "Retrying…" indicator, never a dead
          // error card while the new attempt runs.
          <>
            <span className="text-foreground/75 min-w-0 truncate text-sm font-medium">
              {step.past} — retrying
            </span>
            {step.detail && (
              <span className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-foreground/70">{step.detail}</span>
            )}
            <span className="text-foreground/55 ml-auto shrink-0 text-xs font-medium">Retrying…</span>
          </>
        ) : (
          <>
            <span
              className={cn(
                "min-w-0 truncate text-sm font-medium",
                isError ? "text-destructive/90" : "text-foreground/75",
              )}
            >
              {isError
                ? `${step.past.replace(/^([A-Z])/, (m) => m.toLowerCase())} — but it didn't work`
                : step.past}
              {step.detail && !isError && (
                <>
                  {" "}
                  <span className="rounded-md glass-chip px-1.5 py-0.5 font-mono text-[0.6875rem] text-foreground/70">{step.detail}</span>
                </>
              )}
            </span>
            {/* composio_execute_tool — the Composio tool slug is useful
                context; subtle mono detail (“GitHub · GITHUB_CREATE_ISSUE”
                reads chip + slug). Shown even when the platform is still
                unresolved — the slug is the honest identifier, never a
                platform guess (PRD §23). */}
            {isComposio &&
              toolCall.name === "composio_execute_tool" &&
              typeof toolCall.args?.toolName === "string" &&
              toolCall.args.toolName.trim() ? (
              <span className="ml-1 min-w-0 shrink truncate font-mono text-[0.6875rem] text-foreground/45">
                {toolCall.args.toolName.trim()}
              </span>
            ) : null}
            {/* Honest settle badge (PRD Part E §9) — errors, cancellations
             *  and timeouts each state their real outcome; a dispatch that
             *  never finished is never shown as done. */}
            {settleBadge && (
              <span
                className={cn(
                  "ml-auto shrink-0 text-xs font-medium",
                  isError || isTimedOut ? "text-destructive/90" : "text-foreground/55",
                )}
              >
                {settleBadge}
              </span>
            )}
          </>
        )}
      </div>
      )}

      {/* LIVE WRITING PREVIEW — the payload being written, streaming in
          real time while the arguments are still generating. */}
      {liveWrite && <LiveWritePreview stream={liveWrite} label={liveHint} />}

      {/* Inline content payloads (content, never chrome). */}
      {isShowTodo && isCompleted && (
        <TodoPreview
          turnId={turnId ?? undefined}
          todoIds={showTodoIds}
          fallbackTodos={parsedTodo?.todos}
          className="px-1.5 sm:px-2"
        />
      )}
      {isManageTodo && isCompleted && parsedTodo?.todos.length ? (
        <TodoPreview
          turnId={turnId ?? undefined}
          todoIds={parsedTodo.todos.map((t) => t.id)}
          fallbackTodos={parsedTodo.todos}
        />
      ) : null}
      {(isMemorySave || isMemoryList || isMemorySearch) && isCompleted && (
        <MemoryResult toolCall={toolCall} />
      )}
      {/* GENERATIVE TOOL PAYLOAD (user round 12: "make these all these ui
          visible when EXPANDED tool call, not when not expanded, and remove
          the tool ui … visible even when not expanded"): the content card
          (search results, charts, images, downloads, diffs…) lives INSIDE
          the details disclosure below — nothing renders beneath the
          collapsed line. */}
      {isAskUser && (
        <AskUserResult
          args={toolCall.args}
          resultText={
            toolCall.result !== undefined
              ? typeof toolCall.result === "string"
                ? toolCall.result
                : JSON.stringify(toolCall.result, null, 2)
              : ""
          }
        />
      )}
      {/* run_python output lives INSIDE the disclosure (fix 2026-11-14:
          "python tool output is visible even if collapsed") — the friendly
          answer is content the user summons by tapping the row, never an
          always-on block beneath the collapsed line. */}

      {/* ROW DETAILS (Task 24) — the whole row toggles this disclosure:
          tool name · status · duration · arguments · output. Same anatomy
          as the technical row's expanded panel, in friendly-mode clothes.
          The tool's GENERATIVE CARD (search results, charts, images,
          downloads…) renders at the TOP of the expanded body — visible
          ONLY while expanded (user round 12). */}
      <CollapsePanel
        open={detailsOpen}
        unmountWhenClosed
        instant
        renderContent={() => (
          <ToolResultSafety label="This tool result" toolCall={toolCall}>
          <div className="px-1.5 pb-2 sm:px-2">
            {isCompleted && hasCard && (
              <div className="pb-2">
                {/* Same wrapper contract as <GenerativeToolPayload/> — the
                    data-slot is the tests' + disclosures' selector. */}
                <div
                  data-slot="generative-tool-payload"
                  data-tool={toolCall.name}
                  className="min-w-0 max-w-full px-1.5 sm:px-2"
                >
                  {generativeNode}
                </div>
              </div>
            )}
            {runPythonAnswer && (
              <p className="text-foreground/80 scrollbar-thin max-h-80 overflow-y-auto px-0.5 pb-2 pt-1 text-[13px] leading-relaxed break-words whitespace-pre-wrap">
                {runPythonAnswer}
              </p>
            )}
            <div className="mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-[var(--glass-border)] pb-1.5">
              <span className="min-w-0 truncate font-mono text-[0.65625rem] text-foreground/55">
                {toolCall.name || "tool"}
              </span>
              {isError ? (
                <span className="text-[0.6875rem] font-medium text-destructive">Failed</span>
              ) : isCancelled ? (
                <span className="text-[0.6875rem] font-medium text-foreground/60">Cancelled</span>
              ) : isTimedOut ? (
                <span className="text-[0.6875rem] font-medium text-destructive">Timed out</span>
              ) : isCompleted ? (
                <span className="text-[0.6875rem] font-medium text-[var(--tool-ok)]">
                  Completed
                </span>
              ) : null}
              <ToolDurationBadge
                startedAt={toolCall.startedAt}
                endedAt={toolCall.endedAt}
              />
            </div>
            {/* RAW BLOCK (round 14: "proper formatted cards, not cards that
                contain those raw output") — the arguments/output dump is
                shown ONLY for tools WITHOUT a formatted card; a tool with
                a generative card never repeats the raw blob below it.
                The RESOLVED card (not the name gate) decides — see
                hasCard above — so a payload the resolver can't shape
                falls back here instead of vanishing. */}
            {!hasCard && (
              <GenericToolResult
                toolCall={toolCall}
                resultText={
                  toolCall.result !== undefined
                    ? typeof toolCall.result === "string"
                      ? toolCall.result
                      : JSON.stringify(toolCall.result, null, 2)
                    : ""
                }
              />
            )}
          </div>
          </ToolResultSafety>
        )}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// TECHNICAL MODE — the disclosure line: arguments + output when expanded.
// ---------------------------------------------------------------------------

function TechnicalToolCallCard({ toolCall: rawToolCall, turnId }: ToolCallCardProps) {
  // UMBRELLA RESOLUTION (tool consolidation) — same contract as in
  // SimpleToolCallCard: specialized renderers key on the granular name.
  const toolCall = useMemo(() => resolveEffectiveToolCall(rawToolCall), [rawToolCall]);
  // Collapsed by default — the bar acts as the toggle. `showRaw` swaps the
  // formatted view for args + raw output (the </> button). Charts are the
  // exception: they're only useful when visible, so expand them by default.
  const isRunPython = toolCall.name === "run_python";
  // Composio platform branding (PRD §18–§23, §25): composio_* calls show
  // the REAL app logo + name, resolved dynamically from Composio metadata.
  const isComposio = isComposioToolName(toolCall.name);
  const branding = useComposioBranding(useAuthStore((s) => s.user?.id), toolCall);
  // Search tools — detect specialized renderer (collapsed by default).
  // The unified `search` tool (2026-12-22) joins the legacy granular names
  // (which remain recognized for HISTORICAL chats — the tools themselves
  // were removed with the DDG-first stack).
  const searchTypeOf = (tc: typeof toolCall): string => {
    if (tc.name !== "search") return tc.name;
    return typeof tc.args?.type === "string" ? `search:${tc.args.type}` : "search:web";
  };
  const isDDGWebSearch =
    (toolCall.name === "web_search" || (toolCall.name === "search" && searchTypeOf(toolCall) === "search:web")) &&
    toolCall.status === "completed";
  const isDDGImageSearch =
    (toolCall.name === "image_search" || (toolCall.name === "search" && searchTypeOf(toolCall) === "search:images")) &&
    toolCall.status === "completed";
  const isDDGVideoSearch =
    (toolCall.name === "video_search" || (toolCall.name === "search" && searchTypeOf(toolCall) === "search:videos")) &&
    toolCall.status === "completed";

  // AUTO-ENLARGE → AUTO-COLLAPSE (user directive 2026-12-29 — the newest
  // in a line of superseding directives): a card that first renders while
  // its call is RUNNING (the normal live case — cards are created when the
  // tool starts) opens enlarged; a card that mounts ALREADY settled
  // (completed/error — restored history, payload tools) stays COLLAPSED
  // ("when it's output is done it auto collapse"), and the running→settled
  // transition folds auto-opened cards back (below). Only ask_user (the
  // interactive question card must never hide behind the summary row)
  // rests expanded.
  const [expanded, setExpanded] = useState(
    toolCall.status === "running" ||
      toolCall.status === "pending" ||
      toolCall.name === "ask_user",
  );
  const [showRaw, setShowRaw] = useState(false);
  const isRunning = toolCall.status === "running" || toolCall.status === "pending";

  // AUTO-ENLARGE → AUTO-COLLAPSE (user directive 2026-12-29 — the same
  // contract as the simple card): a card that mounts (or transitions) into
  // the RUNNING state opens so the live output is visible, and the
  // running→settled transition folds it back to the compact row — unless
  // the user toggled it themselves during the run (manualDuringRun) or the
  // card is one of the payload tools whose expanded state IS the value
  // (those re-open through the useState initial when they land). Render-
  // time "adjust state when a prop changes" pattern — no effect, no
  // cascading renders.
  const [prevIsRunning, setPrevIsRunning] = useState(isRunning);
  const [manualDuringRun, setManualDuringRun] = useState(false);
  if (isRunning !== prevIsRunning) {
    setPrevIsRunning(isRunning);
    if (isRunning) {
      setManualDuringRun(false);
      setExpanded(true);
    } else if (!manualDuringRun) {
      setExpanded(false);
    }
  }

  // Short input hint shown in the collapsed bar — the query for search
  // tools, the URL for fetch_url, etc. (any tool with a url/query arg).
  const urlArg = toolCall.args?.url;
  const queryArg = toolCall.args?.query;
  // Todo tools — chip shows the todo IDs involved (PRD §18: the primary
  // argument rides next to the label; the tool name stays visible).
  const isShowTodo = toolCall.name === "show_todo";
  const isManageTodo =
    toolCall.name === "manage_todo" || toolCall.name === "manage_todos";
  const todoHint = useMemo(() => {
    if (isShowTodo) {
      const ids =
        (Array.isArray(toolCall.args?.todo_ids) && toolCall.args.todo_ids) ||
        (Array.isArray(toolCall.args?.todoIds) && toolCall.args.todoIds) ||
        [];
      if (toolCall.args?.all === true || ids.length === 0) return "all";
      return ids.map((v) => String(v)).join(", ");
    }
    if (isManageTodo) {
      const argId = toolCall.args?.todo_id ?? toolCall.args?.id;
      if (typeof argId === "string" && argId) return argId;
      // create action → the new ID is in the result; surface it once settled.
      if (toolCall.status === "completed" && toolCall.result != null) {
        const parsed = parseTodoResult(toolCall.result);
        if (parsed?.todos.length) return parsed.todos[0]!.id;
      }
      const action = toolCall.args?.action;
      return typeof action === "string" ? action : null;
    }
    return null;
  }, [isShowTodo, isManageTodo, toolCall.args, toolCall.status, toolCall.result]);
  const inputHint =
    typeof urlArg === "string" ? urlArg : typeof queryArg === "string" ? queryArg : todoHint;
  // Settled primary-arg chip (Runtime PRD §23): file tools surface the
  // created/read/edited PATH next to the label once done (not only while
  // streaming) — "✓ src/App.tsx" instead of a bare "Created a file".
  const settledHint = toolCall.status !== "pending" && toolCall.status !== "running"
    ? settledArgHint(toolCall.args)
    : null;
  // composio_* — the platform-specific primary arg rides the mono chip: the
  // Composio tool slug for execute, the toolkit slug for connect (search
  // already surfaces its query via inputHint above).
  const composioArgHint = isComposio
    ? toolCall.name === "composio_execute_tool"
      ? typeof toolCall.args?.toolName === "string" && toolCall.args.toolName.trim()
        ? toolCall.args.toolName.trim()
        : null
      : toolCall.name === "composio_connect_platform"
        ? typeof toolCall.args?.toolkit === "string" && toolCall.args.toolkit.trim()
          ? toolCall.args.toolkit.trim()
          : null
        : null
    : null;
  const displayHint = composioArgHint ?? inputHint ?? settledHint;

  const resultText = useMemo(() => {
    if (!expanded || toolCall.result === undefined) return "";
    return typeof toolCall.result === "string"
      ? toolCall.result
      : JSON.stringify(toolCall.result, null, 2);
  }, [expanded, toolCall.result]);

  const isDateTime =
    (toolCall.name === "get_current_datetime" || toolCall.name === "current_datetime") &&
    toolCall.status === "completed";
  const isRAGSearch =
    toolCall.name === "search_documents" &&
    toolCall.status === "completed" &&
    typeof toolCall.result === "string";
  const webResults =
    (toolCall.name === "web_search_tool" ||
      toolCall.name === "search_web" ||
      toolCall.name === "web_search" ||
      (toolCall.name === "search" && toolCall.args?.type === "web")) &&
    toolCall.status === "completed" &&
    typeof toolCall.result === "string"
      ? parseWebSearch(toolCall.result)
      : null;
  const isWebSearch = webResults !== null;
  const isAskUser = toolCall.name === "ask_user";
  const isMediaGeneration = toolCall.name === "media_generation";
  const isLoadSkill = toolCall.name === "load_skill";
  const isListSkills = toolCall.name === "list_skills" || (toolCall.name === "manage_skill" && toolCall.args?.action === "list");
  // web_fetch / fetch_url — the retrieved content summary (host, title,
  // extracted text) renders inside the disclosure; no iframe preview
  // (PRD §6 — the Browser tool owns visual browsing).
  // edit_file — the find/replace pair renders as a CodeDiff (assistant-ui
  // "Code diff" element) once the edit completes successfully.
  const isEditFile = toolCall.name === "edit_file";
  // Memory tools — the chips render via the MemoryChips element, with the
  // forget button deleting the real OPFS file memory_save wrote.
  // Merged manage_memory actions keep the old per-tool rendering paths
  // (see SimpleToolCallCard above for the mapping rationale).
  const memoryAction = toolCall.name === "manage_memory" ? String(toolCall.args?.action ?? "") : null;
  const isMemorySave = toolCall.name === "memory_save" || memoryAction === "save";
  const isMemoryList = toolCall.name === "memory_list" || memoryAction === "list";
  const isMemorySearch = toolCall.name === "memory_search" || memoryAction === "search";
  // show_todo / manage_todo specialized renderers (PRD §19) — the parsed
  // todos drive the TodoPreview table; memoized so streaming deltas don't
  // re-parse on every render.
  const parsedTodo = useMemo(
    () => (isShowTodo || isManageTodo) ? parseTodoResult(toolCall.result) : null,
    [isShowTodo, isManageTodo, toolCall.result],
  );
  const showTodoIds = useMemo(() => {
    if (!isShowTodo) return undefined;
    const ids =
      (Array.isArray(toolCall.args?.todo_ids) && toolCall.args.todo_ids) ||
      (Array.isArray(toolCall.args?.todoIds) && toolCall.args.todoIds) ||
      [];
    if (toolCall.args?.all === true || ids.length === 0) return undefined;
    return ids.map((v) => String(v));
  }, [isShowTodo, toolCall.args]);
  const loadedSkillName =
    isLoadSkill && typeof toolCall.args?.skill_name === "string" ? toolCall.args.skill_name : null;
  // Memoize the parsed chart spec — `parseChartResult` does `JSON.parse` for
  // string results, returning a NEW object each call. Without this memo, every
  // streaming delta (text/thinking) re-renders ToolCallCard → new spec ref →
  // ChartMessage re-renders → Recharts re-layouts → ResponsiveContainer
  // briefly reports -1 dimensions → `RenderedTicksReporter` setState → React
  // detects too-many updates and bails with "Maximum update depth exceeded".
  const chartSpec = useMemo(
    () =>
      toolCall.name === "create_chart" && toolCall.status === "completed"
        ? parseChartResult(toolCall.result)
        : null,
    [toolCall.name, toolCall.status, toolCall.result],
  );
  const isChart = chartSpec !== null;

  // Image-preview parsing moved to generative-tool-payload.tsx (the ONE
  // centralized resolver renders it inline in both tool UI types).
  // send_file / send_folder return a JSON payload the frontend renders as a
  // clickable download card. Detect it once and memoize.
  const fileDownloadSpec = useMemo(
    () =>
      (toolCall.name === "send_file" || toolCall.name === "send_folder") &&
      toolCall.status === "completed"
        ? parseFileDownloadResult(toolCall.result)
        : null,
    [toolCall.name, toolCall.status, toolCall.result],
  );
  const isFileDownload = fileDownloadSpec !== null;
  // edit_file CodeDiff — memoized so streaming deltas don't re-derive the
  // find/replace lines on every render (the store swaps the toolCall object
  // immutably on every status/result change, so identity is the right dep).
  const editDiffSpec = useMemo(
    () =>
      isEditFile && toolCall.status === "completed"
        ? deriveEditDiff(toolCall)
        : null,
    [isEditFile, toolCall],
  );
  const isEditDiff = editDiffSpec !== null;

  const friendlyName = isComposio
    ? // The REAL platform name once branding resolves (GitHub, Slack…);
      // fallback is the platform the call ran through.
      branding?.appName ?? "Composio"
    : isMediaGeneration
    ? mediaOperationLabel(
        typeof toolCall.args?.operation === "string"
          ? (toolCall.args.operation as string)
          : undefined,
      )
    : isDateTime
    ? "Current Date & Time"
    : isRAGSearch
      ? "Knowledge Base Search"
      : isWebSearch
        ? "Web Search"
        : isDDGWebSearch
          ? "Web Search"
          : isDDGImageSearch
            ? "Image Search"
            : isDDGVideoSearch
              ? "Video Search"
              : isChart
          ? "Chart"
          : isEditDiff
            ? "Edit File"
            : isMemorySave
              ? "Memory"
              : isMemoryList
                ? "Memories"
                : isMemorySearch
                  ? "Memory Search"
                  : isShowTodo
            ? "Show Todo"
            : isManageTodo
              ? "Manage Todo"
              : isAskUser
            ? "Question"
              : isFileDownload
              ? fileDownloadSpec?.item_type === "folder"
                ? "Folder Download"
                : "File Download"
              : isLoadSkill
                ? loadedSkillName
                  ? formatSkillName(loadedSkillName)
                  : "Load Skill"
                : isListSkills
                  ? "Available Skills"
                  : toolCall.name === "create_file" || toolCall.name === "write_file" || toolCall.name === "create_file_chunk"
                    ? toolCall.name === "create_file"
                      ? "Create File"
                      : "Write File"
                    : toolCall.name === "read_file" || toolCall.name === "read_file_section"
                      ? "Read File"
                      : toolCall.name === "verify_path"
                        ? "Path Check"
                        : toolCall.name === "list_folder" || toolCall.name === "list_files" || toolCall.name === "list_workspace_files"
                          ? "Folder Contents"
                          : toolCall.name === "delete_file" || toolCall.name === "delete_folder"
                            ? "Delete File"
                            : toolCall.name === "create_folder"
                              ? "Create Folder"
                              : toolCall.name === "move_file" || toolCall.name === "rename_file"
                                ? toolCall.name === "move_file"
                                  ? "Move File"
                                  : "Rename File"
                                : toolCall.name === "web_fetch" || toolCall.name === "fetch_url"
                                  ? "Web Page"
                                  : toolCall.name === "run_python"
                    ? "Execute Python Code"
                    : toolCall.name === "run_terminal"
                    ? "Execute Code"
                    : !toolCall.name || toolCall.name.startsWith("pending-")
                      ? "Composing…"
                      : // UI-ONLY plain display name (user directive 2026-11-01):
                        // raw registry identifiers like `manage_custom_tool` /
                        // `custom_tools` / snake_case custom-tool names never
                        // render — the label is plain language.
                        toolDisplayName(toolCall.name);

  // PREMIUM TOOL ICONS (PRD Part D): the technical row's glyph comes from
  // the same hand-drawn SVG collection the simple row uses — consistent
  // stroke system, per-tool categories (never a generic wrench fallback),
  // animated only while this execution runs.

  const toggleExpanded = () => {
    // A user toggle DURING the run opts out of the settle auto-collapse
    // (manualDuringRun — same contract as the simple card).
    if (isRunning) setManualDuringRun(true);
    setExpanded((prev) => {
      const next = !prev;
      if (!next) setShowRaw(false);
      return next;
    });
  };

  // While still running: narrate what the agent is doing instead of the
  // finished label, and swap the chevron/raw toggle for a spinner — the
  // header becomes a step caption. (Note: `isRunning` is declared up top so
  // the auto-expand render-time adjustment can read it.)
  const isError = toolCall.status === "error";
  // Plain-language running caption (UI-only names — see tool-display-names).
  // PENDING-NAME GUARD (plain-names directive): the runtime pre-emits tool
  // calls before the name streams, naming them `pending-<n>`. That internal
  // placeholder must never reach the user ("Running Pending-0") — show a
  // neutral composing caption until the real name arrives.
  const isPendingName = !toolCall.name || toolCall.name.startsWith("pending-");
  const liveCaption = isPendingName
    ? "Preparing the next step…"
    : toolCaption(toolCall.name);
  // Live streamed-argument phase + primary-arg hint (Runtime PRD §21–§28).
  const { hint: liveHint } = useMemo(
    () => liveArgsPhase(toolCall),
    [toolCall],
  );

  return (
    /* assistant-ui "Tool call" element anatomy — SIMPLE TOOL NAME line, no
       card chrome: chevron · label (while running, shimmering) · primary-arg
       chip · checkmark once settled, with the ARGUMENTS + OUTPUT tucked
       behind the disclosure. Tapping the line collapses / enlarges it. */
    <div
      data-slot="tool-call"
      className={cn(
        isRunning && "step-card-in",
        "min-w-0 max-w-full overflow-visible",
        isError && "rounded-lg",
      )}
    >
      {/* NOT a native <button>: a div with role="button" + keyboard
          activation keeps full a11y while allowing nested interactive
          elements inside the details (button-in-button is invalid HTML). */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={toggleExpanded}
        onKeyDown={(e) => {
          // Nested interactive elements own their keys — activating them
          // must never ALSO toggle the disclosure.
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleExpanded();
          }
        }}
        className={cn(
          "mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors glass-chip-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
          isError && "hover:bg-[color-mix(in_srgb,var(--color-destructive)_14%,transparent)]",
        )}
      >
        {/* NO chevron, NO expand button (Task 24 spec): the row is a bare
            icon + label; the whole row is the disclosure control. */}

        {/* Tool name — a small accent glyph for recognition, then the
            label. NO icon box, NO card border: just the name on the line.
            The running→completed swap cross-fades (.mb-fade-in-soft keyed
            on the phase) instead of hard-cutting (PRD §20). */}
        {isRunning ? (
          <span key="running" className="mb-fade-in-soft flex min-w-0 items-center gap-2">
            {isComposio ? (
              <ComposioToolBadge branding={branding} size={16} />
            ) : (
              <PremiumToolIcon
                name={toolCall.name}
                args={(toolCall.args ?? undefined) as Record<string, unknown> | undefined}
                running={isRunning}
                size={14}
                className="text-muted-foreground shrink-0"
              />
            )}
            {/* STATIC running caption (Realtime PRD §16) — no shimmer. */}
            <span className="text-foreground/90 min-w-0 truncate text-sm font-medium">
              {liveCaption}
            </span>
          </span>
        ) : (
          <span key="settled" className="mb-fade-in-soft flex min-w-0 items-center gap-2">
            {isComposio ? (
              <ComposioToolBadge branding={branding} size={16} />
            ) : (
              <PremiumToolIcon
                name={toolCall.name}
                args={(toolCall.args ?? undefined) as Record<string, unknown> | undefined}
                running={isRunning}
                size={14}
                className={cn(
                  "shrink-0",
                  isError ? "text-destructive/80" : "text-muted-foreground",
                )}
              />
            )}
            <span
              className={cn(
                "min-w-0 truncate text-sm font-medium",
                isError ? "text-destructive/90" : "text-foreground/75",
              )}
            >
              {friendlyName}
            </span>
          </span>
        )}
        {/* The mono argument chip — the primary arg rides next to the label.
            While RUNNING the chip shows the LIVE streamed hint (Runtime PRD
            §22: the filename appears the moment it exists in the argument
            stream); once settled it shows the final primary arg. */}
        {isRunning && liveHint ? (
          <span className={cn(chipClass, "shrink truncate font-mono")}>
            <span className="ml-1 truncate">{liveHint}</span>
          </span>
        ) : displayHint && !isRunning ? (
          <span className={cn(chipClass, "mb-fade-in-soft shrink truncate")}>{displayHint}</span>
        ) : null}

        {/* Right side — CLEAN ROW (2026-11-14): no elapsed ticker while
            running, no duration badge, no ✓ tick when settled. Errors keep
            their quiet "Failed" chip; timing detail lives in the expanded
            details panel. NO raw toggle on the row (Task 24): the `</>`
            view lives INSIDE the expanded details. */}
        {!isRunning && isError ? (
          <span className="mb-fade-in-soft text-destructive ml-auto shrink-0 text-xs font-medium">
            Failed
          </span>
        ) : null}
      </div>

      {/* INLINE TODO PLAN (show_todo): the todo list UI renders directly in
          the MAIN RESPONSE — always visible beneath the tool bar, never
          hidden inside the disclosure. Enlarging (expanding) the bar reveals
          the PARSED CODE (raw JSON) via the panel below. */}
      {isShowTodo && toolCall.status === "completed" && (
        <TodoPreview
          turnId={turnId ?? undefined}
          todoIds={showTodoIds}
          fallbackTodos={parsedTodo?.todos}
          className="px-1.5 sm:px-2"
        />
      )}

      {/* INLINE MEMORY CHIPS (memory_save / memory_list): what the agent
          now remembers renders directly in the MAIN RESPONSE — always
          visible beneath the tool bar (same placement rule as the todo
          preview). The forget button deletes the real OPFS file
          memory_save wrote. */}
      {(isMemorySave || isMemoryList) && toolCall.status === "completed" && (
        <MemoryResult toolCall={toolCall} />
      )}

      {/* INLINE MANAGE-TODO PREVIEW — the affected todo renders in the
          MAIN RESPONSE (same rule as show_todo), never only inside the
          disclosure. */}
      {isManageTodo && toolCall.status === "completed" && parsedTodo?.todos.length ? (
        <TodoPreview
          turnId={turnId ?? undefined}
          todoIds={parsedTodo.todos.map((t) => t.id)}
          fallbackTodos={parsedTodo.todos}
        />
      ) : null}

      {/* GENERATIVE TOOL PAYLOAD (user round 12: cards render ONLY while
          EXPANDED): the tool's content card — web/image/video search result
          cards, web pages, charts, image previews, downloads, diffs,
          database + workspace sync, media deliverables — lives INSIDE the
          disclosure below. Nothing renders beneath the collapsed line
          ("remove the tool ui … visible even when not expanded"). */}

      {/* Disclosure panel — the ARGUMENTS/OUTPUT and every specialized
          renderer live behind the simple line. Height animates open/closed
          via the CollapsePanel grid trick. */}
      <CollapsePanel
        open={expanded}
        unmountWhenClosed
        instant
        renderContent={() => (
          <ToolResultSafety label="This tool result" toolCall={toolCall}>
          <div className="px-1.5 pt-0.5 pb-2 sm:px-2">
          {/* DETAILS HEADER (Task 24 spec: tool name · status · duration,
              with the raw/formatted toggle INSIDE the details — never on
              the row). Errors surface their status here too. */}
          {!isRunning && (
            <div className="mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-[var(--glass-border)] pb-1.5">
              <span className="min-w-0 truncate font-mono text-[0.65625rem] text-foreground/55">
                {toolCall.name || "tool"}
              </span>
              {isError ? (
                <span className="text-[0.6875rem] font-medium text-destructive">Failed</span>
              ) : (
                <span className="text-[0.6875rem] font-medium text-[var(--tool-ok)]">
                  Completed
                </span>
              )}
              <ToolDurationBadge
                startedAt={toolCall.startedAt}
                endedAt={toolCall.endedAt}
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowRaw((r) => !r);
                }}
                className={cn(
                  "glass-chip-hover ml-auto rounded-md px-1.5 py-0.5 font-mono text-[0.625rem] transition-colors",
                  showRaw ? "text-primary" : "text-muted-foreground hover:text-foreground",
                )}
                aria-pressed={showRaw}
              >
                {showRaw ? "formatted" : "raw"}
              </button>
            </div>
          )}
          {showRaw ? (
            <RawToolView toolCall={toolCall} resultText={resultText} />
          ) : isRunning ? (
            // While the tool is still running, show a prominent "Running…"
            // panel regardless of the tool's specialized renderer — the
            // renderer branches below all gate on `status === "completed"`
            // and would otherwise render an empty body. The panel surfaces
            // the tool's command/args so the user can see exactly what's
            // executing (e.g. the shell command for `run_terminal`).
            <RunningToolPanel toolCall={toolCall} turnId={turnId ?? undefined} />
          ) : toolCall.status === "completed" && hasGenerativePayload(toolCall) ? (
            // EXPANDED GENERATIVE VIEW (user round 12 + round 14): the
            // formatted card ONLY — the user asked for "proper formatted
            // cards, not cards that contain those raw output", so the raw
            // blob is never repeated under the card. The `</>` toggle
            // above still swaps to the raw view on demand.
            <GenerativeToolPayload toolCall={toolCall} />
          ) : isAskUser ? (
            <AskUserResult args={toolCall.args} resultText={resultText} />
          ) : isRunPython ? (
            <RunPythonResult toolCall={toolCall} resultText={resultText} />
          ) : isShowTodo && toolCall.status === "completed" ? (
            // Enlarging the show_todo tool shows the PARSED CODE (raw JSON
            // request/result) — the todo LIST UI itself renders inline above
            // (outside this panel), always visible in the main response.
            <RawToolView toolCall={toolCall} resultText={resultText} />
          ) : isMemorySearch && toolCall.status === "completed" ? (
            // memory_search → the matching memories as chips behind the
            // disclosure (search results can be many; not auto-shown).
            <MemoryResult toolCall={toolCall} />
          ) : isLoadSkill ? (
            <LoadSkillResult resultText={resultText} status={toolCall.status} />
          ) : isListSkills ? null : (
            // Default: arguments + output (pretty-printed). Expanding the
            // card shows exactly what went in and what came out.
            <GenericToolResult toolCall={toolCall} resultText={resultText} />
          )}
          </div>
          </ToolResultSafety>
        )}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// RunningToolPanel — prominent "Running…" body shown while a tool executes.
// Long-running tools (run_terminal, run_python) sit in this state for tens of
// seconds; without a dedicated panel the expanded card would be visually
// empty. The panel surfaces:
//   - A spinner + the live caption (e.g. "Executing code")
//   - The most relevant arg (command / code / url / query) so the user can
//     see exactly what's executing
//   - LIVE streaming output (stdout/stderr) as it arrives via `tool_output`
//     WSEvents — the SDK's runCodeStream / commands.run pipe output chunks
//     through the runtime into `toolCall.streamingOutput` /
//     `toolCall.streamingError` in real time. We render them here as a
//     monospace log tail (capped to the last ~6 KB so the DOM doesn't choke
//     on huge logs).
// ---------------------------------------------------------------------------

const STREAM_TAIL_BYTES = 6 * 1024;

function tailText(s: string | undefined, max: number = STREAM_TAIL_BYTES): string {
  if (!s) return "";
  if (s.length <= max) return s;
  return "…" + s.slice(s.length - max);
}

/** Live streaming text (SINGLE-LETTER streaming, user spec): useTypewriter
 *  buffers the growing text and reveals it one character at a time — a
 *  short initial hold, adaptive pace, full ink (NO per-letter fade/blur —
 *  the reveal pacing is the motion). `tint: false` keeps error red (the
 *  color rides `className`). */
function StreamLines({ text, tint = true, className }: { text: string; tint?: boolean; className?: string }) {
  const { text: revealed } = useTypewriter(text, true);
  return (
    <span className={cn(tint ? "text-foreground/85" : undefined, className)}>
      <LetterStream text={revealed} />
    </span>
  );
}

function RunningToolPanel({
  toolCall,
  turnId: _turnId,
}: {
  toolCall: ToolCall;
  turnId?: string | null;
}) {
  // Handle streaming args (when tool call is still being built by the LLM).
  // Show streaming args when the tool is pending (LLM composing) OR running
  // (tool executing but _streaming args haven't been replaced yet).
  const streamingArgs = (toolCall.args as { _streaming?: string })?._streaming;
  // Readable write-payload (file content / code / spec) extracted from the
  // partial JSON — shown INSTEAD of the raw JSON when present (the user
  // watches the AI write the file, not escaped JSON).
  const writeStream = streamingArgs ? extractWriteStream(streamingArgs) : null;

  // Pick the most informative arg to display
  const previewArg =
    (typeof toolCall.args?.command === "string" && toolCall.args.command) ||
    (typeof toolCall.args?.code === "string" && toolCall.args.code) ||
    (typeof toolCall.args?.cmd === "string" && toolCall.args.cmd) ||
    (typeof toolCall.args?.url === "string" && toolCall.args.url) ||
    (typeof toolCall.args?.query === "string" && toolCall.args.query) ||
    (typeof toolCall.args?.path === "string" && toolCall.args.path) ||
    null;

  const stdout = toolCall.streamingOutput ?? "";
  const stderr = toolCall.streamingError ?? "";
  const hasLiveOutput = stdout.length > 0 || stderr.length > 0;

  const liveCaptionForPanel = toolCaption(toolCall.name);

  return (
    <div className="space-y-3 py-2">
      {/* Header — tool name + spinner. */}
      <div className="flex items-center gap-2.5">
        <Loader2 className="text-primary h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
        <span className="text-foreground/90 text-sm font-medium">
          {liveCaptionForPanel}
        </span>
      </div>

      {/* Streaming args — keep visible while pending OR running.
          DON'T delete when the tool starts running — the user wants to see
          what command/code is being executed. When a write-payload (file
          content / code / spec) is detectable in the partial JSON, the
          READABLE extracted value is shown instead of the raw JSON (user
          directive 2026-10-02: the writing must be visible while it
          happens). */}
      {streamingArgs &&
        (writeStream ? (
          <LiveWritePreview stream={writeStream} label={streamingArgHint(streamingArgs)} />
        ) : (
          <div className="glass-well rounded-lg border border-[var(--glass-border)] p-3">
            <div className="text-muted-foreground mb-1.5 text-[0.625rem] font-medium tracking-wide uppercase">
              {toolCall.status === "pending" ? "Composing" : "Arguments"}
            </div>
            <StreamingArgsDisplay args={streamingArgs} />
          </div>
        ))}
      {/* Show the final args when the tool is running AND streaming args
          are gone (replaced by parsed args). If streaming args still exist,
          they're shown above — don't duplicate. */}
      {!streamingArgs && previewArg && (
        <div className="glass-well rounded-lg border border-[var(--glass-border)] p-3">
          <div className="text-muted-foreground mb-1.5 text-[0.625rem] font-medium tracking-wide uppercase">
            Arguments
          </div>
          <pre className="scrollbar-thin max-h-64 overflow-auto font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words">
            {previewArg}
          </pre>
        </div>
      )}
      {hasLiveOutput && (
        <div className="glass-well scrollbar-thin overflow-hidden rounded-lg border border-[var(--glass-border)]">
          <div className="text-muted-foreground flex items-center justify-between border-b border-[var(--glass-border)] px-3 py-2 text-[0.625rem] font-medium tracking-wide uppercase">
            <span className="flex items-center gap-1.5">
              <span className="bg-primary/70 inline-block h-1.5 w-1.5 animate-pulse rounded-full" />
              Live output
            </span>
            <span>
              {stdout.length + stderr.length} bytes
            </span>
          </div>
          <pre className="text-foreground/85 max-h-72 scrollbar-thin overflow-y-auto p-3 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words">
            {stderr && <StreamLines text={tailText(stderr)} tint={false} className="text-destructive" />}
            {stdout && <StreamLines text={tailText(stdout)} />}
          </pre>
        </div>
      )}
    </div>
  );
}

/** Image preview moved to generative-tool-payload.tsx (the centralized
 *  resolver renders it INLINE in both tool UI types). */

/** Streaming args display — shows the LLM writing tool call arguments in
 *  realtime. Auto-scrolls to the bottom so the user always sees the latest
 *  text. Only shows the last 2000 characters to prevent DOM bloat. */
function StreamingArgsDisplay({ args }: { args: string }) {
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [args]);
  return (
    <pre
      ref={preRef}
      className="scrollbar-thin max-h-48 overflow-auto border border-[var(--glass-border)] bg-[var(--glass-well-fill)] rounded-lg p-2.5 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words"
    >
      <StreamLines text={args.slice(-2000)} />
      <span className="ml-0.5 inline-block h-3 w-1.5 align-middle animate-pulse rounded-xs bg-primary/70" aria-hidden />
    </pre>
  );
}
