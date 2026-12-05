# Execution Independence — the trace + the guarantees

**The rule (the PRD):** the frontend must NEVER control, own, or determine the
lifetime of an E2B execution. The browser is a *viewer*; the execution is a
detached OS process living inside the E2B sandbox with its own durable state.
This document is the §10 trace (performed before any code change), the fixes
that trace produced, and the regression matrix that proves each row.

---

## §10 — the cancellation-chain trace (with the answers)

**1. What starts the agent execution?**
The browser's send path calls `POST /api/sandbox {action: "exec_create"}` with
a per-execution id (`x_<nanoid>`, generated client-side before dispatch). The
route resolves/creates the sandbox, then `execCreate` **launches the headless
runner as a detached process inside the sandbox** (`setsid` via
`buildDetachedSpawnCommand` — log to file, never request-tied) and arms the
24h sandbox window. The route then **returns**. (Legacy pre-upgrade rows use
the old `agent_start` lane — same detached-spawn ownership.)

**2. Which process owns the execution?**
The **E2B sandbox**. The runner is a detached Python process writing its own
durable state under `/home/user/.onyx/exec/<exec_id>/` (meta with 10s
heartbeat, append-only `events.jsonl` with stable ids, `history.json`,
`result.json`). No in-memory promise, no request-scoped task, no serverless
function lifetime is involved. The serverless route is a stateless launcher
and query proxy.

**3. Which AbortSignal reaches the agent runtime?**
**None, for any sandbox execution.** The only AbortSignal wired into an agent
turn is the foreground hub's explicit-stop controller
(`execution-hub.ts → signal: r.abortController.signal`), and it fires ONLY on
`stopExecution` — the explicit Stop button — on the no-key foreground fallback
lane. No fetch abort, no SSE teardown, no unmount, no navigation, no
visibility change ever constructs or triggers it. (PRD's naming: that signal
is the *executionAbortSignal*; the viewer's stream has no signal at all —
closing it is a no-op for the execution.)

**4. What happens when the HTTP response closes?**
Nothing. `exec_create` returns after the spawn; the spawn is fire-and-forget
(verified: the route never awaits the runner). A request that dies mid-flight
leaves an already-launched (or idempotently re-launchable) execution.

**5. What happens when SSE closes?**
The stream route's GET loop exits (`req.signal.aborted` or the lifetime cap)
and calls `controller.close()` — **that is the entire cleanup** (pinned by
test: the GET handler contains no `.kill()`, no `execCancel`, no pause). On
the client, the fetch-SSE bridge just stops viewing; the adoption watchdog
keeps polling independently. The runner never knows the viewer left.

**6. Who destroys the E2B sandbox?**
Only: (a) **rotation** — guarded by `isBlockingProcess` (ANY live process —
runner or daemon — blocks it; even an unprobeable sandbox is skipped
fail-safe); (b) **cache-pressure eviction** — kills only >20h-stale
sandboxes, fresh ones are merely dropped from cache (reconnect by id); (c)
the **explicit `pause` action** — double-guarded: it pgreps for the runner
AND the scheduler daemon and refuses to pause either (a paused-with-run
sandbox also auto-resumes on the next connect, so even a missed guard
degrades to a delay, not a loss).

**7. Whether worker tasks are tied to request promises?**
No. See 2 — the worker is an OS process in the sandbox. Scheduled
occurrences are driven by the in-sandbox daemon (`sched_daemon.py`, flock
atomic claiming + deterministic occurrence ids — duplicate triggers can
never double-fire), re-armed by the app-open heartbeat and (server-key
deployments) the external `?tick=1` cron.

**8. Whether any frontend cleanup triggers server-side cancellation?**
Exactly one path, and it is explicit: the **Stop button** →
`stopDetachedRun` → `exec_cancel` (cooperative — completed rounds
preserved). No `useEffect` cleanup, no pagehide/beforeunload handler, no
navigation handler, no stream teardown touches it. The pagehide handler only
*pauses* sandboxes — and skips every sandbox hosting a live runner or an
armed scheduler (`frontendProtectedSandboxIds()`).

---

## The fixes this trace produced

**A. Detached is now the only keyed path (the big one).** The send fork used
to default to the in-browser loop — a page refresh killed a keyed user's
run. Now: **with an E2B key, every turn is a detached sandbox execution**
(`use-chat.ts` send fork). The in-browser loop survives only as the no-key
fallback (there is no sandbox to survive into without a key). The
"Background runs" toggle is retired — its OFF state *was* the bug.

