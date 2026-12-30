/**
 * TURN LATENCY INSTRUMENTATION — Real-Time Performance PRD §9 + Master PRD §23.
 *
 * Captures the full end-to-end latency breakdown:
 *   - requestStart / apiProcessingMs (context & payload prep)
 *   - providerConnectMs (request start → stream/socket connected)
 *   - ttftMs (request start → first streamed delta token)
 *   - toolGenerationMs (first tool-arg delta → tool dispatch start)
 *   - toolExecutionMs (first tool_call → last tool_result)
 *   - followUpMs (last tool_result → completion of follow-up round)
 *   - totalMs (end-to-end turn duration)
 *
 * Console output stays gated behind `onyx:perf` / `NEXT_PUBLIC_ONYX_PERF=1`.
 * Pure breakdown snapshots are also available via `snapshot()` for the
 * dev-mode Execution Diagnostics Dashboard (never exposed to end users).
 */

const STORAGE_KEY = "onyx:perf";

let cachedEnabled: boolean | null = null;

/** Instrumentation switch — cached for the page's lifetime. */
export function perfEnabled(): boolean {
  if (cachedEnabled !== null) return cachedEnabled;
  let on = false;
  try {
    if (process.env.NEXT_PUBLIC_ONYX_PERF === "1") on = true;
    else if (typeof localStorage !== "undefined" && localStorage.getItem(STORAGE_KEY) === "1") on = true;
  } catch {
    // localStorage unavailable (SSR / privacy mode) — instrumentation off.
  }
  cachedEnabled = on;
  return on;
}

/** Test hook — reset the cached switch between test cases. */
export function resetPerfEnabledForTests(): void {
  cachedEnabled = null;
}

/** Event types that count as a provider token arriving (TTFT stop). */
const FIRST_TOKEN_EVENTS = new Set([
  "text_delta",
  "thinking_delta",
  "reasoning_delta",
  "tool_call_delta",
  "tool_args_delta",
]);

interface RoundTiming {
  startedAt: number;
  connectedAt: number | null;
  firstTokenAt: number | null;
  endedAt: number | null;
}

export interface TurnPerfBreakdown {
  requestStart: number;
  apiProcessingMs: number | null;
  providerConnectMs: number | null;
  ttftMs: number | null;
  perRoundTtftMs: Array<number | null>;
  toolGenerationMs: number | null;
  toolExecutionMs: number | null;
  followUpMs: number | null;
  totalMs: number;
  rounds: number;
  toolsStarted: number;
  toolsEnded: number;
}

/**
 * One instance per agent turn. Cheap `Date.now()` stamps so unconditional
 * wiring in runtime.ts has negligible overhead.
 */
export class TurnPerf {
  private readonly on: boolean;
  private readonly t0: number;
  private contextReadyAt: number | null = null;
  private rounds: RoundTiming[] = [];
  private toolsStarted = 0;
  private toolsEnded = 0;
  private firstToolDeltaAt: number | null = null;
  private firstToolAt: number | null = null;
  private lastToolAt: number | null = null;
  private finishedAt: number | null = null;
  private finished = false;

  constructor(now = Date.now()) {
    this.on = perfEnabled();
    this.t0 = now;
  }

  /**
   * Wrap the turn's emit — stamps first-token / tool / finish times by
   * OBSERVING events without altering them.
   */
  instrumented<E extends { type: string }>(emit: (event: E) => unknown): (event: E) => unknown {
    if (!this.on) return emit;
    return (event: E) => {
      this.onEvent(event.type);
      return emit(event);
    };
  }

