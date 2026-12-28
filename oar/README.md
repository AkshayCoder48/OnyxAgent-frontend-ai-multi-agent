# Onyx Agent Runtime (OAR)

**Your own execution server.** Run it on your Android phone (Termux), a
Linux box, or any always-on computer; paste its URL + token into Onyx
(*Settings → Security & privacy → Onyx Agent Runtime*); and your browser becomes a
live viewer of the agent **running on your device** — closing the tab,
refreshing, or suspending the page never stops a job.

OAR is an **optional** second execution architecture. The existing Onyx
execution lane is untouched, remains the default, and works with OAR
uninstalled. Neither architecture depends on the other.

```
   ONYX WEB UI (Vercel, HTTPS)          YOUR DEVICE (phone / PC / server)
   ─────────────────────────          ──────────────────────────────────
   browser ── POST /oar/jobs ────────▶  OAR  ──▶ E2B sandbox (runner + tools)
   browser ◀─ SSE live events ────────  OAR  ◀── events.jsonl tail (real-time)
                                        └──▶ AI provider (from the sandbox)
```

## Quick start

**Build once, run anywhere.** `dist/oar.mjs` is a single self-contained
bundle (the runner source is inlined) — the target device needs ONLY
Node.js. The build step must run inside this repo's checkout (the bundle
inlines `src/lib/e2b/headless-agent.ts` — the single-copy runner source):

```bash
# in the repo checkout (your PC):
cd oar && bash server --build

# copy the oar/ folder to the device — then ON THE DEVICE:
bash server                     # starts the runtime (Node ≥ 22.5 only)
```

