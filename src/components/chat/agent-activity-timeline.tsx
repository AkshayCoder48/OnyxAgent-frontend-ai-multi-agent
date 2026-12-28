"use client";

/**
 * AGENT ACTIVITY TIMELINE — the third tool-display mode ("activity"),
 * a faithful replica of the uploaded reference design (screenshots +
 * screen recording, 2026-12-28):
 *
 *   (list)  Worked 34s · 2 tool calls · 2 thoughts · Thought for 30s   ⌄
 *   ┌
 *   │ (sparkle) Thinking process · No context. Ask what kin…         ›
 *   │ (blue doc) Read file projects                                  45ms ›
 *   │ (blue doc) Read file README.md                                  22ms ›
 *   │ (maroon pen) Created file server.js                             37ms ›
 *   │ (green term) Ran bash chmod +x server.js                   exit 0 4.2s ›
 *   │ (question card) ⊙ What kind of server…  ✓ Static file server
 *   └
 *
 * Design tokens from the reference:
 *   · ONE collapsed summary row per activity section — list glyph, stats
 *     separated by middots, a chevron that rotates 90° when expanded.
 *   · EXPANDED: a thin vertical connector line down the left edge linking
 *     every step row (icon · label · monospace argument · right-aligned
 *     duration · chevron).
 *   · Per-tool icon chips: blue document (read), maroon pencil (created/
 *     edited file), green terminal (bash/python), magnifier (search),
 *     globe (web), puzzle (skill); thinking rows use the gray sparkle.
 *   · Bash rows carry an exit pill — `exit 0` light green with dark green
 *     text, non-zero exits amber.
 *   · ask_user renders as the question card: gray question, blue
 *     checkmark + the selected answer in bold.
 *   · Every row expands (chevron rotates) to the detail: thinking rows
 *     reveal the full thought; tool rows reveal arguments + result.
 *
 * Live semantics: while the turn streams the section is open and the rows
 * tick live (running tools pulse, thinking streams); when the turn settles
 * it auto-collapses to the summary row — the user's manual toggle is always
 * honored against those transitions.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
/** Icon component shape (the Tabler shim exports the same props API). */
type IconComponent = React.ComponentType<{ className?: string }>;

import type { ChatMessage, ToolCall } from "@/types";
import { cn } from "@/lib/utils";
import {
  Check,
  ChevronRight,
  FileText,
  Globe,
  HelpCircle,
  List,
  MessageSquare,
  Pencil,
  Puzzle,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import { toolDisplayName } from "@/lib/tool-display-names";
import { formatWorkDuration, type FlowItem } from "./activity-bar";

// ---------------------------------------------------------------------------
// Row specs — label + monospace argument + icon per tool family
// ---------------------------------------------------------------------------

interface RowSpec {
  label: string;
  mono: string | null;
  icon: IconComponent;
  /** The icon's stroke color (e.g. text-blue-600). */
  iconClass: string;
  /** The icon chip's tinted background (e.g. bg-blue-500/15). */
  chipClass: string;
}

/** The first meaningful argument for the row's monospace chip. */
function primaryArg(name: string, args: Record<string, unknown>): string | null {
  const pick = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = args?.[k];
      if (typeof v === "string" && v.trim()) return v;
    }
    return null;
  };
  switch (name) {
    case "read_file":
    case "list_folder":
    case "analyze_workspace":
      return pick("path", "file_path", "target", "folder", "dir");
    case "write_file":
    case "edit_file":
    case "delete_file":
      return pick("path", "file_path", "target");
    case "run_terminal":
    case "bash":
      return pick("command", "cmd", "script");
    case "run_python":
      return pick("code", "script");
    case "search":
      return pick("query", "q");
    case "web_fetch":
    case "web_search":
      return pick("url", "query");
    default:
      return pick(
        "path",
        "command",
        "query",
        "url",
        "name",
        "pattern",
        "file_path",
        "code",
        "skill",
        "repo",
      );
  }
}

