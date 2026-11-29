"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ToolCall } from "@/types";
import {
  ArrowRight,
  Wrench,
  Clock,
  Search,
  Globe,
  SquareTerminal,
  Download,
  FileMinus,
  FilePlus,
  FileSearch,
  FolderOpen,
  FolderPlus,
  ListChecks,
  ListTodo,
  MessageCircleQuestion,
  Loader2,
  Sparkles,
  BarChart3,
  PenLine,
  Brain,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { chipClass, CollapsePanel, LetterStream, useTypewriter } from "@/components/assistant-ui/elements";
import { toolCaption } from "@/lib/agent-step-captions";
import { friendlyStep } from "@/lib/agent-friendly-steps";
import { toolDisplayName } from "@/lib/tool-display-names";
import { resolveEffectiveToolCall } from "@/lib/agent/tool-umbrella";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { OrbCursor } from "@/components/assistant-ui/elements";
import { TodoPreview, parseTodoResult } from "./todo-preview";
import { ToolDurationBadge } from "./tool-duration";
import { ChartMessage, parseChartResult } from "./chart-message";
import { ApprovalCard } from "@/components/assistant-ui/elements/tool-call";
import { DateTimeResult } from "./tool-results/datetime";
import { RAGSearchResults } from "./tool-results/rag";
import { WebSearchResults, parseWebSearch } from "./tool-results/web-search";
import { LoadSkillResult, formatSkillName } from "./tool-results/skills";
import { AskUserResult } from "./tool-results/ask-user";
import { GenericToolResult, RawToolView } from "./tool-results/generic";
import { RunPythonResult } from "./tool-results/run-python";
import { FileDownloadResult, parseFileDownloadResult } from "./tool-results/file-download";
import { EditFileDiff } from "./tool-results/edit-diff";
import { MemoryResult } from "./tool-results/memory";
import { KnowledgeBaseResult } from "./tool-results/knowledge-base";
import { WebSessionResult, parseWebSessionResult } from "./tool-results/web-session";
import { BrowserResult, parseBrowserResult } from "./tool-results/use-browser";
import { WebPageResult } from "./tool-results/web-page";
import { ImageInspectionResult } from "./tool-results/image-inspection";
import { MediaGenerationResult, mediaOperationLabel } from "./tool-results/media-generation";
import { deriveEditDiff } from "@/lib/agent-tool-steps";
import { useAuthStore } from "@/stores/auth-store";
import { isComposioToolName, useComposioBranding } from "@/lib/composio/branding";
import { ComposioToolBadge } from "./tool-results/composio-branding";
import {
  WebSearchResults as DDGWebResults,
  ImageSearchResults as DDGImageResults,
  VideoSearchResults as DDGVideoResults,
} from "./tool-results";

interface ToolCallCardProps {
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
    <div className="mt-1.5 ml-5 min-w-0 overflow-hidden rounded-lg border border-foreground/10 bg-foreground/[0.03]">
      <div className="flex items-center justify-between gap-2 border-b border-foreground/8 px-2.5 py-1.5">
        <span className="flex min-w-0 items-center gap-1.5 text-[10px] font-medium tracking-wide uppercase text-muted-foreground">
          <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary/80" aria-hidden />
          {label && (
            <span className="min-w-0 truncate font-mono normal-case tracking-normal text-foreground/60">{label}</span>
          )}
        </span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground/80">
          {stream.rawLen.toLocaleString()} chars · {lines.toLocaleString()} lines
        </span>
      </div>
      <pre
        ref={preRef}
        className="scrollbar-thin max-h-40 overflow-y-auto p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground/85"
      >
        {tail}
        <OrbCursor variant="C2" size={11} />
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
    return <SimpleToolCallCard toolCall={toolCall} turnId={turnId} />;
  }
  return <TechnicalToolCallCard toolCall={toolCall} turnId={turnId} />;
});

// ---------------------------------------------------------------------------
// SIMPLE MODE — one non-expandable friendly line per tool call.
// ---------------------------------------------------------------------------



