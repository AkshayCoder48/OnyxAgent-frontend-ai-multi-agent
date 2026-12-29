"use client";

/**
 * AGENT ACTIVITY TRACE — the Modern tool UI's core component.
 *
 * This is the supplied implementation (ZIP archive 2026-12-28,
 * src/components/AgentActivityTrace.tsx), copied faithfully — the same
 * structure, spacing, typography, SVG iconography, grid-accordion
 * animation, copy behavior, shimmer and chevron mechanics. The only
 * adaptations are the integration ones the PRD allows:
 *
 *   · palette: the reference's hardcoded hexes became theme variables
 *     (light values are the EXACT reference colors; the app's default
 *     dark canvas re-inks the same roles — see globals.css);
 *   · statuses: the supplied pending/running/completed states extend
 *     with the real failed / cancelled / interrupted states (PRD §10),
 *     using the reference's own pill/dot treatments;
 *   · steps: fed from OnyxAgent's chronological message parts (SSE-fed,
 *     live) through ./trace-grouping — genuine events only, no fake
 *     progress.
 */

import React, { useState } from "react";
import type {
  TraceStep,
  TraceStepStatus,
  TraceToolKind,
} from "./trace-grouping";
import { formatTraceMs } from "./trace-grouping";
import {
  ChevronIcon,
  SummaryCheckListIcon,
  ThinkingSparkleIcon,
  ToolIcon,
} from "./trace-icons";
import { IconCell } from "../icon-cell";
import { cn } from "@/lib/utils";

interface AgentActivityTraceProps {
  workedSeconds: number;
  trailingSummaryText: string;
  steps: TraceStep[];
  defaultExpanded?: boolean;
  /** Controlled expansion override if provided */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Live execution state (real events only — see trace-grouping). */
  isRunning?: boolean;
  runningSeconds?: number;
}

/** The failed / cancelled / interrupted badge — the reference's emerald
 *  duration pill re-inked (same shape, same metrics). */
function StatusPill({ status }: { status: TraceStepStatus }) {
  if (status === "failed") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
        style={{
          background: "color-mix(in srgb, var(--trace-failed) 12%, transparent)",
          border: "1px solid color-mix(in srgb, var(--trace-failed) 30%, transparent)",
          color: "var(--trace-failed)",
        }}
      >
        <span
          className="h-1.5 w-1.5 rounded-full"
          style={{ background: "var(--trace-failed)" }}
        />
        failed
      </span>
    );
  }
  if (status === "cancelled" || status === "interrupted") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
        style={{
          background: "color-mix(in srgb, var(--trace-muted) 12%, transparent)",
          border: "1px solid color-mix(in srgb, var(--trace-muted) 30%, transparent)",
          color: "var(--trace-muted)",
        }}
      >
        <span
          className="h-1.5 w-1.5 rounded-full"
          style={{ background: "var(--trace-muted)" }}
        />
        {status}
      </span>
    );
  }
  return null;
}

