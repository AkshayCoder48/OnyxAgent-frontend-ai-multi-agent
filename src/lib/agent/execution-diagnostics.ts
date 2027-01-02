"use client";

/**
 * EXECUTION OBSERVABILITY & DIAGNOSTICS (Unified Execution Flow PRD §11):
 * every execution termination gets a STRUCTURED, traceable classification —
 * no more silent stops where nobody (user or developer) can tell why an
 * agent stopped early.
 *
 * Classifications (PRD §11 vocabulary):
 *   USER_CANCELLED        — the user pressed Stop / explicitly cancelled
 *   PROVIDER_DISCONNECTED — provider/network unreachable after retries
 *   MODEL_FINISHED_EARLY  — a no-tool response accepted while work
 *                           remained plausible (challenged twice already)
 *   MODEL_CONTEXT_ERROR   — context window/limit errors from the provider
 *   STREAM_INTERRUPTED    — the SSE/stream cut mid-round, unrecoverable
 *   WORKER_TERMINATED     — the background runner/worker died
 *   ORCHESTRATION_ERROR   — loop guards hit (repetition, max rounds)
 *   INVALID_TOOL          — optional tool failed validation (never fatal)
 *   TOOL_TIMEOUT          — a tool exceeded its execution window
 *   UNKNOWN_TERMINATION   — unclassified (always logged with raw detail)
 */

export type TerminationClass =
  | "USER_CANCELLED"
  | "PROVIDER_DISCONNECTED"
  | "MODEL_FINISHED_EARLY"
  | "MODEL_CONTEXT_ERROR"
  | "STREAM_INTERRUPTED"
  | "WORKER_TERMINATED"
  | "ORCHESTRATION_ERROR"
  | "INVALID_TOOL"
  | "TOOL_TIMEOUT"
  | "UNKNOWN_TERMINATION";

/** One recorded termination — the traceable execution history entry. */
export interface TerminationRecord {
  executionId: string | null;
  classification: TerminationClass;
  /** Machine-readable context (error text, round, provider…). */
  detail: string;
  /** True when the turn ALSO produced final user-facing output. */
  atRound?: number;
  model?: string | null;
  toolCalls?: number;
  ts: number;
}

/** Classify a provider/runtime error message into a termination class. */
export function classifyProviderError(rawMessage: string): TerminationClass {
  const m = (rawMessage || "").toLowerCase();
  if (
    m.includes("context length") ||
    m.includes("context window") ||
    m.includes("maximum context") ||
    m.includes("too many tokens") ||
    m.includes("input too long")
  ) {
    return "MODEL_CONTEXT_ERROR";
  }
  // Stream-level interruptions BEFORE network matching: "stream aborted
  // by the network" is a STREAM event whose cause was network — the
  // actionable class is the interrupted stream.
  if (
    m.includes("stream aborted") ||
    m.includes("stream interrupted") ||
    m.includes("premature eof") ||
    m.includes("stream cut")
  ) {
    return "STREAM_INTERRUPTED";
  }
  if (
    m.includes("rate limit reached (http") ||
    m.includes("429") ||
    m.includes("too many requests")
  ) {
    return "PROVIDER_DISCONNECTED";
  }
  if (
    m.includes("network") ||
    m.includes("failed to fetch") ||
    m.includes("connection") ||
    m.includes("econnrefused") ||
    m.includes("enotfound") ||
    m.includes("socket") ||
    m.includes("econnreset")
  ) {
    return "PROVIDER_DISCONNECTED";
  }
  if (m.includes("worker") || m.includes("runner died") || m.includes("sandbox")) {
    return "WORKER_TERMINATED";
  }
  if (m.includes("timed out") || m.includes("timeout")) {
    return "TOOL_TIMEOUT";
  }
  return "UNKNOWN_TERMINATION";
}

/** Classify a runner/sandbox terminal status (background lane). */
export function classifyRunnerFailure(rawStatus: string, rawError?: string | null): TerminationClass {
  const s = (rawStatus || "").toLowerCase();
  if (s === "cancelled" || s === "stopped" || s === "user_cancelled") return "USER_CANCELLED";
  if (s.includes("stall") || s.includes("zombie")) return "WORKER_TERMINATED";
  if (s.includes("timeout")) return "TOOL_TIMEOUT";
  const fromError = rawError ? classifyProviderError(rawError) : "UNKNOWN_TERMINATION";
  if (fromError !== "UNKNOWN_TERMINATION") return fromError;
  if (s === "failed") return "WORKER_TERMINATED";
  return "UNKNOWN_TERMINATION";
}

/**
 * Record a termination into the client log store (best-effort, dynamic
 * import — never blocks or throws into the caller). This is the "every
 * termination has a recorded reason" trail.
 */
export function recordTermination(rec: Omit<TerminationRecord, "ts">): void {
  const entry: TerminationRecord = { ...rec, ts: Date.now() };
  try {
    // Dynamic import keeps this out of the streaming hot path's graph and
    // makes recording failure-proof.
    void import("@/lib/client-logger").then(({ logWarn }) => {
      logWarn(
        "execution-diagnostics",
        `TERMINATION ${entry.classification} (exec=${entry.executionId ?? "n/a"}, round=${entry.atRound ?? "?"}, tools=${entry.toolCalls ?? 0}): ${entry.detail}`,
        {
          context: {
            classification: entry.classification,
            executionId: entry.executionId ?? "",
            atRound: entry.atRound ?? "",
            model: entry.model ?? "",
            toolCalls: entry.toolCalls ?? 0,
            ts: entry.ts,
          },
        },
      );
    });
  } catch {
    // best-effort only
  }
}