function SimpleToolCallCard({ toolCall: rawToolCall, turnId }: ToolCallCardProps) {
  // UMBRELLA RESOLUTION (tool consolidation): an umbrella call like
  // `files {action:"read_file", path}` renders EXACTLY like a granular
  // `read_file` call — every name-matching flag, verb and spec parser below
  // sees the resolved call. Non-umbrella calls pass through by reference.
  const toolCall = resolveEffectiveToolCall(rawToolCall);
  const isRunning =
    toolCall.status === "running" || toolCall.status === "pending";
  const isError = toolCall.status === "error";
  const isCompleted = toolCall.status === "completed";
  // Composio platform branding (PRD §18–§23, §25): composio_* calls show
  // the REAL app logo + name, resolved dynamically from Composio metadata —
  // never the generic agent glyph when a valid logo exists.
  const isComposio = isComposioToolName(toolCall.name);
  const branding = useComposioBranding(useAuthStore.getState().user?.id, toolCall);
  // The friendly narration for the settled line ("Searched the web for
  // "weather"") and its glyph, both from the shared plain-language rules.
  const step = useMemo(() => friendlyStep(toolCall), [toolCall]);
  const ToolIcon = step.icon;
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
  // response: the todo plan, remembered-memory chips, charts, images,
  // downloads, Q&A transcripts. Those still render beneath the line —
  // everything else is just the sentence.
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
  const chartSpec = useMemo(
    () =>
      toolCall.name === "create_chart" && isCompleted
        ? parseChartResult(toolCall.result)
        : null,
    [toolCall.name, isCompleted, toolCall.result],
  );
  const fileDownloadSpec = useMemo(
    () =>
      (toolCall.name === "send_file" || toolCall.name === "send_folder") && isCompleted
        ? parseFileDownloadResult(toolCall.result)
        : null,
    [toolCall.name, isCompleted, toolCall.result],
  );
  const imagePreviewSpec = useMemo(() => {
    if (toolCall.name !== "preview_image" || !isCompleted || !toolCall.result) return null;
    const extract = (obj: Record<string, unknown>): { url: string; alt?: string; error?: string } | null => {
      const output = obj.output as Record<string, unknown> | undefined;
      if (output && typeof output === "object") {
        const url = String(output.url || "");
        if (url || output.error) {
          return { url, alt: output.alt as string | undefined, error: output.error as string | undefined };
        }
      }
      const url2 = String(obj.url || "");
      if (url2 || obj.error) {
        return { url: url2, alt: obj.alt as string | undefined, error: obj.error as string | undefined };
      }
      return null;
    };
    if (typeof toolCall.result === "object") return extract(toolCall.result as Record<string, unknown>);
    if (typeof toolCall.result === "string") {
      try {
        const obj = JSON.parse(toolCall.result) as Record<string, unknown>;
        const spec = extract(obj);
        if (spec) return spec;
      } catch {
        if (toolCall.result.startsWith("http") || toolCall.result.startsWith("data:image/")) {
          return { url: toolCall.result, alt: "" };
        }
      }
    }
    return null;
  }, [toolCall.name, isCompleted, toolCall.result]);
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
  // media_generation — Pollinations deliverables (image/video/audio/3D,
  // balance cards, model lists) render inline: content, never chrome.
  const isMediaGeneration = toolCall.name === "media_generation";
  // knowledge_base — the unified KB tool's payload chips (save/search/
  // hosted-file link) render beneath the narration line, same slot as the
  // memory chips. ONE presentation for the whole tool — the internal op
  // never appears as a separate tool.
  const isKnowledgeBase = toolCall.name === "knowledge_base";

  // ROW DISCLOSURE (Task 24): the simple line is now a full expandable row —
  // tapping anywhere on it reveals the tool's details (name · status ·
  // duration · arguments · output) exactly like the technical row, just
  // with the friendly sentence as the label.
  const [detailsOpen, setDetailsOpen] = useState(false);

  return (
    <div data-slot="tool-call" className="step-card-in min-w-0 max-w-full">
      {/* The row — icon + friendly sentence + status. The WHOLE row toggles
          the details (no chevron, no separate button). A div with
          role="button" (NOT a native <button>): keeps full a11y while the
          nested details may hold interactive elements. */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={detailsOpen}
        onClick={(e) => {
          if (e.target !== e.currentTarget && (e.target as HTMLElement).closest("button")) return;
          setDetailsOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setDetailsOpen((v) => !v);
          }
        }}
        className="mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {isComposio ? (
          <ComposioToolBadge branding={branding} size={14} />
        ) : (
          <ToolIcon
            className={cn(
              "h-3.5 w-3.5 shrink-0",
              isError ? "text-destructive/80" : "text-muted-foreground",
            )}
            aria-hidden
          />
        )}
        {/* Platform identity chip — the app name rides next to the badge
            (PRD §26: “GitHub — …”), before the friendly sentence. */}
        {isComposio && branding?.appName ? (
          <span className="bg-foreground/[0.06] text-foreground/75 inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium">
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
                  <span className="font-normal text-foreground/55">{step.detail}</span>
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
              <span className="ml-1 min-w-0 shrink truncate font-mono text-[11px] text-foreground/45">
                {toolCall.args.toolName.trim()}
              </span>
            ) : null}
            {/* "Failed" badge — `isError` alone: it is mutually exclusive
                with isCompleted, so the old `isCompleted && isError` guard
                was always false and the badge never rendered. */}
            {isError && (
              <span className="text-destructive/90 ml-auto shrink-0 text-xs font-medium">Failed</span>
            )}
          </>
        )}
      </div>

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
      {isKnowledgeBase && isCompleted && <KnowledgeBaseResult toolCall={toolCall} />}
      {chartSpec && <ChartMessage spec={chartSpec} />}
      {imagePreviewSpec && <ImagePreviewResult spec={imagePreviewSpec} />}
      {/* inspect_image (Runtime PRD §54/§111) — the analyzed image + the
          vision description render inline; content, not chrome. */}
      {toolCall.name === "inspect_image" && isCompleted && (
        <ImageInspectionResult result={toolCall.result} />
      )}
      {fileDownloadSpec && <FileDownloadResult payload={fileDownloadSpec} />}
      {/* web_fetch / fetch_url — NO page preview (PRD §6): Web Fetch
          retrieves content; visual browsing belongs to the Browser tool.
          The row's own details disclosure shows args + output. */}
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
      {isMediaGeneration && <MediaGenerationResult toolCall={toolCall} />}
      {/* run_python output lives INSIDE the disclosure (fix 2026-11-14:
          "python tool output is visible even if collapsed") — the friendly
          answer is content the user summons by tapping the row, never an
          always-on block beneath the collapsed line. */}

      {/* ROW DETAILS (Task 24) — the whole row toggles this disclosure:
          tool name · status · duration · arguments · output. Same anatomy
          as the technical row's expanded panel, in friendly-mode clothes. */}
      <CollapsePanel open={detailsOpen}>
        <div className="px-1.5 pb-2 sm:px-2">
          {runPythonAnswer && (
            <p className="text-foreground/80 px-0.5 pb-2 pt-1 text-[13px] leading-relaxed break-words whitespace-pre-wrap">
              {runPythonAnswer.length > 600
                ? `${runPythonAnswer.slice(0, 600).trimEnd()}…`
                : runPythonAnswer}
            </p>
          )}
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-foreground/10 pb-1.5">
            <span className="min-w-0 truncate font-mono text-[10.5px] text-foreground/55">
              {toolCall.name || "tool"}
            </span>
            {isError ? (
              <span className="text-[11px] font-medium text-destructive">Failed</span>
            ) : isCompleted ? (
              <span className="text-[11px] font-medium text-[var(--tool-ok)]">
                Completed
              </span>
            ) : null}
            <ToolDurationBadge
              startedAt={toolCall.startedAt}
              endedAt={toolCall.endedAt}
            />
          </div>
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
        </div>
      </CollapsePanel>
    </div>
  );
}

