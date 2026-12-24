// @vitest-environment jsdom
/**
 * EXECUTION INDEPENDENCE (the background-interruption PRD §9) — the
 * mandatory regression matrix, one test per row. The architectural rule
 * under test: THE FRONTEND NEVER OWNS AN EXECUTION. Every execution runs as
 * a detached OS process inside the E2B sandbox with its own durable state;
 * the browser is only a viewer. These tests pin that invariant at every
 * seam where a frontend lifecycle event could sneak a cancellation in.
 *
 * Three layers of evidence:
 *   · UNIT (real modules, jsdom localStorage): the viewer-mute store is
 *     store-only; the pagehide no-touch set unions runner + scheduler
 *     flags.
 *   · SOURCE PINS (the architecture's load-bearing walls): no AbortSignal
 *     reaches the sandbox runtime; the SSE route's GET handler can never
 *     kill or cancel; the reattach path can never spawn; the pause guard
 *     probes runner + daemon; exec_create's spawn is fire-and-forget.
 *   · LIVE BEHAVIOR (Python): scripts/verify-runner-v8.py drives the REAL
 *     extracted runner against a mock gateway — isolation, cooperative
 *     cancel, failure classification, and the ZERO-CLIENT row (the run
 *     completes with no viewer ever connected).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  markSchedActive,
  clearSchedActive,
  markDetachedActive,
  frontendProtectedSandboxIds,
} from "./detached-active";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const USE_CHAT = read("src/hooks/use-chat.ts");
const RUNNER = read("src/lib/e2b/headless-agent.ts");
const ROUTE = read("src/app/api/e2b/sandbox/route.ts");
const EXEC_CONTROLLER = read("src/lib/e2b/exec-controller.ts");
const LIFECYCLE = read("src/lib/e2b/lifecycle-client.ts");
const EXECUTION_HUB = read("src/lib/agent/execution-hub.ts");
const DETACHED_RUN = read("src/lib/agent/detached-run.ts");

beforeEach(() => {
  window.localStorage.clear();
});

// ── UNIT: the pagehide no-touch set ────────────────────────────────────────

describe("§9 unit — no-touch flags", () => {
  it("the pagehide no-touch set unions live runners AND armed schedulers", () => {
    expect(frontendProtectedSandboxIds().size).toBe(0);
    markDetachedActive("sbx_runner");
    markSchedActive("sbx_sched");
    const skip = frontendProtectedSandboxIds();
    expect(skip.has("sbx_runner")).toBe(true);
    expect(skip.has("sbx_sched")).toBe(true);
    expect(skip.size).toBe(2);
    clearSchedActive("sbx_sched");
    expect(frontendProtectedSandboxIds().has("sbx_sched")).toBe(false);
  });
});

// ── SOURCE PINS: the architecture's load-bearing walls ─────────────────────

describe("live placeholder + refresh protection (the 'response not showing' fix)", () => {
  it("the detached placeholder bubble is EMPTY — never the 'response will stream here' filler text", () => {
    expect(USE_CHAT).not.toContain("will stream here");
    expect(USE_CHAT).not.toContain("Onyx is working —");
  });

  it("the live path CLAIMS the placeholder row (the reattach pattern) BEFORE the first generation event", () => {
    // MODERNIZED (a8ae50b): the placeholder bubble is created BEFORE dispatch
    // (the INSTANT WORKING STATE) and claimed via adoptStreamingMessage — the
    // claim still precedes the first model_request_start event.
    const liveStart = USE_CHAT.indexOf("// INSTANT WORKING STATE");
    expect(liveStart).toBeGreaterThan(-1);
    const handleAt = USE_CHAT.indexOf('type: "model_request_start"', liveStart);
    const adoptAt = USE_CHAT.indexOf("adoptStreamingMessage(bubbleId", liveStart);
    expect(adoptAt, "the placeholder row is adopted in the live lane").toBeGreaterThan(-1);
    // The claim happens BEFORE the model_request_start handle so the
    // generation reuses the claimed row — no orphaned second bubble.
    expect(handleAt).toBeGreaterThan(-1);
    expect(adoptAt).toBeLessThan(handleAt);
  });

  it("refreshConversationRows NEVER clobbers a live streaming row with its stale Dexie checkpoint", () => {
    // The merge now lives in chat-row-refresh.ts (mergeRefreshedRows) so the
    // protection rule is unit-testable — refreshConversationRows must wire
    // it in, and the protection must remain CONDITIONAL on the DB row still
    // streaming (a SETTLED row is canonical and always wins — the
    // overnight-revert fix; see overnight-recovery.test.ts).
    const fnStart = USE_CHAT.indexOf("async function refreshConversationRows");
    expect(fnStart).toBeGreaterThan(-1);
    const fn = USE_CHAT.slice(fnStart, USE_CHAT.indexOf("/** Rewrite ONE message row", fnStart));
    expect(fn).toContain("LIVE-TIMELINE PROTECTION");
    expect(fn).toContain("mergeRefreshedRows({");
    const merge = read("src/lib/agent/chat-row-refresh.ts");
    expect(merge).toMatch(/m\.isStreaming && \(m\.parts\?\.length \?\? 0\) > 0/);
    // The protection only applies while the DB row is STILL streaming.
    expect(merge).toContain("args.dbStillStreaming.has(mapped.id)");
    // A live row whose Dexie checkpoint has not landed yet is kept visible.
    expect(merge).toContain("!presentIds.has(m.id)");
  });

  it("the adoption poll fetches fast (2s cadence, sub-second first poll)", () => {
    const detached = read("src/lib/agent/detached-run.ts");
    expect(detached).toContain("const ADOPT_POLL_MS = 2000;");
    // The first poll was tightened 750ms → 150ms (the instant-adoption pass).
    expect(detached).toContain("const ADOPT_FIRST_POLL_MS = 150;");
  });
});

describe("§9 matrix — every interruption row, pinned", () => {
  it("Abort SSE request / HTTP request timeout / E2B stream disconnect → execution continues: the SSE route's GET handler contains NO kill, cancel or pause — a closed stream is a closed viewer, nothing more", () => {
    const getStart = ROUTE.indexOf("export async function GET");
    const postStart = ROUTE.indexOf("export async function POST");
    const getBody = ROUTE.slice(getStart, postStart);
    expect(getStart).toBeGreaterThan(-1);
    expect(getBody).not.toContain(".kill(");
    expect(getBody).not.toContain("execCancel");
    expect(getBody).not.toContain('case "pause"');
    // The loop exits on client abort / lifetime cap → controller.close() only.
    expect(getBody).toMatch(/req\.signal\.aborted/);
    expect(getBody).toContain("controller.close()");
  });

  it("Refresh page (repeatedly) → execution continues + NO duplicate execution: the reattach path can only ADOPT — it imports no spawn, and the hub guard re-subscribes", () => {
    // The reattach effect's detached imports: read/adopt only.
    expect(USE_CHAT).toMatch(
      /const \{ getDetachedRunForConversation, adoptDetachedRun, readStreamRef \}/,
    );
    const reattach = USE_CHAT.slice(USE_CHAT.indexOf("DETACHED-RUN REATTACH"));
    expect(reattach).not.toContain("startDetachedRun");
    expect(reattach).not.toContain("execCreate");
    // The one-execution guard: a re-render re-subscribes, never re-spawns.
    expect(USE_CHAT).toContain("if (executionHub.getFor(turnId)) return;");
  });

  it("Unmount / re-render chat component → execution continues: nothing in the chat hooks can break the poll loop — no mute flag, no closure flag, only the hub's explicit stop on the reattach path", () => {
    // The live send path: the poll loop has NO cancellation at all —
    // the execution is owned by the sandbox, the viewer only observes.
    expect(USE_CHAT).toMatch(/isCancelled: \(\) => false,/);
    // No viewer-mute lane exists anywhere (retired with the streaming lane).
    expect(USE_CHAT).not.toContain("viewerMuted");
    // The reattach path: hub-owned cancellation (explicit Stop), not the
    // effect closure's `cancelled` flag.
    expect(USE_CHAT).toMatch(
      /isCancelled: \(\) =>\s*\n\s*executionHub\.getSummary\(execution\.id\)\?\.status === "stopped",/,
    );
    // Hub records live OUTSIDE React (module scope) — unmounting the
    // component cannot dispose them.
    expect(EXECUTION_HUBE_RECORDS_ARE_MODULE_SCOPE(EXECUTION_HUB)).toBe(true);
  });

  it("V2 REAL-TIME background lane: every detached turn streams through the SAME processor the fg loop uses (live + reattach both feed onEvent), while the poll+land watchdog stays the source of truth", () => {
    // The engine: an onEvent consumer opens the SSE bridge (the chat lane
    // always asks now); without one it stays a pure poll + land engine
    // (legacy/scheduled lanes) — the execution never depends on the view.
    const DETACHED = DETACHED_RUN;
    expect(DETACHED).toContain("const closeStream = input.onEvent");
    expect(DETACHED).toMatch(/closeStream\?\.\(\)/);
    // The LIVE path: the runner's events feed the processor through the
    // shared mapper — reasoning blocks, tool cards and text render in the
    // normal streaming UI (never a status-line bubble).
    expect(USE_CHAT).toContain("sandboxEventFeeder");
    const liveStart = USE_CHAT.indexOf("REAL-TIME EVENT BRIDGE");
    expect(liveStart).toBeGreaterThan(-1);
    const liveCall = USE_CHAT.slice(liveStart, USE_CHAT.indexOf("executionHub.finishExecution", liveStart));
    expect(liveCall).toMatch(/const feed = sandboxEventFeeder/);
    // The live onEvent feeds the processor AND dispatches browser_tool_call
    // events to the bridge executor (bridged registry tools — ask_user,
    // memories, subagents — run in this tab while the runner polls).
    expect(liveCall).toMatch(/feed\(ev\);\s*\n\s*dispatchBridgeCall\(ev\);/);
    // The live poll NEVER writes streamed content into the bubble — the
    // processor owns the timeline; the poll is only the terminal watchdog.
    expect(liveCall).not.toContain("writeBubbleStatus");
    // The REATTACH path: the checkpointed bubble is CLAIMED for the replay
    // and the same feeder rebuilds the full timeline into it, then continues
    // live — the frontend never visually distinguishes the two paths.
    const adoptStart = USE_CHAT.indexOf("── 1) DETACHED-RUN REATTACH — a sandbox run is still in flight.");
    expect(adoptStart).toBeGreaterThan(-1);
    const adoptLane = USE_CHAT.slice(adoptStart, USE_CHAT.indexOf("if (!result.cancelled)", adoptStart));
    expect(adoptLane).toMatch(/adoptStreamingMessage/);
    // The reattach onEvent feeds the processor AND dispatches bridge
    // calls (a bridged ask_user asked before the refresh replays here —
    // the card re-renders, the same run resumes with the answer).
    expect(adoptLane).toMatch(/feed\(ev\);\s*\n\s*bridgeDispatch\(ev\);/);
  });

  it("Close browser / close mobile app / lose internet → execution continues: the execution is a detached OS process in the sandbox; the runner needs no viewer (zero-client harness row) and rotation NEVER kills a live/scheduled sandbox", () => {
    // MODERNIZED (af381b0 stability PRD + b36ced1): the pause machinery
    // (pagehide auto-pause, exec_pause/exec_resume, the server-side pause
    // guard) was REMOVED — a paused sandbox was a frozen second filesystem
    // that silently resurrected. The runner/scheduler protection now lives
    // in the ROTATION live-process guard: rotation probes the runner
    // process, the exec meta states and the crontab, and skips on ANY hit.
    // Hidden tabs only extend windows for protected sandboxes (lifecycle).
    expect(LIFECYCLE).toContain("frontendProtectedSandboxIds()");
    expect(ROUTE).toContain('pgrep -f "${RUNNER_PGREP_PATTERN}"');
    expect(ROUTE).toContain("crontab -l 2>/dev/null | grep -q '/home/user' && echo CRON");
    // V2 CONTINUATION: a probe that cannot run must NEVER fall through to
    // rotating (destroying state on unknown liveness — the "progress shows
    // but never continues" failure class) — it fail-safe skips.
    expect(ROUTE).toContain("rotation SKIPPED — background-work probe unavailable");
    // V2 CONTINUATION: the exec lane (per-exec dirs) is probed via its OWN
    // meta records for live states.
    expect(ROUTE).toContain('/home/user/.onyx/exec/*/meta.json');
    // Rotation can never kill a sandbox with ANY live process.
    expect(ROUTE).toMatch(/rotation SKIPPED — \$\{blocking\.length\} live process/);
  });

  it("V2 continuation — the runner itself can never hang forever: every tool dispatch runs under a hard deadline and a stall watchdog lands an honest failure", () => {
    // Bounded dispatch: the handler runs in a pool under a deadline — a
    // hung tool returns an honest timeout result; the loop continues
    // (verify-runner-v8.py row 5 proves it against the real Python).
    expect(RUNNER).toContain("TOOL_DISPATCH_POOL = concurrent.futures.ThreadPoolExecutor");
    expect(RUNNER).toContain(".result(timeout=deadline)");
    expect(RUNNER).toContain('"error: tool timed out after %ds"');
    // The stall watchdog: heartbeat freshness proves the PROCESS, not the
    // RUN — a main thread hung with a beating heartbeat gets an honest
    // failed(stalled) landing + process exit (row 6 proves it live).
    expect(RUNNER).toContain("RUN_STALL_LIMIT_SECONDS");
    expect(RUNNER).toContain('error_code="stalled"');
    expect(RUNNER).toMatch(/os\._exit\(3\)/);
    // The progress marker rides meta/status so the client can tell a
    // progressing run from a zombie.
    expect(RUNNER).toContain('"last_progress_at": _progress_ms()');
    // CLIENT SECOND LINE: the adoption loop lands an honest failure after
    // sustained no-progress polling while the run still claims running.
    expect(DETACHED_RUN).toContain("createStallDetector(ADOPT_STALL_GRACE_MS)");
    expect(DETACHED_RUN).toContain("stopped making progress");
  });

  it("the E2B lifecycle is owned by execution state, not connection state: rotation skips live processes (fail-safe) and cache eviction only kills >20h-stale sandboxes", () => {
    expect(ROUTE).toContain("STALE_SANDBOX_KILL_AGE_MS");
    expect(ROUTE).toMatch(/rotation SKIPPED — live-process guard unavailable/);
  });

  it("Worker restart / server restart → execution recovers: the durable state lives INSIDE the sandbox (per-exec dirs + heartbeats), the serverless layer is stateless, and queries are non-creating", () => {
    // exec_get never mints a sandbox; any instance reconnects by sandbox id.
    expect(ROUTE).toContain("// NON-CREATING: an execution query must never mint a sandbox.");
    // The runner heartbeats meta (liveness evidence for any new instance).
    expect(EXEC_CONTROLLER).toContain("heartbeat");
    // Spawn is fire-and-forget: the HTTP request never owns the process.
    expect(EXEC_CONTROLLER).toContain("buildDetachedSpawnCommand");
  });

  it("Explicit Cancel Execution → execution stops (the ONLY thing that stops it): Stop routes to the cooperative controller cancel — completed rounds preserved", () => {
    expect(DETACHED_RUN).toMatch(/await client\.execCancel\(currentRow\.exec_id\)/);
    expect(DETACHED_RUN).toContain("await client.agentStop();"); // legacy rows
  });

  it("no AbortSignal ever reaches the sandbox runtime: the only signal wired into an agent turn is the foreground hub's explicit-stop controller (no-key fallback lane)", () => {
    // The hub is the ONLY place a signal is built, and it is abort-on-stop
    // only (the explicit Stop button) — never a fetch/stream/unmount abort.
    expect(EXECUTION_HUB).toContain("signal: r.abortController.signal,");
    expect(EXECUTION_HUB).toContain("stopExecution(executionId: string)"); // explicit
    // The detached lane passes NO signal into any sandbox call.
    expect(DETACHED_RUN).not.toMatch(/execCreate\([^)]*signal/);
  });

  it("long-running tools + subagents: tool dispatch is guarded by the cooperative-cancel check and completed rounds are preserved (harness-verified behavior)", () => {
    // The runner's tool dispatch + round-start checks + preservation are
    // behaviorally verified in scripts/verify-runner-v8.py (the cooperative
    // cancel row: round 1's tool result preserved, round 2 never ran).
    // Pin the client side never cancels on stream death mid-tool.
    expect(USE_CHAT).not.toMatch(/onEvent[\s\S]{0,200}stopDetachedRun/);
  });
});

/** A named lane region of use-chat (between its marker comment and the
 *  finishExecution that ends it) must not pass onEvent anywhere. */

/** The hub's records map is module-level (survives every unmount/remount). */
function EXECUTION_HUBE_RECORDS_ARE_MODULE_SCOPE(src: string): boolean {
  return /^const records = new Map/m.test(src) || /const records = new Map</.test(src.split("\n").slice(0, 120).join("\n"));
}