function rowSpecFor(tc: ToolCall): RowSpec {
  const n = tc.name ?? "";
  const arg = primaryArg(n, tc.args ?? {});
  const firstLine = (s: string) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > 80 ? `${t.slice(0, 80)}…` : t;
  };
  switch (n) {
    case "read_file":
    case "list_folder":
      return {
        label: "Read file",
        mono: arg ? firstLine(arg) : null,
        icon: FileText,
        iconClass: "text-blue-600 dark:text-blue-400",
        chipClass: "bg-blue-500/15",
      };
    case "write_file":
      return {
        label: "Created file",
        mono: arg ? firstLine(arg) : null,
        icon: Pencil,
        iconClass: "text-rose-700 dark:text-rose-400",
        chipClass: "bg-rose-500/15",
      };
    case "edit_file":
      return {
        label: "Edited file",
        mono: arg ? firstLine(arg) : null,
        icon: Pencil,
        iconClass: "text-rose-700 dark:text-rose-400",
        chipClass: "bg-rose-500/15",
      };
    case "delete_file":
      return {
        label: "Deleted file",
        mono: arg ? firstLine(arg) : null,
        icon: Pencil,
        iconClass: "text-rose-700 dark:text-rose-400",
        chipClass: "bg-rose-500/15",
      };
    case "run_terminal":
    case "bash":
      return {
        label: "Ran bash",
        mono: arg ? firstLine(arg) : null,
        icon: Terminal,
        iconClass: "text-emerald-700 dark:text-emerald-400",
        chipClass: "bg-emerald-500/15",
      };
    case "run_python":
      return {
        label: "Ran python",
        mono: arg ? firstLine(arg) : null,
        icon: Terminal,
        iconClass: "text-emerald-700 dark:text-emerald-400",
        chipClass: "bg-emerald-500/15",
      };
    case "search":
    case "web_search":
      return {
        label: "Searched",
        mono: arg ? firstLine(arg) : null,
        icon: Search,
        iconClass: "text-sky-600 dark:text-sky-400",
        chipClass: "bg-sky-500/15",
      };
    case "web_fetch":
      return {
        label: "Fetched",
        mono: arg ? firstLine(arg) : null,
        icon: Globe,
        iconClass: "text-indigo-600 dark:text-indigo-400",
        chipClass: "bg-indigo-500/15",
      };
    default:
      if (n.startsWith("skill") || n.includes("skill")) {
        return {
          label: "Ran skill",
          mono: arg ? firstLine(arg) : null,
          icon: Puzzle,
          iconClass: "text-violet-600 dark:text-violet-400",
        chipClass: "bg-violet-500/15",
        };
      }
      return {
        label: toolDisplayName(n),
        mono: arg ? firstLine(arg) : null,
        icon: Terminal,
        iconClass: "text-foreground/70",
        chipClass: "bg-foreground/5",
      };
  }
}

/** Compact duration for row chips: 45ms · 1.2s · 12s (reference style). */
function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return formatWorkDuration(ms);
}

/** Exit code for terminal-ish tools ({ok, exit_code, …} result envelope). */
function exitCodeFor(tc: ToolCall): number | null {
  const r = tc.result as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== "object") return null;
  const v = r.exit_code ?? r.exitCode ?? r.code;
  return typeof v === "number" ? v : null;
}

/** Normalize a stamp (seconds or epoch-ms) to epoch-ms. */
function normMs(t: number | undefined): number | undefined {
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e11 ? Math.round(t * 1000) : Math.round(t);
}

// ---------------------------------------------------------------------------
// ask_user — the question card
// ---------------------------------------------------------------------------

interface AskQuestion {
  question: string;
  answer: string | null;
}

