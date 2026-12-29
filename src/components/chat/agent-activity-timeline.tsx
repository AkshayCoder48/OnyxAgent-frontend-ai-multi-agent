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
 * TIMELINE ALIGNMENT FIX (PRD "Activity Tool UI — Timeline Alignment &
 * SVG Rendering Fix", 2026-12-28): the rail used to sit at the LEFT EDGE
 * of the icon boxes (absolute -left-[22px] chips + a rail pinned to the
 * container's left-0), so it never passed through the icon centres, and
 * every icon carried a tinted chip background that read as a dark square
 * behind the artwork. The layout now uses ONE dedicated timeline column:
 *
 *   · every row is `flex items-stretch` — a fixed 20px rail column plus
 *     the content column, so the icon X never moves when text wraps;
 *   · the rail column centres its children (flex-col items-center), so
 *     every icon's exact horizontal centre IS the rail axis;
 *   · the rail is built from per-row connector segments (fixed 5px stub
 *     above the icon + a flex-1 segment below that stretches with the
 *     row) — continuous through the whole list, no absolute positioning,
 *     no gaps, no drift when drawers open or descriptions wrap;
 *   · icon containers are fully TRANSPARENT (no chip background, no
 *     border, no shadow) — the SVG artwork renders naked, the way the
 *     reference icons do;
 *   · the last row's lower connector is omitted so the rail ends at the
 *     final icon, matching the header stub at the first.
 *
 * WORKED GROUPING (PRD "Correct Worked Grouping…", 2026-12-28 §2): ONE
 * timeline renders ONE individual Worked component — a maximal run of
 * consecutive thinking/tool events. Normal assistant text NEVER renders
 * inside this trace: the message-level flow (./activity-tool-flow) splits
 * the chronological events on the shared event-processing layer
 * (./worked-sections) and renders each worked segment as its OWN timeline
 * with the normal assistant messages between them as ordinary bubbles.
 * The summary row carries NO live "Working" stat — the working state is
 * narrated by the orb status line (never a duplicate textual activity
 * entry), and a live section shows its real counts with the pulse while
 * its running rows show the "…" placeholder.
 */

import React, { useMemo, useState } from "react";
/** Icon component shape (the Tabler shim exports the same props API). */
type IconComponent = React.ComponentType<{ className?: string }>;

import type { ChatMessage, ToolCall } from "@/types";
import { cn } from "@/lib/utils";
import { IconCell } from "./icon-cell";
import {
  Check,
  ChevronRight,
  FileText,
  Globe,
  HelpCircle,
  Layers,
  List,
  Pencil,
  Puzzle,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import { toolDisplayName } from "@/lib/tool-display-names";
import { formatWorkDuration, type FlowItem } from "./activity-bar";
// AUTOMATIC CONTEXT COMPACTION (PRD 128K §4): the dedicated timeline card.
import { CompactionCard } from "./compaction-card";

// ---------------------------------------------------------------------------
// Row specs — label + monospace argument + icon per tool family
// ---------------------------------------------------------------------------

interface RowSpec {
  label: string;
  mono: string | null;
  icon: IconComponent;
  /** The icon's stroke color (e.g. text-blue-600). */
  iconClass: string;
  /** The IconCell optical-correction key (the Tabler icon's shim name —
   *  see INK_OPTICAL in ./icon-cell). */
  tablerName: string;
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
        tablerName: "file-text",
        iconClass: "text-blue-600 dark:text-blue-400",
      };
    case "write_file":
      return {
        label: "Created file",
        mono: arg ? firstLine(arg) : null,
        icon: Pencil,
        tablerName: "pencil",
        iconClass: "text-rose-700 dark:text-rose-400",
      };
    case "edit_file":
      return {
        label: "Edited file",
        mono: arg ? firstLine(arg) : null,
        icon: Pencil,
        tablerName: "pencil",
        iconClass: "text-rose-700 dark:text-rose-400",
      };
    case "delete_file":
      return {
        label: "Deleted file",
        mono: arg ? firstLine(arg) : null,
        icon: Pencil,
        tablerName: "pencil",
        iconClass: "text-rose-700 dark:text-rose-400",
      };
    case "run_terminal":
    case "bash":
      return {
        label: "Ran bash",
        mono: arg ? firstLine(arg) : null,
        icon: Terminal,
        tablerName: "terminal",
        iconClass: "text-emerald-700 dark:text-emerald-400",
      };
    case "run_python":
      return {
        label: "Ran python",
        mono: arg ? firstLine(arg) : null,
        icon: Terminal,
        tablerName: "terminal",
        iconClass: "text-emerald-700 dark:text-emerald-400",
      };
    case "search":
    case "web_search":
      return {
        label: "Searched",
        mono: arg ? firstLine(arg) : null,
        icon: Search,
        tablerName: "search",
        iconClass: "text-sky-600 dark:text-sky-400",
      };
    case "web_fetch":
      return {
        label: "Fetched",
        mono: arg ? firstLine(arg) : null,
        icon: Globe,
        tablerName: "globe",
        iconClass: "text-indigo-600 dark:text-indigo-400",
      };
    default:
      if (n.startsWith("skill") || n.includes("skill")) {
        return {
          label: "Ran skill",
          mono: arg ? firstLine(arg) : null,
          icon: Puzzle,
        tablerName: "puzzle",
          iconClass: "text-violet-600 dark:text-violet-400",
        };
      }
      return {
        label: toolDisplayName(n),
        mono: arg ? firstLine(arg) : null,
        icon: Terminal,
        tablerName: "terminal",
        iconClass: "text-foreground/70",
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
            <IconCell name="tabler-help-circle" vb={24} cell={14} size={14} className="mt-[3px]">
              <HelpCircle className="text-foreground/40 h-3.5 w-3.5" />
            </IconCell>
            <span className="text-foreground/60 text-[13px] leading-snug">{q.question}</span>
          </div>
          {q.answer ? (
            <div className="mt-1 flex items-start gap-2 pl-[22px]">
              <IconCell name="tabler-check" vb={24} cell={14} size={14} className="mt-[3px]">
                <Check className="text-blue-600 dark:text-blue-400 h-3.5 w-3.5" />
              </IconCell>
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
  /** The section's process items (thinking + tool events), in order.
   *  Normal assistant text NEVER enters this trace — the message-level
   *  flow renders it as an ordinary bubble (PRD §2.2/§2.3). */
  items: readonly FlowItem[];
  /** True while this section is the turn's live tail (its own steps are
   *  running) — the section renders open with the liveness pulse. */
  turnLive: boolean;
  /** Stable key (message-scoped). */
  runKey: string;
  /** Duration fallback for the "Worked Xs" summary:
   *    · `undefined` (default) — the message-level generation duration,
   *      then the section's own span (single-section messages, the
   *      legacy path and old callers);
   *    · `null` — ONLY the section's own real span; a missing span shows
   *      counts alone (multi-section messages must never stamp one
   *      section with the whole turn's duration);
   *    · a number — that explicit fallback, then the section's own span.
   *  Live sections never show a fabricated duration either way. */
  fallbackDurationMs?: number | null;
}

/**
 * The dedicated timeline column — ONE fixed 20px rail axis shared by every
 * row. The column centres its children, so the ICON CELL's exact
 * horizontal centre IS the rail's X coordinate (the alignment fix): the
 * connector stub above + the stretching connector below run dead-centre
 * through every icon, and the icon never moves when descriptions wrap (the
 * content column grows independently). The icon itself rides the SHARED
 * IconCell (20×20 cell, 17px glyph, optically centred artwork — see
 * ./icon-cell) — the same system the Modern tool UI uses, so BOTH tool
 * UIs follow ONE alignment rule for every activity type.
 */
function RailCell({
  last,
  children,
}: {
  /** True on the list's final row — omits the lower connector so the
   *  rail ends at the last icon instead of overshooting below it. */
  last?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="mr-2.5 flex w-5 shrink-0 flex-col items-center" aria-hidden>
      {/* Connector coming from the row above (or the header stub) — 1.25px,
          the SAME rail width the Modern tool UI uses (SVG alignment PRD:
          identical alignment rules across both tool UIs). */}
      <div className="w-[1.25px] h-[5px] shrink-0 bg-foreground/15" />
      {/* The icon — the SHARED 20×20 IconCell centred in the fixed
          column; no chip, no background, no border, no shadow: the naked
          artwork, optically centred on the rail axis. The cell is passed
          in BY THE ROW (each row knows its icon + optical key). */}
      {children}
      {/* Connector continuing down to the next row — flex-1 stretches
          with the row (open detail drawers included) so the rail never
          breaks. Omitted on the last row. */}
      {!last && <div className="w-[1.25px] min-h-[5px] flex-1 bg-foreground/15" />}
    </div>
  );
}

export const AgentActivityTimeline = React.memo(function AgentActivityTimeline({
  message,
  items,
  turnLive,
  runKey,
  fallbackDurationMs,
}: AgentActivityTimelineProps) {
  // LIVE-OPEN / SETTLE-COLLAPSE (the reference streams its activity live),
  // DERIVED (no effect): null = follow the turn state (open while live,
  // collapsed when settled); the user's manual toggle always wins and
  // survives the live/settle transitions.
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? turnLive;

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
        // A running tool has no end stamp yet — the live turn renders
        // "Working …" and the settled span only counts real stamps.
        see(tc.endedAt, false);
      } else if (it.kind === "compaction") {
        // AUTOMATIC CONTEXT COMPACTION (PRD 128K §4): the cycle's stamps
        // join the run window; the card renders as its own rail row.
        see(it.roundStartedAt, true);
        see(it.compaction?.resumedAt, false);
      }
    }
    const span = first !== undefined && last !== undefined && last > first ? last - first : null;
    return { calls, thoughts, workedMs: span, thoughtMs: thoughts > 0 ? thoughtMs : null };
  }, [items]);

  if (items.length === 0) return null;

  const gen = message.generation;
  // The "Worked Xs" duration — REAL stamps only. A live section shows no
  // duration at all (no fabricated time); a multi-section message stamps
  // each section with its OWN span, never the whole turn's.
  const summaryMs = turnLive
    ? undefined
    : (fallbackDurationMs === null
        ? undefined
        : (fallbackDurationMs ?? gen?.durationMs)) ?? workedMs ?? undefined;
  const stats: string[] = [];
  // NO live "Working" stat (PRD §2.1): the working state is narrated by
  // the orb status line; this trace's pulse + running "…" rows carry the
  // liveness, and the working state never adds a textual activity entry.
  if (!turnLive && summaryMs !== undefined) stats.push(`Worked ${formatWorkDuration(summaryMs)}`);
  stats.push(`${calls.length} tool call${calls.length === 1 ? "" : "s"}`);
  stats.push(`${thoughts} thought${thoughts === 1 ? "" : "s"}`);
  if (thoughtMs !== null && !turnLive) stats.push(`Thought for ${formatWorkDuration(thoughtMs)}`);

  const lastIndex = items.length - 1;

  return (
    <section aria-label="Agent activity" className="w-full">
      {/* The collapsed summary row — the ONE line a settled turn shows.
          Its icon lives in the SAME 20px timeline column as the trace
          rows below; the stub under it starts the rail. */}
      <button
        type="button"
        onClick={() => {
          setManualOpen(!open);
        }}
        aria-expanded={open}
        className="group flex w-full cursor-pointer items-stretch text-left"
      >
        <div className="mr-2.5 flex w-5 shrink-0 flex-col items-center" aria-hidden>
          <div className="text-foreground/55 group-hover:text-foreground/80 flex h-[26px] items-center justify-center transition-colors">
            {/* 17px glyph — the SAME artwork size as every other Activity
                row icon AND the Modern tool UI — inside the shared 20×20
                IconCell (optically centred artwork). */}
            <IconCell name="tabler-list" vb={24}>
              <List className="h-[17px] w-[17px]" />
            </IconCell>
          </div>
          {open && items.length > 0 && (
            <div className="h-[5px] w-[1.25px] bg-foreground/15" />
          )}
        </div>
        <div className="flex h-[26px] min-w-0 flex-1 items-center justify-between gap-2">
          <span
            className={cn(
              "text-foreground/85 truncate text-[14px] font-medium",
              turnLive && "animate-pulse",
            )}
          >
            {stats.join(" · ")}
          </span>
          <ChevronRight
            className="text-foreground/45 group-hover:text-foreground/70 h-4 w-4 flex-none transition-transform"
            style={{ transform: open ? "rotate(90deg)" : undefined }}
            aria-hidden
          />
        </div>
      </button>

      {/* The expanded trace — every row shares the ONE timeline column
          (no per-row absolute positioning, no container-level rail). */}
      {open ? (
        <div className="flex flex-col">
          {items.map((it, index) => {
            const isLast = index === lastIndex;
            // Normal assistant text NEVER renders inside the trace
            // (PRD §2.2/§2.3): the message-level flow renders it as an
            // ordinary bubble at its own chronological position — a text
            // item that slips through is skipped, never absorbed as a
            // pseudo activity row.
            if (it.kind === "text") return null;
            if (it.kind === "thinking") {
              const expanded = expandedRow === it.partId;
              const preview = (it.text ?? "").replace(/\s+/g, " ").trim();
              return (
                <div key={it.partId} className="flex items-stretch">
                  <RailCell last={isLast}>
                    <IconCell
                      className={cn(it.open && "animate-pulse")}
                      name="tabler-sparkles"
                      vb={24}
                    >
                      <Sparkles className="text-foreground/45 h-[17px] w-[17px]" />
                    </IconCell>
                  </RailCell>
                  {/* pt-[3px] aligns the text line's centre with the icon
                      cell's centre: the rail column above the cell is the
                      5px stub, the cell is 20px → the icon centre sits
                      15px from the row's top; the row button is 24px
                      tall, so pt-[3px] puts its text centre at
                      3+12 = 15px — exactly the icon's centre. */}
                  <div className="min-w-0 flex-1 pt-[3px] pb-[3px]">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setExpandedRow(expanded ? null : it.partId)}
                      className="group flex h-[24px] w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-foreground/[0.04]"
                    >
                      <span className="text-foreground/75 truncate text-[13.5px]">
                        {it.open ? "Thinking" : "Thinking process"}
                        {preview ? ` · ${preview.slice(0, 60)}${preview.length > 60 ? "…" : ""}` : ""}
                      </span>
                      <ChevronRight
                        className="text-foreground/40 h-3.5 w-3.5 flex-none transition-transform"
                        style={{ transform: expanded ? "rotate(90deg)" : undefined }}
                        aria-hidden
                      />
                    </button>
                    {expanded ? (
                      <div className="mb-2 mt-1 rounded-lg border border-foreground/10 bg-foreground/[0.03] p-3 text-[13px] leading-relaxed whitespace-pre-wrap text-foreground/70">
                        {it.text}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            }
            // AUTOMATIC CONTEXT COMPACTION (PRD 128K §4) — the dedicated
            // activity card at its chronological rail position (live state
            // while the selected model summarizes, before/after token
            // counts + "Agent resumed" when done).
            if (it.kind === "compaction") {
              return (
                <div key={it.partId} className="flex items-stretch">
                  <RailCell last={isLast}>
                    <IconCell
                      className={cn(it.compaction.status === "running" && "animate-pulse")}
                      name="tabler-stack-2"
                      vb={24}
                    >
                      <Layers className="text-foreground/45 h-[17px] w-[17px]" />
                    </IconCell>
                  </RailCell>
                  <div className="min-w-0 flex-1 pt-[3px] pb-[3px]">
                    <CompactionCard data={it.compaction} />
                  </div>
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
                  <div key={it.partId} className="flex items-stretch">
                    <RailCell last={isLast}>
                      <IconCell name="tabler-help-circle" vb={24}>
                        <HelpCircle className="h-[17px] w-[17px]" />
                      </IconCell>
                    </RailCell>
                    <div className="min-w-0 flex-1 py-[3px]">
                      <QuestionCard questions={questions} />
                    </div>
                  </div>
                );
              }
            }
            return (
              <ToolRow
                key={it.partId}
                tc={tc}
                isLast={isLast}
                expanded={expandedRow === it.partId}
                onToggle={() =>
                  setExpandedRow(expandedRow === it.partId ? null : it.partId)
                }
              />
            );
          })}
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
  isLast,
  expanded,
  onToggle,
}: {
  tc: ToolCall;
  isLast: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const spec = rowSpecFor(tc);
  const running = tc.status === "running" || tc.status === "pending";
  const start = normMs(tc.startedAt);
  const end = normMs(tc.endedAt);
  // Only REAL stamps drive durations (no wall-clock sampling during
  // render): a running tool shows the reference's "…" placeholder.
  const durationMs =
    end !== undefined && start !== undefined && end > start ? end - start : null;
  const exit = exitCodeFor(tc);
  const failed = tc.status === "error" || tc.status === "timed_out";

  return (
    <div className="flex items-stretch">
      <RailCell last={isLast}>
        <IconCell
          className={cn(running && "animate-pulse")}
          name={`tabler-${spec.tablerName}`}
          vb={24}
        >
          <spec.icon className={cn("h-[17px] w-[17px]", spec.iconClass)} />
        </IconCell>
      </RailCell>
      {/* pt-[3px] aligns the text line's centre with the icon cell's
          centre (the same geometry as the thinking rows). */}
      <div className="min-w-0 flex-1 pt-[3px] pb-[3px]">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="group flex h-[24px] w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-foreground/[0.04]"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="text-foreground/85 flex-none text-[13.5px] font-medium">{spec.label}</span>
            {spec.mono ? (
              <code className="text-foreground/60 bg-foreground/[0.06] rounded px-1.5 py-px font-mono text-[12px]">
                <span className="block max-w-[280px] truncate sm:max-w-[420px]">{spec.mono}</span>
              </code>
            ) : null}
            {exit !== null && !running ? (
              <span
                className={cn(
                  "flex-none rounded-full px-1.5 py-px text-[11px] font-medium",
                  exit === 0
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                    : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
                )}
              >
                exit {exit}
              </span>
            ) : null}
            {failed ? (
              <span className="flex-none rounded-full bg-rose-500/15 px-1.5 py-px text-[11px] font-medium text-rose-600 dark:text-rose-400">
                failed
              </span>
            ) : null}
          </span>
          <span className="flex flex-none items-center">
            {durationMs !== null ? (
              <span className="text-foreground/45 mr-2 font-mono text-[11px] tabular-nums">
                {running ? "…" : formatMs(durationMs)}
              </span>
            ) : null}
            <ChevronRight
              className="text-foreground/40 h-3.5 w-3.5 flex-none transition-transform"
              style={{ transform: expanded ? "rotate(90deg)" : undefined }}
              aria-hidden
            />
          </span>
        </button>
        {expanded ? (
          <div className="mt-1 mb-2 overflow-hidden rounded-lg border border-foreground/10 bg-foreground/[0.03]">
            <div className="border-b border-foreground/10 px-3 py-2">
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
    </div>
  );
}
