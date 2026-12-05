# The Background Execution Architecture — non-streaming, isolated, collision-proof

**The model (one line):** the frontend is only an observer; E2B does the work;
the backend owns the lifecycle.

```
User message → exec_create (durable record FIRST, full association tuple)
             → fire-and-forget ack {executionId, status}
             → detached runner process inside the E2B sandbox (the worker)
             → tools / subagents / provider calls, all in-sandbox
             → result + events + history persisted durably in the exec dir
             → the frontend POLLS exec_get ("Onyx is working…") and lands
               the result only after durable persistence
```

## What this rebuild changed (over the Task 41–42 engine)

**1. Non-streaming background lane (the core change).** Background
executions no longer stream anything to the frontend — no SSE bridge, no
token deltas, no partial responses, no streaming-dependent lifecycle.
`adoptDetachedRun` opens an event stream ONLY when a caller passes `onEvent`
(the legacy/scheduled consumers); the chat lane never does. Its whole job
now is: poll the durable record (`exec_get`, 4s) → show the stable
**"Onyx is working…"** indicator (+ current tool/round) → land the
durably-persisted result at terminal. Refresh/close/navigate at any time;
the poll is an observer, never the mechanism. The foreground loop (no-key
fallback) keeps its streaming — a separate execution mode.

**2. Pause/Resume (the send button's state).** Running → the primary button
is **Pause** (freezes the whole sandbox VM mid-flight — E2B pause preserves
full state indefinitely; nothing is cancelled), with the **Stop** square
beside it (the explicit cancel, cooperative, preserved rounds). Paused →
**Resume** (any connect auto-resumes; the window re-arms). While paused the
poll **sleeps without probing** — a paused sandbox must not be auto-resumed
by any connect, and a frozen runner is not a dead runner (no dead-streak
evidence accumulates).

**3. See Raw + task preview.** Every completed (or active) background
execution exposes its ACTUALLY RECORDED operations — AI provider requests
(endpoint, model, wire mode, HTTP status, duration) and tool executions
(name, args, result, duration, success) — grouped from the exec's
append-only event log by `exec_operations`, secrets masked at the
boundary. Nothing is fabricated; operations without HTTP detail surface
their real metadata. The landed message carries an `exec_summary`
(duration, rounds, tools, file artifacts) rendered as a compact card —
purely conversational turns render no card.

**4. Queue semantics (the sandbox-resident worker model).** The same
in-sandbox daemon that drives scheduled occurrences now monitors CHAT
executions every pass:
- **Crash recovery** — stale heartbeat + dead pid → bounded CHECKPOINT
  retry: the respawn is seeded from the execution's own `history.json`
  (completed rounds + tool results; nothing user-visible re-runs), then
  dead-letter (`runner_crash`) past max attempts. Never a blind restart.
- **Execution timeout** (`ONYX_EXEC_TIMEOUT_MS`, default 6h) → cooperative
  cancel, forced dead-letter if ignored.
- **Stuck/deadlock detection** (`ONYX_EXEC_STUCK_MS`, default 45min of no
  event progress while alive) → cooperative cancel, forced dead-letter.
- **Concurrency caps** — per-user (`…CAP_PER_USER`, 3) + global
  (`…CAP_GLOBAL`, 6): over-cap dispatches are persisted as `queued` and
  spawned by the daemon as slots free (dispatch still returns instantly).
- **Duplicate dispatch** — non-terminal meta + live process → idempotent
  no-op; the monitor never double-spawns a live exec.

**5. Isolation.** Every exec record carries the full association tuple
(`user_id + conversation_id + message_id + exec_id + sandbox_id`), written
durably BEFORE dispatch; state lives in per-exec dirs under
`.onyx/exec/<exec_id>/`; the config is an immutable snapshot (run.json);
sandbox kills are guarded (rotation skips live processes, pause refuses
runner/daemon sandboxes).

**6. REST surface.** `POST /api/executions` (create, fire-and-forget ack),
`GET /api/executions/:id` (status), `…/result`, `…/operations`,
`POST …/cancel|pause|resume`, `GET /api/executions?conversationId=` —
thin delegations to the same controller the primary `/api/sandbox`
actions use. Normal request/response only; polling observes, never drives.

## Proof

- `scripts/stress-exec-engine.py` — the REAL extracted runner + daemon
  monitor, 19 checks: 50 simultaneous executions across 10 users (all
  complete, **zero cross-conversation leakage** over 50×49 checks), caps
  never exceeded, duplicate dispatch never double-spawns, a killed worker
  **recovers from its checkpoint and completes**, dead-letter with reasons,
  stuck + timeout paths, provider timeouts classified, 2MB artifacts.
- `src/lib/e2b/exec-operations.test.ts` — See-Raw grouping + boundary
  redaction + the pause-model pins (no probe while paused; pause is never
  cancel).
- `src/lib/agent/execution-independence.test.tsx` — the §10/§15
  interruption matrix (11 tests) re-pinned to the non-streaming lane.
- `scripts/verify-runner-v8.py` + `verify-sched-engine.py` — the runner +
  scheduler behavioral harnesses (including the zero-client row).
- 1197/1197 vitest, both engine harnesses ALL PASSED, `next build` exit 0.

**Honest limits:** the stress suite drives the real engine against a local
mock gateway, not a live E2B round-trip (impossible from this build
environment); the E2B-side seam (pause/resume semantics, 24h window
behavior) is covered by the SDK's documented persistency model + the
guarded action layer.
