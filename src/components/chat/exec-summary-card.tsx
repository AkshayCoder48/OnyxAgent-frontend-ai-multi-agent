"use client";

/**
 * EXECUTION SUMMARY CARD + SEE RAW (PRD Part D §24):
 * Compact task preview under a landed background message with a "See Raw"
 * inspector that surfaces the real persisted execution metadata (execution ID,
 * status, worker liveness/PID/heartbeat, sandbox ID, workspace/conversation ID,
 * checkpoints/events, recovery attempts, errors, timestamps, artifacts) AND
 * recorded AI provider + tool operations — never fabricated, with defense-in-depth
 * secret redaction (keys + inline bearer/API tokens).
 */
import * as React from "react";
import {
  Check,
  Clock,
  Copy,
  FileCode2,
  Layers,
  Loader2,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ChatMessage } from "@/types/chat";

const SENSITIVE_KEY_RE =
  /authorization|api[-_]?key|token|password|passwd|secret|credential|cookie|private[-_]?key|session[-_]?id|x[-_]api[-_]key|bearer|^env$/i;
const INLINE_SECRET_RE =
  /\b(Bearer\s+[A-Za-z0-9._~+/-]{12,}|(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,})/g;

export function maskDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth-limit]";
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? "[redacted]" : maskDeep(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") {
    return value.replace(INLINE_SECRET_RE, "[redacted]");
  }
  return value;
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function fmtTimestamp(ts: unknown): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  try {
    return new Date(ts).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  } catch {
    return null;
  }
}

type ExecOperation = {
  op_id?: string;
  kind?: string;
  method?: string | null;
  endpoint?: string | null;
  model?: string | null;
  tool_name?: string | null;
  args?: unknown;
  result?: unknown;
  status?: string | null;
  http_status?: number | string | null;
  duration_ms?: number | null;
  started_at?: number | null;
  completed_at?: number | null;
  request_id?: string | null;
  tool_call_id?: string | null;
  messages_count?: number | null;
  wire_mode?: string | null;
};

type ExecRawMeta = {
  exec_id?: string;
  state?: string;
  stage?: string | null;
  sandbox_id?: string;
  conversation_id?: string;
  runner_pid?: number;
  runner_alive?: boolean;
  heartbeat_at?: number;
  heartbeatAgeMs?: number | null;
  created_at?: number;
  updated_at?: number;
  completed_at?: number;
  last_event_seq?: number;
  recovery_attempts?: number;
  attempts?: number;
  error?: string | null;
  [key: string]: unknown;
};