// ---------------------------------------------------------------------------
// TECHNICAL MODE — the disclosure line: arguments + output when expanded.
// ---------------------------------------------------------------------------

function TechnicalToolCallCard({ toolCall: rawToolCall, turnId }: ToolCallCardProps) {
  // UMBRELLA RESOLUTION (tool consolidation) — same contract as in
  // SimpleToolCallCard: specialized renderers key on the granular name.
  const toolCall = resolveEffectiveToolCall(rawToolCall);
  // Collapsed by default — the bar acts as the toggle. `showRaw` swaps the
  // formatted view for args + raw output (the </> button). Charts are the
  // exception: they're only useful when visible, so expand them by default.
  const isRunPython = toolCall.name === "run_python";
  // Composio platform branding (PRD §18–§23, §25): composio_* calls show
  // the REAL app logo + name, resolved dynamically from Composio metadata.
  const isComposio = isComposioToolName(toolCall.name);
  const branding = useComposioBranding(useAuthStore.getState().user?.id, toolCall);
  // DDG search tools — detect and auto-expand
  const isDDGWebSearch = toolCall.name === "web_search" && toolCall.status === "completed";
  const isDDGImageSearch = toolCall.name === "image_search" && toolCall.status === "completed";
  const isDDGVideoSearch = toolCall.name === "video_search" && toolCall.status === "completed";
  const isAnyDDGSearch =
    isDDGWebSearch || isDDGImageSearch || isDDGVideoSearch;

  const [expanded, setExpanded] = useState(
    toolCall.name === "ask_user" ||
      // media_generation — the generated media / balance card is the
      // payload; expand the disclosure when it lands.
      (toolCall.name === "media_generation" && toolCall.status === "completed") ||
      (toolCall.name === "create_chart" &&
        toolCall.status === "completed" &&
        parseChartResult(toolCall.result) !== null) ||
      (toolCall.name === "preview_image" && toolCall.status === "completed") ||
      ((toolCall.name === "send_file" || toolCall.name === "send_folder") &&
        toolCall.status === "completed" &&
        parseFileDownloadResult(toolCall.result) !== null) ||
      isAnyDDGSearch ||
      // web_fetch: no auto-expand — the LIVE page preview lives INSIDE the
      // disclosure (visible only after the user enlarges the tool call), so
      // the card rests collapsed like every other tool.
      // edit_file: the CodeDiff is the payload — expand when it landed.
      (toolCall.name === "edit_file" &&
        toolCall.status === "completed" &&
        deriveEditDiff(toolCall) !== null),
  );
  const [showRaw, setShowRaw] = useState(false);

  // PAYLOAD AUTO-EXPAND: tools whose disclosure IS the content. Declared
  // before the running-transition block so the settle branch can keep them
  // open. Name-based (not result-based) — it gates the SETTLE decision,
  // while the fix-up block below re-asserts expansion once results land.
  const payloadAutoExpand =
    toolCall.name === "ask_user" ||
    toolCall.name === "media_generation" ||
    toolCall.name === "preview_image" ||
    toolCall.name === "web_search" ||
    toolCall.name === "image_search" ||
    toolCall.name === "video_search" ||
    toolCall.name === "create_chart" ||
    toolCall.name === "send_file" ||
    toolCall.name === "send_folder" ||
    toolCall.name === "edit_file";

  // Auto-expand while a long-running tool (run_terminal, run_python, etc.)
  // is in flight so the user can see the live output without having to
  // click — then FOLD BACK to the compact row when it settles (fix
  // 2026-11-14: "python tool output is visible even if collapsed" — the
  // settle used to leave the card stuck open). A manual toggle during the
  // run is honored: the settle only collapses cards the auto-expand opened.
  //
  // Implemented with the render-time "adjust state when a prop changes"
  // pattern from the React docs instead of a useEffect + setState (which
  // triggers cascading renders and is flagged by the React Compiler lint).
  const isRunning = toolCall.status === "running" || toolCall.status === "pending";
  // LIVE-MOUNT FIX: cards created during a live run mount ALREADY running,
  // so the idle→running transition below never fires for them (the card
  // stayed collapsed and never showed live output). Mount-time running
  // counts as the auto-expand trigger too.
  const [prevIsRunning, setPrevIsRunning] = useState(false);
  const [manualDuringRun, setManualDuringRun] = useState(false);
  if (isRunning !== prevIsRunning) {
    setPrevIsRunning(isRunning);
    // Auto-expand on running transition (idle → running).
    if (isRunning) {
      setManualDuringRun(false);
      setExpanded(true);
    } else if (!manualDuringRun && !payloadAutoExpand) {
      // Settle (running → completed/error): collapse back to the compact
      // row so the finished stack stays minimal. A user who opened it
      // themselves keeps it open (manualDuringRun). Payload cards —
      // media_generation, preview_image, DDG searches, charts, downloads,
      // edit diffs: the disclosure IS the content — they stay expanded on
      // settle (the fix-up block below re-asserts it).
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

  const resultText =
    toolCall.result !== undefined
      ? typeof toolCall.result === "string"
        ? toolCall.result
        : JSON.stringify(toolCall.result, null, 2)
      : "";

  const isDateTime =
    (toolCall.name === "get_current_datetime" || toolCall.name === "current_datetime") &&
    toolCall.status === "completed";
  const isRAGSearch =
    (toolCall.name === "search_knowledge_base" || toolCall.name === "search_documents") &&
    toolCall.status === "completed" &&
    typeof toolCall.result === "string";
  const webResults =
    (toolCall.name === "web_search_tool" ||
      toolCall.name === "search_web" ||
      toolCall.name === "web_search") &&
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
  const isWebFetch =
    (toolCall.name === "web_fetch" || toolCall.name === "fetch_url") &&
    toolCall.status === "completed";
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
  // knowledge_base — ONE unified tool, ONE presentation: saves render inline
  // chips in the main response; searches/lists render chips behind the
  // disclosure (same placement rules as the memory tools).
  const isKnowledgeBase = toolCall.name === "knowledge_base";
  const kbAction = isKnowledgeBase ? String(toolCall.args?.action ?? "") : null;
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

  // Parse image preview result — same pattern as chartSpec.
  const imagePreviewSpec = useMemo(() => {
    if (toolCall.name !== "preview_image" || toolCall.status !== "completed") return null;
    const result = toolCall.result;
    if (!result) return null;
    const extractSpec = (obj: Record<string, unknown>): { url: string; alt?: string; error?: string } | null => {
      const output = obj.output as Record<string, unknown> | undefined;
      if (output && typeof output === "object") {
        const url = String(output.url || "");
        if (url || output.error) {
          return { url, alt: output.alt as string | undefined, error: output.error as string | undefined };
        }
      }
      const url2 = String(obj.url || "");
      if (url2 || obj.error) {
        return { url: url2, alt: obj.alt as string | undefined, error: obj.error as string | undefined };
      }
      return null;
    };
    if (typeof result === "object") {
      return extractSpec(result as Record<string, unknown>);
    }
    if (typeof result === "string") {
      try {
        const obj = JSON.parse(result) as Record<string, unknown>;
        const spec = extractSpec(obj);
        if (spec) return spec;
      } catch {
        if (result.startsWith("http://") || result.startsWith("https://") || result.startsWith("data:image/")) {
          return { url: result, alt: "" };
        }
      }
    }
    return null;
  }, [toolCall.name, toolCall.status, toolCall.result]);
  const isImagePreview = imagePreviewSpec !== null;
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
  // Web-session tools (start_web_session / manage_web_session — exposed to
  // background agent jobs) get a rich card. Same memoized-parse pattern as
  // the chart/fileDownload specs above.
  const webSessionResultSpec = useMemo(
    () =>
      (toolCall.name === "start_web_session" || toolCall.name === "manage_web_session") &&
      toolCall.status === "completed"
        ? parseWebSessionResult(toolCall.result)
        : null,
    [toolCall.name, toolCall.status, toolCall.result],
  );
  const isWebSessionResult = webSessionResultSpec !== null;
  // use_browser — the ONE unified browser tool: its result card carries the
  // 🌐 Browser identity (never a Composio integration, PRD §21/§25).
  const browserResultSpec = useMemo(
    () =>
      toolCall.name === "use_browser" && toolCall.status === "completed"
        ? parseBrowserResult(toolCall.result)
        : null,
    [toolCall.name, toolCall.status, toolCall.result],
  );
  const isBrowserResult = browserResultSpec !== null;
  // A chart that finishes after this card mounted (live streaming) won't
  // have triggered the initial-state default — expand it on transition.
  // Same for file_download cards and the edit_file diff (the card IS the
  // content). Uses the same render-time adjustment pattern as the running
  // auto-expand above (no effect → no cascading render).
  const [prevAutoExpand, setPrevAutoExpand] = useState(false);
  // LIVE-SETTLE FIX: media_generation / preview_image / DDG searches
  // finished after mount never expanded live (the old expression only
  // covered chart/file/diff) — a live-generated image or search-result row
  // stayed hidden behind the disclosure while the same card mounted
  // expanded after refresh. Include every payload tool.
  const autoExpand =
    isChart || isFileDownload || isEditDiff ||
    ((toolCall.name === "media_generation" || toolCall.name === "preview_image" ||
      toolCall.name === "web_search" || toolCall.name === "image_search" ||
      toolCall.name === "video_search") && toolCall.status === "completed");
  if (autoExpand !== prevAutoExpand) {
    setPrevAutoExpand(autoExpand);
    if (autoExpand) setExpanded(true);
  }

  const hasSpecialRenderer =
    isDateTime || isRAGSearch || isWebSearch || isAskUser || isMediaGeneration || isChart || isRunPython || isFileDownload || isAnyDDGSearch || isShowTodo || isManageTodo || isEditDiff || isMemorySave || isMemoryList || isMemorySearch || isImagePreview || isWebSessionResult || isBrowserResult || isWebFetch;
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
    : isBrowserResult
    ? "Browser"
    : isWebSessionResult
    ? "Web Session"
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

  const ToolIcon = isMediaGeneration
    ? Sparkles
    : isBrowserResult
    ? Globe
    : isWebSessionResult
    ? Globe
    : isDateTime
    ? Clock
    : isRAGSearch
      ? Search
      : isWebSearch
        ? Globe
        : isChart
          ? BarChart3
          : isEditDiff
            ? PenLine
            : isMemorySave || isMemoryList || isMemorySearch
              ? Brain
              : isShowTodo
            ? ListChecks
            : isManageTodo
              ? ListTodo
              : isAskUser
                ? MessageCircleQuestion
                : isFileDownload
                  ? Download
                  : isRunPython || toolCall.name === "run_terminal"
                    ? SquareTerminal
                    : toolCall.name === "create_file" || toolCall.name === "write_file" || toolCall.name === "create_file_chunk"
                      ? FilePlus
                      : toolCall.name === "read_file" || toolCall.name === "read_file_section" || toolCall.name === "verify_path"
                        ? FileSearch
                        : toolCall.name === "list_folder" || toolCall.name === "list_files" || toolCall.name === "list_workspace_files"
                          ? FolderOpen
                          : toolCall.name === "delete_file" || toolCall.name === "delete_folder"
                            ? FileMinus
                            : toolCall.name === "create_folder"
                              ? FolderPlus
                              : toolCall.name === "move_file" || toolCall.name === "rename_file"
                                ? ArrowRight
                                : toolCall.name === "web_fetch" || toolCall.name === "fetch_url"
                                  ? Globe
                                  : Wrench;

  const toggleExpanded = () => {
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
        "step-card-in min-w-0 max-w-full overflow-visible",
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
          "mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
          isError && "hover:bg-destructive/10",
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
              <ToolIcon className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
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
              <ToolIcon
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  isError ? "text-destructive/80" : "text-muted-foreground",
                )}
                aria-hidden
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

      {/* INLINE KB CHIPS (knowledge_base save / save_file): what the agent
          just persisted to the workspace Knowledge Base renders directly in
          the MAIN RESPONSE — the AI-saved knowledge is content the user
          cares about, never chrome. */}
      {isKnowledgeBase && (kbAction === "save" || kbAction === "save_file") && toolCall.status === "completed" && (
        <KnowledgeBaseResult toolCall={toolCall} />
      )}

      {/* Disclosure panel — the ARGUMENTS/OUTPUT and every specialized
          renderer live behind the simple line. Height animates open/closed
          via the CollapsePanel grid trick. */}
      <CollapsePanel open={expanded}>
        <div className="px-1.5 pt-0.5 pb-2 sm:px-2">
          {/* DETAILS HEADER (Task 24 spec: tool name · status · duration,
              with the raw/formatted toggle INSIDE the details — never on
              the row). Errors surface their status here too. */}
          {!isRunning && (
            <div className="mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-foreground/10 pb-1.5">
              <span className="min-w-0 truncate font-mono text-[10.5px] text-foreground/55">
                {toolCall.name || "tool"}
              </span>
              {isError ? (
                <span className="text-[11px] font-medium text-destructive">Failed</span>
              ) : (
                <span className="text-[11px] font-medium text-[var(--tool-ok)]">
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
                  "ml-auto rounded-md px-1.5 py-0.5 font-mono text-[10px] transition-colors hover:bg-foreground/10",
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
          ) : toolCall.status === "completed" && isWebSessionResult && webSessionResultSpec ? (
            <WebSessionResult data={webSessionResultSpec} />
          ) : toolCall.status === "completed" && isBrowserResult ? (
            <BrowserResult toolCall={toolCall} />
          ) : toolCall.status === "completed" && isDateTime ? (
            <DateTimeResult result={resultText} />
          ) : toolCall.status === "completed" && isRAGSearch ? (
            <RAGSearchResults result={resultText} />
          ) : toolCall.status === "completed" && isWebSearch && webResults ? (
            <WebSearchResults data={webResults} />
          ) : toolCall.status === "completed" && isChart && chartSpec ? (
            <ChartMessage spec={chartSpec} />
          ) : toolCall.status === "completed" && isImagePreview && imagePreviewSpec ? (
            <ImagePreviewResult spec={imagePreviewSpec} />
          ) : toolCall.status === "completed" && toolCall.name === "inspect_image" ? (
            <ImageInspectionResult result={toolCall.result} />
          ) : toolCall.status === "completed" && isFileDownload && fileDownloadSpec ? (
            <FileDownloadResult payload={fileDownloadSpec} />
          ) : isWebFetch ? (
            // web_fetch / fetch_url — the retrieved content (host, title,
            // extracted text) renders inside the disclosure. No webpage
            // preview (PRD §6) — the Browser tool owns visual browsing.
            <WebPageResult toolCall={toolCall} />
          ) : toolCall.status === "completed" && isDDGWebSearch ? (
            <DDGWebResults result={toolCall.result} />
          ) : toolCall.status === "completed" && isDDGImageSearch ? (
            <DDGImageResults result={toolCall.result} />
          ) : toolCall.status === "completed" && isDDGVideoSearch ? (
            <DDGVideoResults result={toolCall.result} />
          ) : toolCall.name === "media_generation" ? (
            // media_generation — the full Pollinations presentation (media
            // deliverables, balance/usage cards, live model lists, honest
            // failures + cancellations) takes priority over the raw JSON view.
            <MediaGenerationResult toolCall={toolCall} />
          ) : isAskUser ? (
            <AskUserResult args={toolCall.args} resultText={resultText} />
          ) : isRunPython ? (
            <RunPythonResult toolCall={toolCall} resultText={resultText} />
          ) : isShowTodo && toolCall.status === "completed" ? (
            // Enlarging the show_todo tool shows the PARSED CODE (raw JSON
            // request/result) — the todo LIST UI itself renders inline above
            // (outside this panel), always visible in the main response.
            <RawToolView toolCall={toolCall} resultText={resultText} />
          ) : isManageTodo && toolCall.status === "completed" && parsedTodo?.todos.length ? (
            // One-row preview of the affected todo (create/update) with its
            // live status.
            <TodoPreview
              turnId={turnId ?? undefined}
              todoIds={parsedTodo.todos.map((t) => t.id)}
              fallbackTodos={parsedTodo.todos}
            />
          ) : isEditDiff ? (
            // edit_file → the find/replace pair as a unified CodeDiff
            // (assistant-ui "Code diff" element) — tinted, gutter-marked,
            // line-staggered. The `</>` toggle above swaps to the raw
            // arguments/output view.
            <EditFileDiff toolCall={toolCall} />
          ) : isMemorySearch && toolCall.status === "completed" ? (
            // memory_search → the matching memories as chips behind the
            // disclosure (search results can be many; not auto-shown).
            <MemoryResult toolCall={toolCall} />
          ) : isKnowledgeBase && (kbAction === "search" || kbAction === "list") && toolCall.status === "completed" ? (
            // knowledge_base search/list → the matches as chips behind the
            // disclosure. Everything else (get/update/delete/file links)
            // falls through to the default raw view when expanded.
            <KnowledgeBaseResult toolCall={toolCall} />
          ) : isLoadSkill ? (
            <LoadSkillResult resultText={resultText} status={toolCall.status} />
          ) : isListSkills ? null : (
            // Default: arguments + output (pretty-printed). Expanding the
            // card shows exactly what went in and what came out.
            <GenericToolResult toolCall={toolCall} resultText={resultText} />
          )}
        </div>
      </CollapsePanel>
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
  turnId,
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
          <div className="bg-foreground/[0.03] rounded-lg border border-foreground/8 p-3">
            <div className="text-muted-foreground mb-1.5 text-[10px] font-medium tracking-wide uppercase">
              {toolCall.status === "pending" ? "Composing" : "Arguments"}
            </div>
            <StreamingArgsDisplay args={streamingArgs} />
          </div>
        ))}
      {/* Show the final args when the tool is running AND streaming args
          are gone (replaced by parsed args). If streaming args still exist,
          they're shown above — don't duplicate. */}
      {!streamingArgs && previewArg && (
        <div className="bg-foreground/[0.03] rounded-lg border border-foreground/8 p-3">
          <div className="text-muted-foreground mb-1.5 text-[10px] font-medium tracking-wide uppercase">
            Arguments
          </div>
          <pre className="scrollbar-thin max-h-64 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words">
            {previewArg}
          </pre>
        </div>
      )}
      {hasLiveOutput && (
        <div className="bg-foreground/[0.03] scrollbar-thin overflow-hidden rounded-lg border border-foreground/8">
          <div className="text-muted-foreground flex items-center justify-between border-b border-foreground/8 px-3 py-2 text-[10px] font-medium tracking-wide uppercase">
            <span className="flex items-center gap-1.5">
              <span className="bg-primary/70 inline-block h-1.5 w-1.5 animate-pulse rounded-full" />
              Live output
            </span>
            <span>
              {stdout.length + stderr.length} bytes
            </span>
          </div>
          <pre className="text-foreground/85 max-h-72 scrollbar-thin overflow-y-auto p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words">
            {stderr && <StreamLines text={tailText(stderr)} tint={false} className="text-destructive" />}
            {stdout && <StreamLines text={tailText(stdout)} />}
          </pre>
        </div>
      )}
    </div>
  );
}