function askQuestionsFor(tc: ToolCall): AskQuestion[] {
  const args = tc.args ?? {};
  const raw = (args.questions ?? args.question ?? args.choices) as unknown;
  let questions: string[] = [];
  if (Array.isArray(raw)) {
    questions = raw
      .map((q) =>
        typeof q === "string"
          ? q
          : typeof (q as { question?: unknown })?.question === "string"
            ? ((q as { question: string }).question as string)
            : null,
      )
      .filter((q): q is string => Boolean(q));
  } else if (typeof raw === "string") {
    questions = [raw];
  }
  if (questions.length === 0) return [];
  // The chosen answers — tolerate every historical shape.
  const r = tc.result as Record<string, unknown> | null | undefined;
  let answers: string[] = [];
  const ansRaw = r?.answers ?? r?.answer ?? r?.selected ?? r?.selection;
  if (Array.isArray(ansRaw)) {
    answers = ansRaw.map((a) => (typeof a === "string" ? a : JSON.stringify(a)));
  } else if (typeof ansRaw === "string") {
    answers = [ansRaw];
  } else if (typeof r?.output === "string") {
    answers = [r.output];
  }
  return questions.map((q, i) => ({ question: q, answer: answers[i] ?? null }));
}

function QuestionCard({ questions }: { questions: AskQuestion[] }) {
  return (
    <div className="mt-2 space-y-2 rounded-lg border border-foreground/10 bg-foreground/[0.03] p-3">
      {questions.map((q, i) => (
        <div key={i} className={i > 0 ? "border-t border-foreground/10 pt-2" : undefined}>
          <div className="flex items-start gap-2">
            <HelpCircle className="text-foreground/40 mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden />
            <span className="text-foreground/60 text-[13px] leading-snug">{q.question}</span>
          </div>
          {q.answer ? (
            <div className="mt-1 flex items-start gap-2 pl-[22px]">
              <Check className="text-blue-600 dark:text-blue-400 mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden />
              <span className="text-foreground text-[13px] leading-snug font-semibold">{q.answer}</span>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The timeline
// ---------------------------------------------------------------------------

export interface AgentActivityTimelineProps {
  message: ChatMessage;
  /** The section's process items (thinking + tool + narration), in order. */
  items: readonly FlowItem[];
  /** True while the whole assistant turn is still streaming. */
  turnLive: boolean;
  /** Stable key (message-scoped). */
  runKey: string;
}

export const AgentActivityTimeline = React.memo(function AgentActivityTimeline({
  message,
  items,
  turnLive,
  runKey,
}: AgentActivityTimelineProps) {
  // LIVE-OPEN / SETTLE-COLLAPSE (the reference streams its activity live):
  // the section renders open while the turn is live and auto-collapses to
  // the summary row when it settles — unless the user toggled it manually.
  const [open, setOpen] = useState(turnLive);
  const manualRef = useRef(false);
  useEffect(() => {
    if (!turnLive && !manualRef.current) setOpen(false);
  }, [turnLive]);

  // One expanded detail row at a time (the reference's single expansion).
  const [expandedRow, setExpandedRow] = useState<string | null>(null);

  const { calls, thoughts, workedMs, thoughtMs } = useMemo(() => {
    const seen = new Set<string>();
    const calls: ToolCall[] = [];
    let first: number | undefined;
    let last: number | undefined;
    let thoughtMs = 0;
    const see = (t: number | undefined, isStart: boolean) => {
      const v = normMs(t);
      if (v === undefined) return;
      if (isStart && (first === undefined || v < first)) first = v;
      if (!isStart && (last === undefined || v > last)) last = v;
    };
    let thoughts = 0;
    for (const it of items) {
      if (it.kind === "thinking") {
        thoughts++;
        const s = normMs(it.startedAt);
        const e = normMs(it.endedAt);
        if (s !== undefined && e !== undefined && e > s) thoughtMs += e - s;
        see(it.startedAt, true);
        see(it.endedAt, false);
      } else if (it.kind === "tool") {
        const tc = it.toolCall;
        if (!tc || !tc.name || tc.name.startsWith("pending-")) continue;
        if (tc.id && seen.has(tc.id)) continue;
        if (tc.id) seen.add(tc.id);
        calls.push(tc);
        see(tc.startedAt, true);
        see(tc.endedAt ?? (tc.status === "running" ? Date.now() : undefined), false);
      }
    }
    const span = first !== undefined && last !== undefined && last > first ? last - first : null;
    return { calls, thoughts, workedMs: span, thoughtMs: thoughts > 0 ? thoughtMs : null };
  }, [items]);

  if (items.length === 0) return null;

  const gen = message.generation;
  const summaryMs = gen?.durationMs ?? workedMs ?? undefined;
  const stats: string[] = [];
  if (turnLive) stats.push("Working");
  else if (summaryMs !== undefined) stats.push(`Worked ${formatWorkDuration(summaryMs)}`);
  stats.push(`${calls.length} tool call${calls.length === 1 ? "" : "s"}`);
  stats.push(`${thoughts} thought${thoughts === 1 ? "" : "s"}`);
  if (thoughtMs !== null && !turnLive) stats.push(`Thought for ${formatWorkDuration(thoughtMs)}`);

  return (
    <section aria-label="Agent activity" className="w-full">
      {/* The collapsed summary row — the ONE line a settled turn shows. */}
      <button
        type="button"
        onClick={() => {
          manualRef.current = true;
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="group flex w-full cursor-pointer items-center gap-2.5 py-1.5 text-left"
      >
        <List className="text-foreground/55 group-hover:text-foreground/80 h-[18px] w-[18px] flex-none transition-colors" aria-hidden />
        <span
          className={cn(
            "text-foreground/85 truncate text-[14px] font-medium",
            turnLive && "animate-pulse",
          )}
        >
          {stats.join(" · ")}
        </span>
        <ChevronRight
          className="text-foreground/45 group-hover:text-foreground/70 ml-auto h-4 w-4 flex-none transition-transform"
          style={{ transform: open ? "rotate(90deg)" : undefined }}
          aria-hidden
        />
      </button>

      {/* The expanded trace — connector line + step rows. */}
      {open ? (
        <div className="relative mt-1 ml-[8px] pl-[22px]">
          {/* the vertical connector under the list icon (reference rail) */}
          <span
            className="bg-foreground/15 absolute top-1 bottom-2 left-0 w-px"
            aria-hidden
          />
          <div className="space-y-[3px]">
            {items.map((it) => {
              if (it.kind === "text") {
                // Narration inside the trace — a quiet spoken line.
                return (
                  <div key={it.partId} className="relative flex items-center gap-2.5 py-[5px]">
                    <MessageSquare
                      className="text-foreground/40 absolute -left-[22px] bg-background h-[17px] w-[17px] flex-none"
                      aria-hidden
                    />
                    <span className="text-foreground/60 line-clamp-1 text-[13px] italic">
                      {it.text}
                    </span>
                  </div>
                );
              }
              if (it.kind === "thinking") {
                const expanded = expandedRow === it.partId;
                const preview = (it.text ?? "").replace(/\s+/g, " ").trim();
                return (
                  <div key={it.partId}>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setExpandedRow(expanded ? null : it.partId)}
                      className="group relative flex w-full cursor-pointer items-center gap-2.5 py-[5px] text-left"
                    >
                      <Sparkles
                        className={cn(
                          "bg-background text-foreground/45 absolute -left-[22px] h-[17px] w-[17px] flex-none",
                          it.open && "animate-pulse",
                        )}
                        aria-hidden
                      />
                      <span className="text-foreground/75 truncate text-[13px]">
                        {it.open ? "Thinking" : "Thinking process"}
                        {preview ? ` · ${preview.slice(0, 60)}${preview.length > 60 ? "…" : ""}` : ""}
                      </span>
                      <ChevronRight
                        className="text-foreground/40 ml-auto h-3.5 w-3.5 flex-none transition-transform"
                        style={{ transform: expanded ? "rotate(90deg)" : undefined }}
                        aria-hidden
                      />
                    </button>
                    {expanded ? (
                      <div className="text-foreground/70 bg-foreground/[0.03] mt-1 mb-1.5 rounded-lg border border-foreground/10 p-3 text-[13px] leading-relaxed whitespace-pre-wrap">
                        {it.text}
                      </div>
                    ) : null}
                  </div>
                );
              }
              // Tool row (or the ask_user question card).
              const tc = it.toolCall;
              if (!tc) return null;
              if (tc.name === "ask_user") {
                const questions = askQuestionsFor(tc);
                if (questions.length > 0) {
                  return (
                    <div key={it.partId} className="relative py-[5px]">
                      <HelpCircle
                        className="text-foreground/45 bg-background absolute -left-[22px] h-[17px] w-[17px] flex-none"
                        aria-hidden
                      />
                      <QuestionCard questions={questions} />
                    </div>
                  );
                }
              }
              return (
                <ToolRow
                  key={it.partId}
                  tc={tc}
                  expanded={expandedRow === it.partId}
                  onToggle={() =>
                    setExpandedRow(expandedRow === it.partId ? null : it.partId)
                  }
                />
              );
            })}
          </div>
        </div>
      ) : null}
      <span className="sr-only">{runKey}</span>
    </section>
  );
});

// ---------------------------------------------------------------------------
// Tool row — icon · label · monospace argument · exit pill · duration · ⌄
// ---------------------------------------------------------------------------

function ToolRow({
  tc,
  expanded,
  onToggle,
}: {
  tc: ToolCall;
  expanded: boolean;
  onToggle: () => void;
}) {
  const spec = rowSpecFor(tc);
  const running = tc.status === "running" || tc.status === "pending";
  const start = normMs(tc.startedAt);
  const end = normMs(tc.endedAt);
  const durationMs =
    end !== undefined && start !== undefined && end > start
      ? end - start
      : running && start !== undefined
        ? Math.max(0, Date.now() - start)
        : null;
  const exit = exitCodeFor(tc);
  const failed = tc.status === "error" || tc.status === "timed_out";

  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="group relative flex w-full cursor-pointer items-center gap-2.5 py-[5px] text-left"
      >
        <span
          className={cn(
            "bg-background absolute -left-[22px] flex h-[22px] w-[22px] flex-none items-center justify-center",
            running && "animate-pulse",
          )}
          aria-hidden
        >
          <span
            className={cn(
              "flex h-[19px] w-[19px] items-center justify-center rounded-[5px]",
              spec.chipClass,
            )}
          >
            <spec.icon className={cn("h-[13px] w-[13px]", spec.iconClass)} />
          </span>
        </span>
        <span className="text-foreground/85 flex-none text-[13px] font-medium">{spec.label}</span>
        {spec.mono ? (
          <code className="text-foreground/60 bg-foreground/[0.06] rounded px-1.5 py-px font-mono text-[12px]">
            <span className="block max-w-[280px] truncate sm:max-w-[420px]">{spec.mono}</span>
          </code>
        ) : null}
        {exit !== null && !running ? (
          <span
            className={cn(
              "rounded-full px-1.5 py-px text-[11px] font-medium",
              exit === 0
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
            )}
          >
            exit {exit}
          </span>
        ) : null}
        {failed ? (
          <span className="rounded-full bg-rose-500/15 px-1.5 py-px text-[11px] font-medium text-rose-600 dark:text-rose-400">
            failed
          </span>
        ) : null}
        {durationMs !== null ? (
          <span className="text-foreground/45 ml-auto flex-none font-mono text-[11px]">
            {formatMs(durationMs)}
          </span>
        ) : null}
        <ChevronRight
          className="text-foreground/40 h-3.5 w-3.5 flex-none transition-transform"
          style={{
            transform: expanded ? "rotate(90deg)" : undefined,
            marginLeft: durationMs === null ? "auto" : undefined,
          }}
          aria-hidden
        />
      </button>
      {expanded ? (
        <div className="bg-foreground/[0.03] mt-1 mb-1.5 overflow-hidden rounded-lg border border-foreground/10">
          <div className="border-foreground/10 border-b px-3 py-2">
            <div className="text-foreground/45 mb-1 text-[10px] font-semibold tracking-wide uppercase">
              Arguments
            </div>
            <pre className="text-foreground/75 max-h-32 overflow-auto p-1 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words">
              {JSON.stringify(tc.args ?? {}, null, 2)}
            </pre>
          </div>
          <div className="px-3 py-2">
            <div className="text-foreground/45 mb-1 text-[10px] font-semibold tracking-wide uppercase">
              Result
            </div>
            <pre className="text-foreground/75 max-h-40 overflow-auto p-1 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words">
              {typeof tc.result === "string"
                ? tc.result
                : JSON.stringify(tc.result ?? { status: tc.status }, null, 2)}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}
