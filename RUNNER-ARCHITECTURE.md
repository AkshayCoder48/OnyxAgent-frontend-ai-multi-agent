# The Multi-Runner Architecture — Browser & VPS Execution

**The model (one line):** the Runner decides WHERE execution happens —
never WHICH agent capabilities are available.

```
User message → execution router (use-chat doSend)
             ├─ VPS Runner selected + connected → POST /api/runner/jobs
             │    → SSH tunnel → runner daemon on the user's VPS
             │    → durable job + events.jsonl + persistent workspace
             │    → frontend = live SSE VIEWER (reconnect replays from cursor)
             ├─ E2B key present (unchanged)      → detached sandbox lane
             └─ fallback                          → in-browser foreground loop
```

## The two runners

| | Browser Runner (DEFAULT) | VPS Runner |
|---|---|---|
| Where it executes | The active browser session | The user's own Linux VPS |
| Background execution | No — stops when the tab closes | Yes — 24/7, systemd-supervised |
| Setup required | None | SSH credentials (Verify & Connect) |
| Streaming | Real-time, in-page | Real-time via backend-tunneled SSE + replay |
| E2B sandbox | Existing integration unchanged | Untouched; VPS provides the environment |

Both share: providers, model selection, system prompt + ONYX.md, tool
definitions, the planner/todos, conversation context and the workspace
rules. The VPS lane reuses the SAME event vocabulary (`response.delta`,
`reasoning.delta`, `tool.delta`, `tool.started`, `tool.result`,
`todo_event`, …) as the E2B detached runner, so the SAME
`sandboxEventFeeder` mapper renders a VPS turn exactly like a foreground
one — thinking blocks, streamed tool arguments, live text.

## Backend topology (PRD §13 — the modular adapter architecture)

```
/api/runner (status, mode)
/api/runner/connect        → provisioner: SSH auth → host identity → OS →
                             resources → Node runtime → deploy assets →
                             supervision → health → background check
/api/runner/disconnect      → stop runner (data preserved) / remove config
/api/runner/health         → dashboard: connection (masked) + resources + jobs
/api/runner/control        → restart | stop | start | verify
/api/runner/jobs           → create (POST) + list (GET)
/api/runner/jobs/[id]      → status
/api/runner/jobs/[id]/stream?after=N → SSE proxy (replay + live + done)
/api/runner/jobs/[id]/cancel
        │
        ▼ (server-side, per request)
 ssh-manager (ssh2) ── connection-registry (cached Client + tunnels)
        │                 runner-client (Bearer token over 127.0.0.1 tunnel)
        ▼
 ~/.onyx-runner/ on the VPS
   daemon.js         127.0.0.1-only HTTP API, token auth, job registry
   agent-worker.js   the agent loop: OpenAI-compatible streaming + tools
   supervisor.js     crash-restart supervisor (systemd / nohup + cron)
   workspaces/<chatId>/   persistent per-chat workspaces
   jobs/<jobId>/     job.json (state) + events.jsonl (log) +
                     context.jsonl (checkpoint) + result.json
```

**No new orchestration infrastructure** — no Cloudflare Queues, no extra
Render services. The user's VPS IS the persistent execution environment;
the app backend only brokers authenticated SSH-tunneled access.

## The runner daemon (deployed asset)

- **stdlib-only Node ≥ 18** — boots on any clean Linux box the moment Node
  exists; a missing Node is auto-installed into `~/.onyx-runner/node`
  (official tarball, no root, x64 + arm64).
- Binds **127.0.0.1 only**; every request needs the per-install Bearer
  token. The only path in is the backend's SSH tunnel.
- **Daemon owns job state** (`job.json`, atomic writes); **worker owns the
  event log** (`events.jsonl`, append-only, 1-based sequence ids).
- **Crash recovery (§9):** workers checkpoint every completed round into
  `context.jsonl`. On daemon boot, non-terminal jobs with a checkpoint and
  attempts left respawn with `--resume` (the worker replays completed
  rounds — **completed tool calls are never re-run**); a worker that
  survived a daemon crash is re-adopted by pid; the orphan sweep
  transitions pids that vanished. Unrecoverable jobs get an accurate
  failure status — never a silent lie.
- **Queue semantics:** over-capacity dispatches are persisted `queued`
  and spawned as slots free (default cap 3 concurrent).

## Real-time streaming + replay (§7)

