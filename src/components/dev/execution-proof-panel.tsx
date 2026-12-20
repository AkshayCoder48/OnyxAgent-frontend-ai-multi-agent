"use client";

import { useEffect, useState } from "react";
import { Activity, ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { useExecutionProofStore } from "@/lib/agent/execution-proof";

/**
 * ExecutionProofPanel — PRD §8 & §28 Execution Diagnostics Dashboard (DEV MODE ONLY).
 *
 * Surfaces strictly non-sensitive, real runtime telemetry:
 *   · Unified 13-state lifecycle & execution/conversation identifiers
 *   · Sandbox process PID, ID & clock-skew-proof heartbeat freshness
 *   · Checkpointing sequence, completed/pending tool counts, retries & recovery attempts
 *   · Provider/model, stream wire state, and token arrival freshness
 *   · Workspace backup status & last verified snapshot ID
 *   · End-to-end latency breakdown (prep, connect, TTFT, tools, total)
 *   · Recent redacted event timeline
 *
 * Hidden in production builds; read-only (never mutates execution state).
 */

const procTracker: { lastUpdate: number | null; changedAt: number } = {
  lastUpdate: null,
  changedAt: 0,
};

interface Row {
  label: string;
  value: string;
  tone: "ok" | "warn" | "bad" | "idle";
}

function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return "—";
  return ms >= 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function deriveRows(): Row[] {
  const { status, events, diagnostics, runId } = useExecutionProofStore.getState();
  const now = Date.now();
  const last = events[events.length - 1];

  const lifecycle: Row = {
    label: "Lifecycle",
    value: `${diagnostics.lifecycleState ?? "IDLE"}${diagnostics.executionId || runId ? ` · ${(diagnostics.executionId ?? runId ?? "").slice(0, 14)}` : ""}`,
    tone:
      diagnostics.lifecycleState === "COMPLETED" || diagnostics.lifecycleState === "RUNNING"
        ? "ok"
        : diagnostics.lifecycleState === "FAILED"
          ? "bad"
          : diagnostics.lifecycleState === "RECOVERING" || diagnostics.lifecycleState === "RECONNECTING"
            ? "warn"
            : "idle",
  };

  let proc: Row = { label: "Sandbox process", value: "no run observed", tone: "idle" };
  if (status) {
    const lu = status.last_update ?? 0;
    if (lu !== procTracker.lastUpdate) {
      procTracker.lastUpdate = lu;
      procTracker.changedAt = now;
    }
    const secsSinceChange = Math.round((now - procTracker.changedAt) / 1000);
    const changedRecently = secsSinceChange <= 25;
    const pid = status.runner_pid ? `pid ${status.runner_pid}` : "pid ?";
    const sbx = diagnostics.sandboxId ? ` · ${diagnostics.sandboxId.slice(0, 10)}` : "";
    proc = {
      label: "Sandbox process",
      value: changedRecently
        ? `${status.status}${status.stage ? ` · ${status.stage}` : ""} · ${pid}${sbx} · hb ${secsSinceChange}s`
        : `${status.status} · ${pid}${sbx} · FROZEN ${secsSinceChange}s`,
      tone: changedRecently
        ? "ok"
        : status.status === "running" || status.status === "starting"
          ? "bad"
          : "idle",
    };
  } else if (diagnostics.sandboxId) {
    proc = { label: "Sandbox process", value: `sbx ${diagnostics.sandboxId.slice(0, 12)}`, tone: "idle" };
  }

  const req: Row = status?.provider_request_id || diagnostics.model
    ? {
        label: "Provider / model",
        value: `${diagnostics.model ?? status?.provider_request_id ?? "?"} · ${status?.provider_stream ?? "idle"}`,
        tone: status?.provider_stream === "streaming" ? "ok" : status?.provider_stream === "failed" ? "bad" : "idle",
      }
    : { label: "Provider / model", value: "—", tone: "idle" };

  const tokGap =
    status?.last_token_at && status?.last_update
      ? status.last_update - status.last_token_at
      : null;
  const tok: Row =
    tokGap != null
      ? {
          label: "Token stream",
          value: tokGap < 15_000 ? `flowing · ${Math.round(tokGap / 1000)}s ago` : `quiet · ${Math.round(tokGap / 1000)}s`,
          tone: tokGap < 15_000 ? "ok" : "warn",
        }
      : { label: "Token stream", value: "no tokens yet", tone: "idle" };

  const toolsRow: Row = {
    label: "Tools & ckpt",
    value: `done ${diagnostics.completedToolsCount} · pending ${diagnostics.pendingToolsCount} · ckpt #${diagnostics.checkpointSeq}`,
    tone: diagnostics.pendingToolsCount > 0 || diagnostics.completedToolsCount > 0 ? "ok" : "idle",
  };

  const resilienceRow: Row = {
    label: "Retries / recov",
    value: `retries ${diagnostics.retryCount} · recovery ${diagnostics.recoveryAttempts}`,
    tone:
      diagnostics.recoveryAttempts > 0 || diagnostics.retryCount > 0
        ? "warn"
        : "idle",
  };

  const backupRow: Row = {
    label: "Workspace backup",
    value:
      diagnostics.lastVerifiedBackupId
        ? `${diagnostics.backupStatus} · ${diagnostics.lastVerifiedBackupId.slice(0, 14)}`
        : diagnostics.backupStatus,
    tone:
      diagnostics.backupStatus === "verified"
        ? "ok"
        : diagnostics.backupStatus === "failed"
          ? "bad"
          : "idle",
  };

  const lat = diagnostics.latency;
  const latencyRow: Row = {
    label: "Latency",
    value: lat
      ? `prep ${fmtMs(lat.apiProcessingMs)} · ttft ${fmtMs(lat.ttftMs)} · tools ${fmtMs(lat.toolExecutionMs)} · tot ${fmtMs(lat.totalMs)}`
      : "—",
    tone: lat ? "ok" : "idle",
  };

  const evt: Row = {
    label: "Events / bridge",
    value: `seq ${status?.last_event_id ?? last?.i ?? 0} · ${events.length} rx${last ? ` · ${last.type}` : ""}`,
    tone: events.length > 0 ? "ok" : "idle",
  };

  const rows: Row[] = [lifecycle, proc, req, tok, toolsRow, resilienceRow, backupRow, latencyRow, evt];
  if (diagnostics.failureStage || diagnostics.failureReason) {
    rows.push({
      label: "Failure",
      value: `${diagnostics.failureStage ?? "error"}: ${diagnostics.failureReason ?? "unknown"}`,
      tone: "bad",
    });
  }
  return rows;
}

const TONE_CLASS: Record<Row["tone"], string> = {
  ok: "text-emerald-600 dark:text-emerald-400",
  warn: "text-amber-600 dark:text-amber-400",
  bad: "text-red-600 dark:text-red-400",
  idle: "text-muted-foreground",
};

export function ExecutionProofPanel() {
  // DEV MODE ONLY — hidden in production builds.
  const [dev, setDev] = useState(false);
  useEffect(() => {
    setDev(process.env.NODE_ENV === "development");
  }, []);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!dev) return;
    const unsub = useExecutionProofStore.subscribe(() => setRows(deriveRows()));
    const timer = setInterval(() => {
      setRows(deriveRows());
      setTick((t) => t + 1);
    }, 1000);
    setRows(deriveRows());
    return () => {
      unsub();
      clearInterval(timer);
    };
  }, [dev]);

  if (!dev) return null;
  const view = rows ?? deriveRows();
  const recentEvents = useExecutionProofStore.getState().events.slice(-6).reverse();

  return (
    <div
      data-proof-tick={tick}
      // DEV OVERLAY PLACEMENT FIX (user round 12: "while type … the glass
      // ui is not visible"): on mobile the old `bottom-20 right-3 w-88` sat
      // directly ON the composer dock (w-88 ≈ the whole phone width) and its
      // hit area BLOCKED taps on the textarea — the composer (the glass UI)
      // literally could not be seen or typed into behind it. The pill now
      // floats at the TOP on small screens (away from the composer AND the
      // on-screen keyboard) and keeps its corner seat on ≥sm. The container
      // is pointer-transparent; only the interactive bits inside opt back
      // in, so nothing under the pill is ever blocked.
      className="pointer-events-none fixed top-3 right-3 z-50 w-88 max-w-[calc(100vw-1.5rem)] rounded-lg border bg-background/95 p-2 text-[11px] shadow-lg backdrop-blur sm:top-auto sm:bottom-3"
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="pointer-events-auto flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 font-medium hover:bg-accent"
      >
        <span className="flex items-center gap-1.5">
          <Activity className="h-3.5 w-3.5" aria-hidden />
          Execution diagnostics (dev)
        </span>
        {open ? <ChevronDown className="h-3.5 w-3.5" aria-hidden /> : <ChevronUp className="h-3.5 w-3.5" aria-hidden />}
      </button>
      {open ? (
        <div className="pointer-events-auto mt-1 space-y-1.5">
          <table className="w-full border-collapse">
            <tbody>
              {view.map((r) => (
                <tr key={r.label} className="align-top">
                  <td className="w-28 py-0.5 pr-1 font-medium text-muted-foreground">{r.label}</td>
                  <td className={cn("py-0.5 font-mono break-all", TONE_CLASS[r.tone])}>{r.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {recentEvents.length > 0 ? (
            <div className="border-t pt-1">
              <div className="mb-0.5 text-[10px] font-medium text-muted-foreground">Recent events</div>
              <div className="max-h-24 space-y-0.5 overflow-y-auto font-mono text-[10px]">
                {recentEvents.map((ev) => (
                  <div key={`${ev.i}-${ev.type}`} className="truncate text-muted-foreground">
                    <span className="text-foreground">#{ev.i}</span> {ev.type}
                    {ev.detail ? ` · ${ev.detail}` : ""}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
