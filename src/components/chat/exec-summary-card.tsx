"use client";

/**
 * EXECUTION SUMMARY CARD + SEE RAW (the background-execution PRD §5–6):
 * the compact task preview under a landed background message — what the
 * execution actually did (state, duration, rounds, tools, artifacts) with
 * a "See Raw" button that opens the operation inspector.
 *
 * The inspector shows the execution's ACTUALLY RECORDED operations (AI
 * provider requests + tool executions, straight from the sandbox's
 * append-only event log via the exec_operations endpoint) — never
 * fabricated payloads; secrets are masked at the API boundary and again
 * defensively here.
 */
import * as React from "react";
import { Check, Clock, Copy, FileCode2, Layers, Loader2, ShieldCheck, Terminal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ChatMessage } from "@/types/chat";

const SENSITIVE_KEY_RE = /authorization|api[-_]?key|token|password|secret|credential/i;
function maskDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth-limit]";
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? "[redacted]" : maskDeep(v, depth + 1);
    }
    return out;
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
  request_id?: string | null;
  tool_call_id?: string | null;
  messages_count?: number | null;
  wire_mode?: string | null;
};

/**
 * JSON syntax highlighting (PRD §4 "appropriate syntax highlighting" —
 * JSON / plain text / structured output): a zero-dependency tokenizer —
 * property keys, strings, numbers, booleans + null each get a tinted
 * token. Non-JSON text (terminal output) falls through untouched.
 */
function JsonHighlighted({ code }: { code: string }) {
  const tokens: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  // A fresh literal per call — never a shared, mutable lastIndex.
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)|(?:")((?:\\.|[^"\\])*)(?:")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let key = 0;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) tokens.push(code.slice(last, m.index));
    if (m[1] !== undefined && m[2] !== undefined) {
      // property key + its colon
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
    <div className="max-h-[46vh] overflow-y-auto">
      {operations.map((op, i) => {
        const id = op.op_id ?? `op_${i}`;
        const ok = op.status === "succeeded";
        const open = expanded === id;
        const raw = JSON.stringify(maskDeep(op), null, 2);
        return (
          <div key={id} className="border-b border-border/50 last:border-0">
            <button
              type="button"
              onClick={() => setExpanded(open ? null : id)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/40"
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
                  <pre className="bg-muted/50 max-h-40 overflow-auto rounded-md p-2 text-[11px] leading-relaxed">
                    <JsonHighlighted code={JSON.stringify(maskDeep(op.kind === "ai_provider"
                      ? { method: op.method, endpoint: op.endpoint, model: op.model, wire_mode: op.wire_mode, messages_count: op.messages_count }
                      : { tool: op.tool_name, args: op.args }), null, 2)} />
                  </pre>
                </div>
                <div>
                  <p className="text-muted-foreground mb-1 text-[10px] font-medium tracking-wide uppercase">
                    Response
                  </p>
                  <pre className="bg-muted/50 max-h-40 overflow-auto rounded-md p-2 text-[11px] leading-relaxed">
                    <JsonHighlighted code={JSON.stringify(
                      maskDeep(op.kind === "ai_provider"
                        ? { status: op.status, http_status: op.http_status }
                        : { status: op.status, result: op.result }),
                      null,
                      2,
                    )} />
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
      const res = await client.execOperations(summary.execId);
      setOps(Array.isArray(res.operations) ? (res.operations as ExecOperation[]) : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mt-2">
      <div className="border-border/60 bg-card/60 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2 text-[11px]">
        <span className="text-muted-foreground inline-flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" aria-hidden />
          Ran in your E2B sandbox — {summary.state}
        </span>
        <span className="text-muted-foreground inline-flex items-center gap-1">
          <Clock className="h-3 w-3" aria-hidden /> {fmtDuration(summary.durationMs)}
        </span>
        {/* PRD §2 (rounds removal): agent-loop iteration counts stay
            internal — only tool-call count is user-facing here. */}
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
          <button type="button" aria-label="Close" className="absolute inset-0 bg-black/50" onClick={() => setOpen(false)} />
          <div className="border-border bg-background relative flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border shadow-2xl">
            <div className="border-border flex items-center gap-2 border-b px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">Raw execution — {summary.execId}</p>
                <p className="text-muted-foreground truncate text-[11px]">
                  Recorded operations (AI provider + tools) · sandbox {summary.sandboxId}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-[11px]"
                onClick={() => {
                  const all = JSON.stringify(
                    (ops ?? []).map((o) => maskDeep(o)),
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
              <Button type="button" variant="ghost" size="icon" className="h-7 w-7" onClick={() => setOpen(false)}>
                <X className="h-4 w-4" aria-hidden />
              </Button>
            </div>
            {loading ? (
              <div className="text-muted-foreground flex items-center justify-center gap-2 px-4 py-10 text-xs">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading recorded operations…
              </div>
            ) : error ? (
              <p className="px-4 py-8 text-center text-xs text-red-500">{error}</p>
            ) : (
              <OperationsList operations={ops ?? []} />
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