- The worker streams provider SSE **incrementally** (text, reasoning and
  tool-call argument deltas forwarded the moment they arrive).
- The browser opens `/api/runner/jobs/[id]/stream?after=<lastSeq>`: the
  runner first **replays every event with `i > after`**, then streams
  live, then sends the terminal `done` marker.
- Disconnects never fail a job. `adoptVpsRun` reconnects from the cursor
  (fast retry for 10 minutes, then a slow 30 s watcher loop) — exactly
  once semantics, no restart-from-scratch, no duplicated tool calls.
- A page reload re-adopts from the durable Dexie row (`detached_runs`
  with `runner: "vps"`) or the localStorage stream ref
  (`onyx-vps-stream:<convId>`); the hydrate-adopt rebuilds the bubble from
  the full event replay.

## Security (§12)

- SSH credentials live **vault-encrypted in the browser's Dexie**
  (`user_settings.extra.vps_ssh_encrypted`) — BYOK, identical trust model
  to the E2B key. The server receives them per call in the `x-vps-auth`
  header, uses them in memory, never persists or logs them, and never
  echoes them back. Only masked hosts + the pinned fingerprint are shown.
- **Host identity validation:** the SSH host-key fingerprint is computed
  on every connect and compared against the pin captured on first
  connect. Mismatch = hard reject. Verification is never disabled.
- Runner communication rides SSH (tunnel + Bearer token); no public ports
  opened on the VPS. Removing the VPS configuration revokes access
  immediately.
- Provider keys reach the VPS exactly like they reach the E2B sandbox
  today (in the 0600 `run.json` job config) and never appear in tool
  outputs, prompts or the event log.

## Runner switching (§11)

- The selection applies to **new jobs only**; switching never interrupts
  an active task. Existing VPS jobs continue independently and stay
  watchable (their Dexie rows + stream refs survive the switch).
- Switching to browser without a VPS connected simply routes normally
  (a toast explains the fallback).

## Where everything lives

| Piece | File |
|---|---|
| Shared types (modes, jobs, events, verify steps) | `src/lib/runner/types.ts` |
| Runner store (mode + connection mirror + job pointers) | `src/stores/runner-store.ts` |
| Client config helpers (vault load/save, BYOK encode) | `src/lib/runner/vps-config.ts` |
| Dispatch + adopt loop + landing | `src/lib/runner/vps-run.ts` |
| settingsService VPS storage (vault-encrypted) | `src/lib/services/index.ts` |
| Send-path branch + reattach effect | `src/hooks/use-chat.ts` |
| SSH manager (connect/exec/sftp/tunnel + fingerprint pinning) | `src/lib/vps/ssh-manager.ts` |
| Connection registry (cached clients + runner env) | `src/lib/vps/connection-registry.ts` |
| Runner HTTP client (token over tunnel) | `src/lib/vps/runner-client.ts` |
| Provisioner (the full Verify & Connect ladder) | `src/lib/vps/provisioner.ts` |
| Runner control (restart/stop/start/verify) | `src/lib/vps/runner-control.ts` |
| Deployed assets (daemon / worker / supervisor / systemd) | `src/lib/vps/runner-daemon.ts`, `runner-worker.ts`, `runner-assets.ts` |
| REST surface | `src/app/api/runner/**` |
| Settings section (cards + connect dialog + dashboard) | `src/components/settings/section-runner.tsx` |
| Chat runner indicator | `src/components/chat/runner-indicator.tsx` |
| Tests (unit + REAL daemon/worker integration) | `src/lib/runner/runner.test.ts` |
| Local end-to-end smoke harness | `scripts/smoke-vps-runner.cjs` |

## Proof

- `src/lib/runner/runner.test.ts` — 15 checks: pure helpers, the REAL
  daemon + worker booted against a mock OpenAI-compatible gateway (full
  event vocabulary over SSE, cursor replay tail, persistent workspace tool
  execution, cancellation with data preserved, resource stats).
- `scripts/smoke-vps-runner.cjs` — 19-check standalone harness (same
  machinery, plus second-job workspace reuse + the daemon auth gate).
- Existing E2B/browser lanes untouched: full vitest suite green.

**Honest limits:** the SSH provisioning path (provisioner + systemd
ladder) cannot round-trip from this build environment without a real VPS;
it is covered by the same seam as the E2B lane's live tests (env-gated
live checks) and the tunnel/daemon path IS covered by the integration
tests above. E2B remains fully functional alongside the new lane.