export const AgentActivityTrace: React.FC<AgentActivityTraceProps> = ({
  workedSeconds,
  trailingSummaryText,
  steps,
  defaultExpanded = true,
  expanded: controlledExpanded,
  onExpandedChange,
  isRunning = false,
  runningSeconds,
}) => {
  const [internalExpanded, setInternalExpanded] = useState(defaultExpanded);
  const [openStepIds, setOpenStepIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const isExpanded =
    controlledExpanded !== undefined ? controlledExpanded : internalExpanded;

  const setExpanded = (next: boolean) => {
    if (controlledExpanded === undefined) {
      setInternalExpanded(next);
    }
    onExpandedChange?.(next);
  };

  const toggleStep = (id: string) => {
    setOpenStepIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleCopy = (id: string, text: string, e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((curr) => (curr === id ? null : curr));
    }, 1500);
  };

  const toolCount = steps.filter((s) => s.type === "tool").length;
  const thoughtCount = steps.filter((s) => s.type === "thought").length;

  const toolLabel = toolCount === 1 ? "1 tool call" : `${toolCount} tool calls`;
  const thoughtLabel = thoughtCount === 1 ? "1 thought" : `${thoughtCount} thoughts`;

  const displaySeconds =
    isRunning && runningSeconds !== undefined ? runningSeconds : workedSeconds;

  const activeStep = steps.find((s) => s.status === "running" || s.status === "pending");
  const summaryTail = activeStep
    ? activeStep.type === "thought"
      ? `${activeStep.label} · ${activeStep.preview}`
      : `${activeStep.actionLabel} ${activeStep.target}`
    : trailingSummaryText;

  return (
    <div className="w-full select-none">
      {/* Top Summary Header Row */}
      <button
        type="button"
        onClick={() => setExpanded(!isExpanded)}
        aria-expanded={isExpanded}
        className="group flex w-full items-stretch text-left rounded-md px-1 -mx-1 transition-colors hover:bg-[var(--trace-row-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 cursor-pointer"
      >
        {/* Left icon + bottom connector stub when expanded */}
        <div className="w-5 shrink-0 flex flex-col items-center mr-2.5">
          <div
            className="h-[26px] flex items-center justify-center transition-colors"
            style={{ color: "var(--trace-muted)" }}
          >
            {isRunning ? (
              /* The blue orb — the Working indicator for the WHOLE execution
                 (PRD §4): it only ever swaps out at a genuine terminal state.
                 ORB/OPTICAL ALIGNMENT (SVG alignment PRD): the orb artwork
                 renders in the SAME 17px glyph box as the settled checklist
                 icon (was 14px — the swap visibly shifted the icon column). */
              <span className="relative flex w-[17px] h-[17px] items-center justify-center">
                <span className="animate-ping absolute inline-flex h-[13px] w-[13px] rounded-full bg-blue-400/50 opacity-75" />
                <span className="relative inline-flex rounded-full h-[9px] w-[9px] bg-[#1653A3]" />
              </span>
            ) : (
              <IconCell name="summary-checklist">
                <SummaryCheckListIcon className="w-[17px] h-[17px]" />
              </IconCell>
            )}
          </div>
          {isExpanded && steps.length > 0 && (
            <div className="w-[1.25px] h-[5px] bg-[var(--trace-rail)] mt-[1px]" />
          )}
        </div>

        {/* Summary text */}
        <div className="flex flex-1 min-w-0 items-center justify-between h-[26px] gap-2">
          <span
            className={`truncate text-[14.5px] leading-[20px] font-normal tracking-[-0.005em] ${
              isRunning ? "text-shimmer font-medium" : ""
            }`}
            style={isRunning ? undefined : { color: "var(--trace-summary)" }}
          >
            {isRunning ? `Working ${displaySeconds}s` : `Worked ${displaySeconds}s`}
            {" · "}
            {toolLabel}
            {" · "}
            {thoughtLabel}
            {summaryTail ? ` · ${summaryTail}` : ""}
          </span>
          <span className="shrink-0 flex items-center justify-center transition-colors group-hover:text-[var(--trace-body)]" style={{ color: "var(--trace-muted)" }}>
            <ChevronIcon expanded={isExpanded} className="w-[14px] h-[14px]" />
          </span>
        </div>
      </button>

      {/* Collapsible Nested Timeline */}
      <div className="trace-accordion" data-open={isExpanded}>
        <div className="trace-accordion-inner">
          <div className="flex flex-col">
            {steps.map((step, index) => {
              const isLast = index === steps.length - 1;
              const isStepOpen = !!openStepIds[step.id];
              const isStepRunning = step.status === "running" || step.status === "pending";

              return (
                <div key={step.id} className="flex items-stretch px-1 -mx-1">
                  {/* Left Timeline Column — the fixed rail axis; the icon's
                      exact centre shares the rail's X coordinate. The 20×20
                      IconCell centres the ARTWORK (measured ink offsets) so
                      the visible glyph — not just its SVG box — sits on the
                      rail and on the row's text line. */}
                  <div className="w-5 shrink-0 flex flex-col items-center mr-2.5">
                    {/* Connector coming from row above */}
                    <div className="w-[1.25px] h-[5px] bg-[var(--trace-rail)] mb-[2px] shrink-0" />

                    {/* Step Icon — the shared cell (17px glyph, 20px box) */}
                    <IconCell
                      className={cn(isStepRunning && "animate-pulse")}
                      name={
                        step.type === "thought"
                          ? "thinking-sparkle"
                          : `tool-${step.toolKind as TraceToolKind}`
                      }
                    >
                      {step.type === "thought" ? (
                        <ThinkingSparkleIcon
                          className="w-[17px] h-[17px]"
                        />
                      ) : (
                        <ToolIcon
                          kind={step.toolKind as TraceToolKind}
                          className="w-[17px] h-[17px]"
                        />
                      )}
                    </IconCell>

                    {/* Connector continuing down to next row (or alongside open details) */}
                    {!isLast && (
                      <div className="w-[1.25px] flex-1 min-h-[5px] bg-[var(--trace-rail)] mt-[2px]" />
                    )}
                  </div>

                  {/* Step Content + Optional Nested Detail Card. The top
                      padding aligns the text line's centre with the icon
                      cell's centre: the rail column above the cell is
                      5px stub + 2px gap, the cell is 20px → the icon
                      centre sits 17px from the row's top; the row button
                      is 24px tall, so pt-[5px] puts its text centre at
                      5+12 = 17px — exactly the icon's centre. */}
                  <div className="flex-1 min-w-0 pt-[5px]">
                    <button
                      type="button"
                      onClick={() => toggleStep(step.id)}
                      aria-expanded={isStepOpen}
                      className="group/row flex w-full items-center justify-between h-[24px] gap-2 rounded-md px-1.5 -mx-1.5 text-left transition-colors hover:bg-[var(--trace-row-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 cursor-pointer"
                    >
                      {step.type === "thought" ? (
                        <span
                          className={`truncate min-w-0 flex-1 text-[14.5px] leading-[20px] tracking-[-0.005em] ${
                            isStepRunning
                              ? "text-shimmer"
                              : "group-hover/row:text-[var(--trace-summary)]"
                          }`}
                          style={
                            isStepRunning ? undefined : { color: "var(--trace-summary)" }
                          }
                        >
                          {step.label} · {step.preview}
                        </span>
                      ) : (
                        <span
                          className="truncate min-w-0 flex-1 text-[14.5px] leading-[20px] tracking-[-0.005em] group-hover/row:text-[var(--trace-summary)]"
                          style={{ color: "var(--trace-summary)" }}
                        >
                          <span>{step.actionLabel} </span>
                          <span
                            className="font-mono text-[13.5px] tracking-[-0.015em] group-hover/row:text-[var(--trace-body)]"
                            style={{ color: "var(--trace-body)" }}
                          >
                            {step.target}
                          </span>
                        </span>
                      )}

                      <span className="shrink-0 flex items-center">
                        {step.type === "tool" &&
                          (step.status === "failed" ||
                            step.status === "cancelled" ||
                            step.status === "interrupted") && (
                            <span className="mr-2">
                              <StatusPill status={step.status} />
                            </span>
                          )}
                        {step.type === "tool" && (
                          <span
                            className="text-[13px] leading-none tabular-nums mr-2"
                            style={{ color: "var(--trace-muted)" }}
                          >
                            {isStepRunning
                              ? "…"
                              : step.durationMs > 0
                                ? formatTraceMs(step.durationMs)
                                : "done"}
                          </span>
                        )}
                        <span className="flex items-center justify-center transition-colors group-hover/row:text-[var(--trace-body)]" style={{ color: "var(--trace-muted)" }}>
                          <ChevronIcon
                            expanded={isStepOpen}
                            className="w-[14px] h-[14px]"
                          />
                        </span>
                      </span>
                    </button>

                    {/* Expandable Detail Drawer for Thought or Tool Call */}
                    <div className="trace-accordion" data-open={isStepOpen}>
                      <div className="trace-accordion-inner">
                        <div
                          className="mt-1.5 mb-2.5 rounded-lg border px-3 py-2.5 text-[12.5px] shadow-[0_1px_2px_rgba(0,0,0,0.02)]"
                          style={{
                            background: "var(--trace-card)",
                            borderColor: "var(--trace-card-border)",
                            color: "var(--trace-body)",
                          }}
                        >
                          {step.type === "thought" ? (
                            <div className="space-y-2">
                              <div
                                className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider"
                                style={{ color: "var(--trace-label)" }}
                              >
                                <span>Reasoning Trace</span>
                                <button
                                  type="button"
                                  onClick={(e) => handleCopy(step.id, step.fullText, e)}
                                  className="normal-case tracking-normal transition-colors cursor-pointer hover:text-[var(--trace-summary)]"
                                  style={{ color: "var(--trace-muted)" }}
                                >
                                  {copiedId === step.id ? "Copied" : "Copy"}
                                </button>
                              </div>
                              <p
                                className="whitespace-pre-line leading-[1.55]"
                                style={{ color: "var(--trace-body)" }}
                              >
                                {step.fullText}
                              </p>
                            </div>
                          ) : (
                            <div className="space-y-2.5">
                              {/* Parameters */}
                              <div>
                                <div className="flex items-center justify-between mb-1">
                                  <span
                                    className="text-[11px] font-medium uppercase tracking-wider"
                                    style={{ color: "var(--trace-label)" }}
                                  >
                                    Parameters
                                  </span>
                                  <span
                                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                    style={{
                                      background: "var(--trace-emerald-bg)",
                                      border: "1px solid var(--trace-emerald-border)",
                                      color: "var(--trace-emerald-text)",
                                    }}
                                  >
                                    <span
                                      className="h-1.5 w-1.5 rounded-full"
                                      style={{ background: "var(--trace-emerald-dot)" }}
                                    />
                                    {step.durationMs > 0 ? formatTraceMs(step.durationMs) : "—"}
                                  </span>
                                </div>
                                <div
                                  className="rounded-md border px-2.5 py-1.5 font-mono text-[11.5px] leading-[1.5] overflow-x-auto"
                                  style={{
                                    background: "var(--trace-inner)",
                                    borderColor: "var(--trace-inner-border)",
                                    color: "var(--trace-body)",
                                  }}
                                >
                                  {Object.entries(step.inputSummary).map(([k, v]) => (
                                    <div key={k} className="flex gap-2">
                                      <span className="shrink-0" style={{ color: "var(--trace-label)" }}>
                                        {k}:
                                      </span>
                                      <span className="break-all" style={{ color: "var(--trace-mono-val)" }}>
                                        {typeof v === "string" ? v : JSON.stringify(v)}
                                      </span>
                                    </div>
                                  ))}
                                  {Object.keys(step.inputSummary).length === 0 && (
                                    <div style={{ color: "var(--trace-label)" }}>—</div>
                                  )}
                                </div>
                              </div>

                              {/* Output */}
                              <div>
                                <div className="flex items-center justify-between mb-1">
                                  <span
                                    className="text-[11px] font-medium uppercase tracking-wider"
                                    style={{ color: "var(--trace-label)" }}
                                  >
                                    {step.outputLabel || "Output"}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) =>
                                      handleCopy(step.id, step.outputPreview, e)
                                    }
                                    className="text-[11px] transition-colors cursor-pointer hover:text-[var(--trace-summary)]"
                                    style={{ color: "var(--trace-muted)" }}
                                  >
                                    {copiedId === step.id ? "Copied" : "Copy output"}
                                  </button>
                                </div>
                                <pre
                                  className="rounded-md border px-2.5 py-2 font-mono text-[11.5px] leading-[1.55] overflow-x-auto whitespace-pre-wrap"
                                  style={{
                                    background: "var(--trace-inner)",
                                    borderColor: "var(--trace-inner-border)",
                                    color: "var(--trace-body)",
                                  }}
                                >
                                  {step.outputPreview || "—"}
                                </pre>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Small vertical spacing after the last item so hover ring breathes */}
                    {!isLast && <div className="h-[3px]" />}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