/** Image preview — renders an inline image from a URL or base64 data URI.
 *  Used by the `preview_image` tool. Receives the already-parsed spec. */
function ImagePreviewResult({ spec }: { spec: { url: string; alt?: string; error?: string } }) {
  if (spec.error) {
    return <p className="text-destructive text-xs py-2">{spec.error}</p>;
  }
  if (!spec.url) {
    return <p className="text-muted-foreground text-xs py-2">No image data.</p>;
  }
  return (
    <div className="py-2 space-y-2">
      {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/no-noninteractive-element-interactions -- raw <img> for sandbox-generated data URLs; onError is a load-failure handler, not an interaction */}
      <img
        src={spec.url}
        alt={spec.alt ?? "AI-generated image preview"}
        className="max-w-full rounded-xl border border-border animate-fade-scale"
        style={{ maxHeight: "500px" }}
        loading="lazy"
        onError={(e) => {
          (e.target as HTMLImageElement).style.display = "none";
          const parent = (e.target as HTMLImageElement).parentElement;
          if (parent) {
            parent.innerHTML = '<p class="text-destructive text-xs py-2">Failed to load image. The URL may be invalid or blocked by CORS.</p>';
          }
        }}
      />
      {spec.alt && (
        <p className="text-muted-foreground text-xs text-center">{spec.alt}</p>
      )}
    </div>
  );
}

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
      className="scrollbar-thin max-h-48 overflow-auto border border-foreground/10 bg-background/60 rounded-lg p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words"
    >
      <StreamLines text={args.slice(-2000)} />
      <OrbCursor variant="C2" size={12} />
    </pre>
  );
}