/** Zero-dependency JSON syntax highlighter. */
function JsonHighlighted({ code }: { code: string }) {
  const tokens: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)|(?:")((?:\\.|[^"\\])*)(?:")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let key = 0;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) tokens.push(code.slice(last, m.index));
    if (m[1] !== undefined && m[2] !== undefined) {
      tokens.push(
        <span key={key++} className="text-sky-600 dark:text-sky-400">{m[1]}</span>,
        <span key={key++}>{m[2]}</span>,
      );
    } else if (m[3] !== undefined) {
      tokens.push(
        <span key={key++} className="text-emerald-700 dark:text-emerald-400">
          {`"${m[3]}"`}
        </span>,
      );
    } else if (m[4] !== undefined) {
      tokens.push(
        <span key={key++} className="text-amber-600 dark:text-amber-400">{m[4]}</span>,
      );
    } else if (m[5] !== undefined) {
      tokens.push(
        <span key={key++} className="text-violet-600 dark:text-violet-400">{m[5]}</span>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < code.length) tokens.push(code.slice(last));
  return <>{tokens}</>;
}

/** Real persisted execution metadata overview (PRD §24). */
function ExecutionMetadataPanel({
  meta,
  summary,
}: {
  meta: ExecRawMeta | null;
  summary: NonNullable<ChatMessage["execSummary"]>;
}) {
  const [showMetaJson, setShowMetaJson] = React.useState(false);

  const workerStatus =
    meta?.runner_alive === true
      ? `active${meta.runner_pid ? ` (pid ${meta.runner_pid})` : ""}`
      : meta?.runner_alive === false
        ? "settled"
        : "recorded";

  const rows: Array<[string, string]> = [
    ["Execution ID", String(meta?.exec_id ?? summary.execId)],
    ["Status", String(meta?.state ?? summary.state)],
    ...(meta?.stage ? [["Stage", String(meta.stage)] as [string, string]] : []),
    ["Worker", workerStatus],
    ["Sandbox", String(meta?.sandbox_id ?? summary.sandboxId)],
    ...(meta?.conversation_id
      ? [["Workspace / Chat", String(meta.conversation_id)] as [string, string]]
      : []),
    ["Duration", fmtDuration(summary.durationMs)],
    ["Tool calls", String(summary.toolCount)],
    ...(typeof meta?.last_event_seq === "number"
      ? [["Checkpoints / Events", String(meta.last_event_seq)] as [string, string]]
      : []),
    ...(typeof meta?.recovery_attempts === "number" && meta.recovery_attempts > 0
      ? [["Recovery attempts", String(meta.recovery_attempts)] as [string, string]]
      : []),
    ...(fmtTimestamp(meta?.created_at)
      ? [["Started", fmtTimestamp(meta?.created_at)!] as [string, string]]
      : []),
    ...(fmtTimestamp(meta?.updated_at)
      ? [["Last updated", fmtTimestamp(meta?.updated_at)!] as [string, string]]
      : []),
    ...(fmtTimestamp(meta?.heartbeat_at)
      ? [["Last heartbeat", fmtTimestamp(meta?.heartbeat_at)!] as [string, string]]
      : []),
  ];

  return (
    <div className="border-border glass-well border-b px-4 py-2.5 text-[11px]">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-muted-foreground text-[10px] font-semibold tracking-wide uppercase">
          Execution metadata
        </span>
        {meta ? (
          <button
            type="button"
            onClick={() => setShowMetaJson((v) => !v)}
            className="text-muted-foreground hover:text-foreground font-mono text-[10px] underline-offset-2 hover:underline"
          >
            {showMetaJson ? "Hide raw meta" : "Raw meta JSON"}
          </button>
        ) : null}
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <span className="text-muted-foreground block text-[10px]">{label}</span>
            <span className="block truncate font-mono text-[11px]" title={value}>
              {value}
            </span>
          </div>
        ))}
      </div>
      {summary.files.length > 0 ? (
        <div className="mt-2">
          <span className="text-muted-foreground block text-[10px]">Artifacts</span>
          <p className="truncate font-mono text-[11px]" title={summary.files.join(", ")}>
            {summary.files.join(", ")}
          </p>
        </div>
      ) : null}
      {meta?.error ? (
        <div className="mt-2 rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1 text-[11px] text-red-600 dark:text-red-400">
          {String(maskDeep(meta.error))}
        </div>
      ) : null}
      {showMetaJson && meta ? (
        <pre className="glass-well mt-2 max-h-36 overflow-auto rounded-md p-2 text-[11px] leading-relaxed">
          <JsonHighlighted code={JSON.stringify(maskDeep(meta), null, 2)} />
        </pre>
      ) : null}
    </div>
  );
}

