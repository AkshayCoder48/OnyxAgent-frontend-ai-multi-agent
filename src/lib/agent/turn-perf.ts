/**
 * TURN LATENCY INSTRUMENTATION — Real-Time Performance PRD (2026-12-08) §9.
 *
 * Console only — NEVER surfaced in the UI. Enable with
 * `localStorage.setItem("onyx:perf", "1")` (reload afterwards), or bake it
 * on for a deployment with NEXT_PUBLIC_ONYX_PERF=1.
 *
 * ONE summary line per turn, printed when the turn ends:
 *   [onyx:perf] turn ok 12.4s | prep 312ms | rounds 3 (ttft 3.2s/2.9s/1.1s) | tools 2→2 (1.8s)
 *
 * The metrics follow the PRD table:
 *   - `prep` = request start → context ready (provider config, tool
 *     registry, system prompt, history — everything BEFORE the first
 *     provider request; Onyx's own overhead, isolated from provider time)
 *   - per-round TTFT = provider request start → first streamed delta
 *     event of that round (text / thinking / reasoning / tool-arg)
 *   - tools = count started→completed + wall time from the first
 *     tool_call event to the last tool_result event (parallel phase)
 *
 * Everything is a Date.now() stamp — cheap enough that the checks run even
 * when disabled are a single boolean test.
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
  firstTokenAt: number | null;
  endedAt: number | null;
}

/**
 * One instance per agent turn. Every method is a no-op when
 * instrumentation is disabled, so the wiring in runtime.ts is
 * unconditional.
 */
export class TurnPerf {
  private readonly on: boolean;
  private readonly t0: number;
  private contextReadyAt: number | null = null;
  private rounds: RoundTiming[] = [];
  private toolsStarted = 0;
  private toolsEnded = 0;
  private firstToolAt: number | null = null;
  private lastToolAt: number | null = null;
  private finished = false;

  constructor() {
    this.on = perfEnabled();
    this.t0 = Date.now();
  }

  /**
   * Wrap the turn's emit — stamps first-token / tool / finish times by
   * OBSERVING events without altering them. `complete` and `error`
   * auto-finish the summary, so every terminal path (including aborts and
   * surfaced provider blockers) reports without extra call sites.
   */
  instrumented<E extends { type: string }>(emit: (event: E) => unknown): (event: E) => unknown {
    if (!this.on) return emit;
    return (event: E) => {
      this.onEvent(event.type);
      return emit(event);
    };
  }

  private onEvent(type: string): void {
    const current = this.rounds[this.rounds.length - 1];
    if (current && current.firstTokenAt === null && FIRST_TOKEN_EVENTS.has(type)) {
      current.firstTokenAt = Date.now();
    }
    if (type === "tool_call") {
      this.toolsStarted += 1;
      if (this.firstToolAt === null) this.firstToolAt = Date.now();
    } else if (type === "tool_result") {
      this.toolsEnded += 1;
      this.lastToolAt = Date.now();
    }
    if (type === "complete" || type === "error") this.finish(type === "complete");
  }

  /** Everything before the first provider request is built (context ready). */
  markContextReady(): void {
    if (this.on && this.contextReadyAt === null) this.contextReadyAt = Date.now();
  }

  /** A provider request for the next round is about to go out. */
  roundStart(): void {
    if (this.on) this.rounds.push({ startedAt: Date.now(), firstTokenAt: null, endedAt: null });
  }

  /** The provider request came back (stream fully read for this round). */
  roundEnd(): void {
    if (!this.on) return;
    const current = this.rounds[this.rounds.length - 1];
    if (current && current.endedAt === null) current.endedAt = Date.now();
  }

  finish(ok: boolean): void {
    if (!this.on || this.finished) return;
    this.finished = true;
    const ttfts = this.rounds.map((r) => (r.firstTokenAt !== null ? r.firstTokenAt - r.startedAt : null));
    const tools =
      this.firstToolAt !== null && this.lastToolAt !== null ? this.lastToolAt - this.firstToolAt : null;
    console.info(
      `[onyx:perf] turn ${ok ? "ok" : "err"} ${fmtMs(Date.now() - this.t0)} | prep ${fmtMs(
        this.contextReadyAt !== null ? this.contextReadyAt - this.t0 : null,
      )} | rounds ${this.rounds.length} (ttft ${ttfts.map(fmtMs).join("/")}) | tools ${this.toolsStarted}→${this.toolsEnded} (${fmtMs(tools)})`,
    );
  }
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "–";
  return ms >= 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}