  onEvent(type: string, now = Date.now()): void {
    const current = this.rounds[this.rounds.length - 1];
    if (current && current.firstTokenAt === null && FIRST_TOKEN_EVENTS.has(type)) {
      current.firstTokenAt = now;
      if (current.connectedAt === null) current.connectedAt = now;
    }
    if ((type === "tool_call_delta" || type === "tool_args_delta") && this.firstToolDeltaAt === null) {
      this.firstToolDeltaAt = now;
    }
    if (type === "tool_call") {
      this.toolsStarted += 1;
      if (this.firstToolAt === null) this.firstToolAt = now;
    } else if (type === "tool_result") {
      this.toolsEnded += 1;
      this.lastToolAt = now;
    }
    if (type === "complete" || type === "error") this.finish(type === "complete", now);
  }

  /** Everything before the first provider request is built (context ready). */
  markContextReady(now = Date.now()): void {
    if (this.contextReadyAt === null) this.contextReadyAt = now;
  }

  /** A provider request for the next round is about to go out. */
  roundStart(now = Date.now()): void {
    this.rounds.push({ startedAt: now, connectedAt: null, firstTokenAt: null, endedAt: null });
  }

  /** Provider HTTP stream headers received / connected. */
  markProviderConnected(now = Date.now()): void {
    const current = this.rounds[this.rounds.length - 1];
    if (current && current.connectedAt === null) current.connectedAt = now;
  }

  /** The provider request came back (stream fully read for this round). */
  roundEnd(now = Date.now()): void {
    const current = this.rounds[this.rounds.length - 1];
    if (current && current.endedAt === null) current.endedAt = now;
  }

  /** Return structured PRD §23 latency breakdown snapshot (no secrets). */
  snapshot(now = Date.now()): TurnPerfBreakdown {
    const end = this.finishedAt ?? now;
    const firstRound = this.rounds[0];
    const perRoundTtftMs = this.rounds.map((r) =>
      r.firstTokenAt !== null ? Math.max(0, r.firstTokenAt - r.startedAt) : null,
    );
    const apiProcessingMs =
      this.contextReadyAt !== null ? Math.max(0, this.contextReadyAt - this.t0) : null;
    const providerConnectMs =
      firstRound && firstRound.connectedAt !== null
        ? Math.max(0, firstRound.connectedAt - firstRound.startedAt)
        : null;
    const ttftMs = perRoundTtftMs[0] ?? null;
    const toolGenerationMs =
      this.firstToolDeltaAt !== null && this.firstToolAt !== null
        ? Math.max(0, this.firstToolAt - this.firstToolDeltaAt)
        : null;
    const toolExecutionMs =
      this.firstToolAt !== null && this.lastToolAt !== null
        ? Math.max(0, this.lastToolAt - this.firstToolAt)
        : null;
    const followUpMs =
      this.lastToolAt !== null && this.finishedAt !== null && this.finishedAt >= this.lastToolAt
        ? Math.max(0, this.finishedAt - this.lastToolAt)
        : null;

    return {
      requestStart: this.t0,
      apiProcessingMs,
      providerConnectMs,
      ttftMs,
      perRoundTtftMs,
      toolGenerationMs,
      toolExecutionMs,
      followUpMs,
      totalMs: Math.max(0, end - this.t0),
      rounds: this.rounds.length,
      toolsStarted: this.toolsStarted,
      toolsEnded: this.toolsEnded,
    };
  }

  finish(ok: boolean, now = Date.now()): void {
    if (this.finished) return;
    this.finished = true;
    this.finishedAt = now;
    if (!this.on) return;
    const snap = this.snapshot(now);
    console.info(
      `[onyx:perf] turn ${ok ? "ok" : "err"} ${fmtMs(snap.totalMs)} | prep ${fmtMs(
        snap.apiProcessingMs,
      )} | conn ${fmtMs(snap.providerConnectMs)} | rounds ${snap.rounds} (ttft ${snap.perRoundTtftMs
        .map(fmtMs)
        .join("/")}) | tools ${snap.toolsStarted}→${snap.toolsEnded} (gen ${fmtMs(
        snap.toolGenerationMs,
      )}, exec ${fmtMs(snap.toolExecutionMs)}) | follow ${fmtMs(snap.followUpMs)}`,
    );
  }
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "–";
  return ms >= 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}