**B. Scheduled executions no longer freeze on app close.** The pagehide
auto-pause used to pause any sandbox without a *live runner* — including
sandboxes hosting only the **scheduler daemon**, silently stopping scheduled
firing until the next app open. Now: `onyx-sched-active:<id>` flags
(mirroring the detached-run flags, unload-safe localStorage) mark
daemon-armed sandboxes; the pagehide skip set is the union
(`frontendProtectedSandboxIds()`), and the server-side `pause` action
additionally pgreps for `sched_daemon.py` and refuses (second line of
defense). The service keeps the flag in step with reality (armed while
tasks exist, cleared when none remain).

**C. Stop Viewing vs Cancel Execution.** The Stop button remains the
explicit **Cancel Execution** (cooperative, preserved rounds). A new
**Disconnect/Reconnect** strip (above the composer while a detached run is
in flight) is the viewer-only control: Disconnect breaks ONLY the viewer
loop (the run keeps executing; the bubble says so), Reconnect re-adopts and
replays from the event cursor. Mute is session-scoped — a reload restores
viewing — and any new send is an implicit Reconnect.

---

## §9 — the regression matrix, and where each row is proven

| Row | Evidence |
|---|---|
| Click Stop Viewing → execution continues | `execution-independence.test.tsx` unit (mute is store-only; no client call) + the live loop's mute-only `isCancelled` pin |
| Abort SSE request → execution continues | GET-handler pin (no kill/cancel/pause in the SSE route) + the fetch-bridge closer test (`detached-run-exec-lane.test.tsx`) |
| Refresh page → execution continues | `verify-runner-v8.py` **zero-client row** (the run completes with no viewer ever connected) + the detached-spawn pin |
| Refresh repeatedly → execution continues, no duplicates | reattach-pin (the reattach path imports no spawn) + the `executionHub.getFor` guard pin |
| Navigate to another chat → execution continues | live loop's mute-only cancel pin + reattach's hub-owned-cancel pin + hub records are module-scope (unmount-proof) |
| Close browser / close mobile app → execution continues | zero-client harness row + pagehide skip-set unit + the server pause guard (RUNNER+DAEMON probe) |
| Lose internet → execution continues | zero-client harness row (the runner talks to the gateway itself, from inside the sandbox) |
| Reconnect internet → stream resumes | `detached-run-exec-lane.test.tsx`: the bridge reopens on the backoff ladder with `after=<lastId>` cursor replay |
| Unmount chat component → execution continues | same pins as navigation (module-scope hub; no closure-flag cancellation) |
| Re-render chat component → no duplicate execution | `executionHub.getFor(turnId)` guard + `adoptStreamingMessage` (the bubble is claimed, not duplicated) |
| HTTP request timeout → execution continues | fire-and-forget spawn pin (`buildDetachedSpawnCommand`) + the stream lifetime cap closes the VIEW only |
| E2B stream disconnect → execution recovers | the GET loop's poll-failure backoff + the client bridge's reopen (both pinned/tested) |
| Worker restart → execution recovers | durable per-exec dirs + meta heartbeat; queries are non-creating (`exec_get` pin) and any instance reconnects by sandbox id |
| Server restart → execution recovers where checkpoint recovery permits | the sandbox IS the worker; rotation skips live processes (fail-safe); the serverless layer holds no execution state |
| Explicit Cancel Execution → execution stops | `verify-runner-v8.py` cooperative-cancel row (state=cancelled, round 1's tool preserved, round 2 never ran) + the `execCancel` branch pin |
| Long-running tool calls | harness: cancel-before-dispatch preserves completed rounds; the runner's round/tool/stream-chunk checks |
| Subagent execution | subagents execute via the runner's in-sandbox tools (same process, same guarantees); no fetch-tied abort exists in the lane |

**Live-environment note (honest):** these verifications drive the REAL
extracted runner (`scripts/verify-runner-v8.py` — the actual
`headless_runner.py` against a local mock gateway) and the real client
modules. They do not include a live E2B round-trip, which this build
environment cannot perform; the seam those tests don't cover (the E2B SDK's
own sandbox lifetime behavior) is exactly the seam the 24h
pause-on-timeout + auto-resume design accounts for.