On Android: install [Termux](https://termux.dev), `pkg install nodejs`,
copy the `oar/` folder over (with `dist/` built), and run `bash server`.

The server prints its reachable URLs and an auth token:

```
Reachable at:
  http://localhost:8787
  http://192.168.1.5:8787        ← your LAN IP
  Auth token (paste into Onyx → Settings → Onyx Agent Runtime):
  d931Zu4jcKLVADzyR_Czy4oT7pDvhCup
```

**In Onyx (web app):** Settings → Security & privacy → *Onyx Agent Runtime (OAR)* →

1. paste the URL and the token,
2. **Test Connection** (verifies reachability AND the token),
3. select the **OAR** execution architecture.

New turns now run on your device. Switch back to **Existing** at any
time — running jobs stay on the architecture they started with.

## What OAR actually is

OAR does not re-implement the agent. It **orchestrates the exact same
engine the existing lane uses**:

- **One runner.** The in-sandbox agent (`headless_runner.py`, imported
  from `src/lib/e2b/headless-agent.ts` — a single source of truth in this
  repo) does the provider streaming, tool parsing, tool execution,
  ONYX.md/skills initialization, workspace persistence and HF snapshots.
  OAR deploys it into the sandbox and speaks its existing file protocol
  (`run.json`, `events.jsonl`, `meta.json`, `history.json`, `result.json`).
- **One sandbox.** The app hands OAR its shared sandbox id with each job;
  OAR connects to it instead of creating a second sandbox. (If the app
  has none yet, OAR creates one and reports it back — the app binds to
  it.)
- **One event vocabulary.** OAR tails the runner's append-only
  `events.jsonl` and wraps each entry as a structured `OAREvent` with
  the original type preserved (`__runnerType`) — the frontend feeds the
  unwrapped events through its EXISTING mapper, so the chat UI, tool
  timeline and reasoning panels render identically in both modes.

What OAR adds is the **runtime server** around that engine:

| Component | What it does |
|---|---|
| `server/` | Fastify HTTP + SSE + auth (bearer for the local-proxy model, HMAC for server-to-server), CORS + Private Network Access preflight, TLS option |
| `orchestrator/` | Job lifecycle FSM (CREATED→QUEUED→RUNNING→…), idempotency (duplicate submissions return the original job), bounded concurrency, session↔sandbox binding, subagent child jobs |
| `streaming/` | Event store: per-job monotonic sequences, **persist before broadcast**, SSE with `Last-Event-ID` replay (`?after=`), live subscriptions |
| `bridge/` | E2B provider (create/connect + runner deploy + launch + tail) behind a `SandboxPort` interface |
| `persistence/` | Embedded SQLite (`node:sqlite`) — jobs, sessions, events, one file under `oar-data/` |

### Background independence (the point)

The execution loop lives in the OAR process, not in any browser
connection: a job with **zero connected viewers runs to completion
exactly the same** (pinned by test). Refresh/reconnect replays the exact
missing event tail from the persisted log — ordered, deduplicated — and
never creates a second job. A viewer closing is a no-op for the run.

### Recovery

On restart, OAR re-attaches to non-terminal jobs: it reconnects to the
sandbox by id, resumes the event tail from the persisted **runner**
cursor, and reads only the sandbox's own persisted state — a job that
finished while OAR was down lands with its real outcome; one whose
runner died is reported FAILED, never fake-completed. The sandbox
itself keeps running through an OAR restart (the runner is a detached
process inside it), so completed work is not lost.

## API (all prefixed `/oar`)

```
GET  /oar/health                 public — version + platform + uptime
GET  /oar/stats                  monitoring (auth)
POST /oar/jobs                   create (idempotent) job (auth)
GET  /oar/jobs/:jobId            status + lastSequence (auth/viewer token)
GET  /oar/jobs/:jobId/events     SSE (viewer token or bearer)
POST /oar/jobs/:jobId/cancel     cooperative cancel (auth)
POST /oar/jobs/:jobId/pause      pause (auth)
POST /oar/jobs/:jobId/resume     resume (auth)
POST /oar/subagents              spawn a child job (auth)
GET  /oar/sessions/:sessionId    session + its jobs (auth)
```

Auth accepts either an `Authorization: Bearer <token>` header (the local
proxy model) or an HMAC-SHA256 signature over method+path+body+timestamp
(`X-Oar-Timestamp` / `X-Oar-Signature`) for server-to-server
deployments. A job id alone authorizes **nothing**: browser SSE uses a
job-scoped, expiring viewer token minted at submission.

## Configuration (environment)

| Variable | Default | Notes |
|---|---|---|
| `OAR_PORT` | `8787` | |
| `OAR_HOST` | `127.0.0.1` | the `server` launcher sets `0.0.0.0` (LAN-reachable, token-protected) |
| `OAR_SHARED_SECRET` / `OAR_TOKEN` | auto | auto-generated + persisted to `oar-data/auth-token` when unset — OAR never runs unauthenticated by accident (`OAR_ALLOW_NO_AUTH=1` is the explicit dev opt-out) |
| `OAR_DATA_DIR` | `./oar-data` | SQLite file + token live here |
| `OAR_ALLOWED_ORIGIN` | echo | restrict CORS to your Onyx origin |
| `OAR_TLS_CERT` / `OAR_TLS_KEY` | — | serve HTTPS (see networking below) |
| `E2B_API_KEY` | — | server-side default; the per-job key from your Onyx vault (same BYOK model) wins |
| `E2B_TEMPLATE_ID` | — | optional custom sandbox template |
| `OAR_TAIL_INTERVAL_MS` | `400` | how often the runner's event log is read (a read of real state — never a pacing mechanism) |
| `OAR_MAX_CONCURRENT_JOBS` | `4` | queued beyond that |

## Networking notes (important)

- An **HTTPS page cannot call a plain-http LAN URL** (mixed content). If
  Onyx is served over HTTPS and OAR runs on a *different* device, either
  put a TLS certificate on OAR (`OAR_TLS_CERT`/`OAR_TLS_KEY` — any
  reverse proxy works too), or serve the Onyx page over http.
  `http://localhost` from the same device is the one exception browsers
  allow, and the app's Test Connection tells you exactly this.
- CORS + **Private Network Access** preflights are answered by the
  server (Chrome's public→private-network requests need
  `Access-Control-Allow-Private-Network: true`, which OAR sends).
- Never expose an OAR instance to the public internet without TLS and a
  strong token.
- If OAR runs on your phone, it must stay powered and reachable; Android
  force-stop terminates jobs (that's an OS limit, not fixable in
  userspace — background the Termux session or disable battery
  optimization for it).

## Deliberate deviations from the PRD's "recommended" stack

The PRD's table lists Redis/BullMQ and "the existing Onyx database" as
recommendations. OAR ships with **embedded SQLite + an in-process
durable queue** instead, because:

- the reference Onyx deployment has **no Redis and no server database**
  (client-side Dexie only), so "reuse existing infrastructure" would
  have introduced new infrastructure;
- the behavioral requirements (durable jobs, idempotency, bounded
  concurrency, restart recovery, event replay) are fully satisfied by
  SQLite for a single-node runtime — which the local-proxy model is by
  design;
- the queue is only accessed through the job manager's interface, so a
  Redis/BullMQ driver can be added for multi-node deployments without
  touching any caller.

Also honest: **pause** uses E2B's whole-sandbox VM pause when the
installed SDK exposes it; the repo's current `@e2b/code-interpreter`
does not expose an explicit pause API (the app relies on E2B's
`onTimeout:"pause"` lifecycle), so OAR's pause returns a clear error on
that SDK version rather than faking a pause.

## Subagents

The existing Onyx subagent architecture (`src/lib/agent/subagent-runtime.ts`)
is browser-side by design — in OAR mode the main agent runs on your
device while subagents keep executing in the browser exactly as today
(same UI, same stores; their `browser_tool_call` events ride the OAR
stream like every other runner event). OAR additionally exposes the
server-side child-job lane (`POST /oar/subagents`, `subagent.*` events
on the parent stream, parent-child job records, independent cancel) for
future/programmatic use — protocol-complete and unit-tested, but not
yet the default path.

## Test coverage (what is actually verified)

OAR's own suite (`oar/test`, `bunx vitest run` — 37 tests) pins the PRD's
behavioral promises against an in-memory sandbox whose scripted runner
emits **real timed deltas**: the full FSM with zero-viewer completion,
incremental streaming (the first delta arrives long before the run
completes — no full-response buffering), honest failure classes (launch
error, dead runner → FAILED — never fake-completed, runner-reported
failure), cooperative cancel, pause honesty on this SDK version, sandbox
handover, bounded concurrency, persist-before-broadcast, reconnect
replay with no gaps/dupes, unmapped runner entries advancing the cursor
without fabricating events, bearer/HMAC/viewer-token auth (wrong job,
wrong audience, expiry), the HTTP surface via app.inject() (idempotent
submissions, SSE `?after=` semantics, CORS + Private Network Access
preflight), and OAR-restart recovery with zero lost events. App-side
tests (12) pin the round-trip event contract, connection diagnostics
(mixed content, unreachable, wrong token), bearer submission with the
idempotency key + sandbox handover, and the mirror row. The full
existing suite (2,173 tests) runs green — the existing architecture is
untouched.

**Live-verified 2026-12-28 (real E2B key + real provider):** the full lane
was exercised end-to-end — OAR started from `dist/oar.mjs`, a job submitted
over HTTP created a REAL E2B sandbox, deployed the single-copy runner,
launched it detached, and the SSE stream delivered 36 events in real time
(`job.created` → `job.started` → `run.started`/`round.started` → incremental
`reasoning.delta` + `response.delta` text → `job.completed`) with the model's
streamed answer landing verbatim and the job COMPLETED; the sandbox was
killed afterwards (no strays left on the account). Evidence:
`download/oar-live-run-success.json`. Everything below was already
unit/integration-tested against the fake sandbox; the fake-sandbox suites
remain the fast regression net for CI-like runs.

## Repository layout

```
oar/
├── server                 ← the launcher: bash server (Android/Linux/macOS)
├── dist/oar.mjs           ← built single-file runtime (npm run build)
├── src/
│   ├── server/            Fastify app, routes, auth, banner, platform info
│   ├── orchestrator/      job manager, session manager, execution engine, subagents
│   ├── streaming/         event store, SSE transport
│   ├── bridge/            SandboxPort interface + E2B provider (reuses the app's runner)
│   ├── persistence/       embedded SQLite
│   └── config.ts
└── test/                  unit + integration suites (fake sandbox)
```

The app-side lane lives in the main tree: `src/lib/oar/` (client, run
lane, types), the execution-mode setting in the settings service, the
router branch in `src/hooks/use-chat.ts`, and the settings card in
`src/components/settings/oar-runtime-section.tsx`.