/** The raw-operation inspector — a clean developer-style list. */
function OperationsList({ operations }: { operations: ExecOperation[] }) {
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [copiedId, setCopiedId] = React.useState<string | null>(null);
  if (operations.length === 0) {
    return (
      <p className="text-muted-foreground px-3 py-6 text-center text-xs">
        No operations were recorded for this execution.
      </p>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {operations.map((op, i) => {
        const id = op.op_id ?? `op_${i}`;
        const ok = op.status === "succeeded";
        const open = expanded === id;
        const raw = open ? JSON.stringify(maskDeep(op), null, 2) : "";
        return (
          <div key={id} className="border-b border-border/50 last:border-0">
            <button
              type="button"
              onClick={() => setExpanded(open ? null : id)}
              className="glass-chip-hover flex w-full items-center gap-2 px-3 py-2 text-left"
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${ok ? "bg-emerald-500" : op.status === "in_flight" ? "bg-amber-400" : "bg-red-500"}`}
              />
              {op.kind === "ai_provider" ? (
                <Layers className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
              ) : (
                <Terminal className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
              )}
              <span className="min-w-0 flex-1 truncate text-xs font-medium">
                {op.kind === "ai_provider"
                  ? `${op.method ?? "POST"} ${op.model ?? "model"}`
                  : `${op.tool_name ?? "tool"}()`}
              </span>
              {op.http_status != null ? (
                <code className="text-[10px] text-muted-foreground">{String(op.http_status)}</code>
              ) : null}
              {op.duration_ms != null ? (
                <span className="text-[10px] text-muted-foreground">{fmtDuration(op.duration_ms)}</span>
              ) : null}
            </button>
            {open ? (
              <div className="space-y-2 px-3 pb-3">
                <div>
                  <p className="text-muted-foreground mb-1 text-[10px] font-medium tracking-wide uppercase">
                    Request
                  </p>
                  <pre className="glass-well max-h-40 overflow-auto rounded-md p-2 text-[11px] leading-relaxed">
                    <JsonHighlighted
                      code={JSON.stringify(
                        maskDeep(
                          op.kind === "ai_provider"
                            ? {
                                method: op.method,
                                endpoint: op.endpoint,
                                model: op.model,
                                wire_mode: op.wire_mode,
                                messages_count: op.messages_count,
                                started_at: fmtTimestamp(op.started_at),
                              }
                            : {
                                tool: op.tool_name,
                                tool_call_id: op.tool_call_id,
                                args: op.args,
                                started_at: fmtTimestamp(op.started_at),
                              },
                        ),
                        null,
                        2,
                      )}
                    />
                  </pre>
                </div>
                <div>
                  <p className="text-muted-foreground mb-1 text-[10px] font-medium tracking-wide uppercase">
                    Response
                  </p>
                  <pre className="glass-well max-h-40 overflow-auto rounded-md p-2 text-[11px] leading-relaxed">
                    <JsonHighlighted
                      code={JSON.stringify(
                        maskDeep(
                          op.kind === "ai_provider"
                            ? {
                                status: op.status,
                                http_status: op.http_status,
                                duration_ms: op.duration_ms,
                                completed_at: fmtTimestamp(op.completed_at),
                              }
                            : {
                                status: op.status,
                                duration_ms: op.duration_ms,
                                completed_at: fmtTimestamp(op.completed_at),
                                result: op.result,
                              },
                        ),
                        null,
                        2,
                      )}
                    />
                  </pre>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-[11px]"
                  onClick={() => {
                    void navigator.clipboard?.writeText(raw);
                    setCopiedId(id);
                    setTimeout(() => setCopiedId(null), 1200);
                  }}
                >
                  {copiedId === id ? (
                    <Check className="h-3 w-3" aria-hidden />
                  ) : (
                    <Copy className="h-3 w-3" aria-hidden />
                  )}
                  Copy raw JSON
                </Button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** The card + inspector entry point, rendered under a landed message. */
export function ExecSummaryCard({ message }: { message: ChatMessage }) {
  const summary = message.execSummary;
  const [copiedAll, setCopiedAll] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const [ops, setOps] = React.useState<ExecOperation[] | null>(null);
  const [execMeta, setExecMeta] = React.useState<ExecRawMeta | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  if (!summary) return null;

  const openInspector = async () => {
    setOpen(true);
    if (ops || loading) return;
    setLoading(true);
    setError(null);
    try {
      const { useAuthStore, useConversationStore } = await import("@/stores");
      const { chatE2BClient } = await import("@/lib/agent/detached-run");
      const userId = useAuthStore.getState().user?.id;
      const convId = useConversationStore.getState().currentConversationId ?? message.conversationId;
      if (!userId || !convId) throw new Error("session unavailable");
      const client = await chatE2BClient(userId, convId);
      if (!client) throw new Error("E2B key unavailable");
      const [res, liveInfo] = await Promise.all([
        client.execOperations(summary.execId),
        client.execGet(summary.execId, { includeHistory: false }).catch(() => null),
      ]);
      const baseMeta =
        (res.meta && typeof res.meta === "object" ? (res.meta as ExecRawMeta) : null) ??
        (liveInfo?.meta && typeof liveInfo.meta === "object" ? (liveInfo.meta as ExecRawMeta) : null);
      const mergedMeta: ExecRawMeta | null = baseMeta
        ? {
            ...baseMeta,
            ...(typeof liveInfo?.runnerAlive === "boolean"
              ? { runner_alive: liveInfo.runnerAlive }
              : {}),
            ...(typeof liveInfo?.heartbeatAgeMs === "number"
              ? { heartbeatAgeMs: liveInfo.heartbeatAgeMs }
              : {}),
            ...(liveInfo?.result &&
            typeof (liveInfo.result as Record<string, unknown>).error === "string"
              ? { error: (liveInfo.result as Record<string, unknown>).error as string }
              : {}),
          }
        : null;
      setExecMeta(mergedMeta);
      setOps(Array.isArray(res.operations) ? (res.operations as ExecOperation[]) : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mt-2">
      <div className="border-border/60 glass-panel-frost flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2 text-[11px]">
        <span className="text-muted-foreground inline-flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" aria-hidden />
          Ran in your E2B sandbox — {summary.state}
        </span>
        <span className="text-muted-foreground inline-flex items-center gap-1">
          <Clock className="h-3 w-3" aria-hidden /> {fmtDuration(summary.durationMs)}
        </span>
        <span className="text-muted-foreground">
          {summary.toolCount} tool call{summary.toolCount === 1 ? "" : "s"}
        </span>
        {summary.files.length > 0 ? (
          <span className="text-muted-foreground inline-flex items-center gap-1">
            <FileCode2 className="h-3 w-3" aria-hidden /> {summary.files.length} file
            {summary.files.length === 1 ? "" : "s"}:{" "}
            <span className="font-mono text-[10px]">{summary.files.slice(0, 3).join(", ")}</span>
            {summary.files.length > 3 ? "…" : ""}
          </span>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto h-6 rounded-md px-2 text-[10px]"
          onClick={() => void openInspector()}
        >
          <Layers className="mr-1 h-3 w-3" aria-hidden /> See Raw
        </Button>
      </div>

      {open ? (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4">
          <button
            type="button"
            aria-label="Close"
            className="absolute inset-0 bg-black/50"
            onClick={() => setOpen(false)}
          />
          <div className="border-border bg-background relative flex max-h-[84vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border shadow-2xl">
            <div className="border-border flex items-center gap-2 border-b px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">Raw execution — {summary.execId}</p>
                <p className="text-muted-foreground truncate text-[11px]">
                  Persisted metadata & recorded operations · sandbox {summary.sandboxId}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-[11px]"
                onClick={() => {
                  const all = JSON.stringify(
                    {
                      execution: execMeta ? maskDeep(execMeta) : maskDeep(summary),
                      operations: (ops ?? []).map((o) => maskDeep(o)),
                    },
                    null,
                    2,
                  );
                  void navigator.clipboard?.writeText(all);
                  setCopiedAll(true);
                  setTimeout(() => setCopiedAll(false), 1200);
                }}
              >
                {copiedAll ? (
                  <Check className="h-3 w-3" aria-hidden />
                ) : (
                  <Copy className="h-3 w-3" aria-hidden />
                )}
                Copy all
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => setOpen(false)}
              >
                <X className="h-4 w-4" aria-hidden />
              </Button>
            </div>
            {loading ? (
              <div className="text-muted-foreground flex items-center justify-center gap-2 px-4 py-10 text-xs">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading recorded execution data…
              </div>
            ) : error ? (
              <p className="px-4 py-8 text-center text-xs text-red-500">{error}</p>
            ) : (
              <>
                <ExecutionMetadataPanel meta={execMeta} summary={summary} />
                <OperationsList operations={ops ?? []} />
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
