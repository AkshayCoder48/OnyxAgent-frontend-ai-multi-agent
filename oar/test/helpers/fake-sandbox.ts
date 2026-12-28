/**
 * In-memory scripted sandbox — the test double behind the runtime suite.
 *
 * Reproduces the runner's REAL observable protocol (append-only
 * events.jsonl entries with monotonic `i`, meta.json state, exactly-once
 * result.json) with REAL TIMED deltas, so streaming/recovery tests
 * exercise actual asynchrony instead of pre-baked arrays.
 */
import type { LaunchResult, SandboxPort, SandboxProvider } from "../../src/bridge/sandbox-bridge.js";
import type { RunnerLogEvent } from "../../src/protocol.js";

export type ScriptMode =
  /** deltas → done marker → result.json (completed, text) */
  | "complete"
  /** deltas → done marker → result.json (failed, error) */
  | "fail"
  /** deltas then the runner dies: no marker, no result, not alive */
  | "die"
  /** deltas then waits for a cooperative cancel, then done + cancelled result */
  | "cancel"
  /** launchExecution refuses to start the runner at all */
  | "launch-error";

export interface ScriptOpts {
  mode?: ScriptMode;
  /** Number of reasoning deltas before the terminal marker. */
  deltaCount?: number;
  /** Real gap between scripted deltas (ms). */
  deltaDelayMs?: number;
  /** Final result text ("complete" mode). */
  text?: string;
  /** Keep the scripted timeline running through close() — models an E2B
   * sandbox that outlives the OAR process (recovery tests). */
  persistAfterClose?: boolean;
}

export class FakeSandbox implements SandboxPort {
  readonly sandboxId: string;
  /** Every runner log line so far, in append order. */
  log: RunnerLogEvent[] = [];
  /** result.json payload — null until the runner writes it. */
  result: Record<string, unknown> | null = null;
  /** meta.json state. */
  state: "starting" | "running" | "completed" | "failed" | "cancelled" = "starting";
  alive = true;
  closed = false;
  launchCount = 0;
  lastConfig: Record<string, unknown> | null = null;
  pauseCount = 0;
  resumeCount = 0;
  cancelCount = 0;

  private nextI = 1;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    sandboxId: string,
    private readonly script: ScriptOpts = {},
  ) {
    this.sandboxId = sandboxId;
  }

  async deployRunner(): Promise<void> {
    /* instant */
  }

  async launchExecution(execId: string, config: Record<string, unknown>): Promise<LaunchResult> {
    this.launchCount += 1;
    this.lastConfig = config;
    this.state = "running";
    const mode = this.script.mode ?? "complete";
    if (mode === "launch-error") {
      this.alive = false;
      return { started: false, error: "python3: can't open file '/home/user/.onyx/runner.py'" };
    }
    this.runScript(mode);
    return { started: true };
  }

  /** The scripted timeline — real timers, real asynchrony. Mirrors the
   * real runner's protocol: run.started, round.started, deltas, done. */
  private runScript(mode: ScriptMode): void {
    this.append({ type: "run.started", data: { model: "test-model", seed_count: 2 } });
    this.append({ type: "round.started", data: { round: 1, total_rounds: 2 } });
    const deltas = this.script.deltaCount ?? 4;
    const delay = this.script.deltaDelayMs ?? 15;
    for (let i = 1; i <= deltas; i++) {
      this.timers.push(
        setTimeout(() => {
          this.append({ type: "reasoning.delta", data: { text: `thought ${i}` } });
        }, i * delay),
      );
    }
    const afterDeltas = (deltas + 1) * delay;
    if (mode === "complete" || mode === "fail") {
      this.timers.push(
        setTimeout(() => {
          this.append({ type: "response.delta", data: { text: "final " } });
          this.append({ type: "response.delta", data: { text: "answer" } });
          this.append({ type: "done" });
          this.alive = false;
          this.state = mode === "complete" ? "completed" : "failed";
          this.result =
            mode === "complete"
              ? { status: "completed", text: this.script.text ?? "final answer" }
              : { status: "failed", error: "provider exploded" };
        }, afterDeltas),
      );
    } else if (mode === "die") {
      this.timers.push(
        setTimeout(() => {
          // the runner simply dies — no terminal marker, no result
          this.alive = false;
        }, afterDeltas),
      );
    }
    // "cancel": stay alive, wait for cancelExecution()
  }

  private append(ev: Omit<RunnerLogEvent, "i" | "ts">): void {
    this.log.push({ i: this.nextI++, ts: Date.now(), type: ev.type, data: ev.data ?? null });
  }

  async readEvents(_execId: string, after: number): Promise<RunnerLogEvent[]> {
    return this.log.filter((e) => e.i > after).map((e) => ({ ...e }));
  }

  async readMeta(_execId: string): Promise<Record<string, unknown> | null> {
    return { state: this.state, heartbeat_at: Date.now(), stage: this.state };
  }

  async readResult(_execId: string): Promise<Record<string, unknown> | null> {
    return this.result ? { ...this.result } : null;
  }

  async readHistory(_execId: string): Promise<unknown[] | null> {
    return this.result ? [{ role: "assistant", content: this.result.text ?? "" }] : null;
  }

  async isRunnerAlive(_execId: string): Promise<boolean | null> {
    return this.alive;
  }

  async cancelExecution(
    _execId: string,
    _opts?: { force?: boolean },
  ): Promise<{ cooperative: boolean }> {
    this.cancelCount += 1;
    if ((this.script.mode ?? "complete") === "cancel") {
      this.append({ type: "done" });
      this.alive = false;
      this.state = "cancelled";
      this.result = { status: "cancelled" };
    }
    return { cooperative: true };
  }

  async pauseSandbox(): Promise<void> {
    this.pauseCount += 1;
    // Mirrors the real E2B provider on this SDK version: no VM pause API.
    throw new Error("sandbox pause is not supported by the installed @e2b SDK");
  }

  async resumeSandbox(): Promise<void> {
    this.resumeCount += 1;
  }

  close(): void {
    this.closed = true;
    if (this.script.persistAfterClose) return; // the VM keeps running
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.alive = false;
  }
}

/** Provider over a shared sandbox registry — acquire(sandboxId) reconnects
 * to the SAME instance (recovery tests need the sandbox to outlive the
 * engine, exactly like E2B sandboxes outlive an OAR restart). */
export class FakeProvider implements SandboxProvider {
  readonly registry = new Map<string, FakeSandbox>();
  acquireCalls: Array<{ e2bApiKey: string; templateId?: string | null; sandboxId?: string | null }> = [];
  private n = 0;

  constructor(private readonly scriptFor: (sandboxId: string) => ScriptOpts = () => ({})) {}

  acquire(opts: {
    e2bApiKey: string;
    templateId?: string | null;
    sandboxId?: string | null;
  }): Promise<SandboxPort> {
    this.acquireCalls.push({ ...opts });
    const existing = opts.sandboxId ? this.registry.get(opts.sandboxId) : undefined;
    if (existing) return Promise.resolve(existing);
    const sbx = new FakeSandbox(`sbx_${++this.n}`, this.scriptFor(`sbx_${this.n}`));
    this.registry.set(sbx.sandboxId, sbx);
    return Promise.resolve(sbx);
  }
}

/** Poll until pred() holds or the timeout elapses (10ms poll). */
export async function waitFor(
  pred: () => boolean,
  timeoutMs = 5000,
  what = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms: ${what}`);
}
