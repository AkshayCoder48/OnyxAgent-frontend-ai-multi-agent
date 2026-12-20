#!/usr/bin/env python3
"""
PRD: AI Runner Stability — PATCH 2 of 3.
  - rotation: HF-first (no E2B→E2B tar sync when storage is configured)
  - fresh_sandbox action (Settings "Start New Sandbox") + client method
  - headless runner: legacy GLOBAL chat_history.json resume lane removed
    (can_resume is exec-scoped only)
  - stale pause-era comments in use-chat / rotate logs
"""
import sys

ROUTE = "src/app/api/sandbox/route.ts"
CLIENT = "src/lib/e2b/client.ts"
CHAT = "src/hooks/use-chat.ts"
HEADLESS = "src/lib/e2b/headless-agent.ts"


def sub(path, old, new, count=1, label=""):
    s = open(path).read()
    if old not in s:
        print(f"MISS [{path}] {label}")
        sys.exit(1)
    s = s.replace(old, new, count)
    open(path, "w").write(s)
    print(f"ok  [{path}] {label}")


# ── 1. rotation: HF-first, tar only as the unconfigured fallback ─────────
sub(
    ROUTE,
    """  let backupFiles: BackupFile[] = [];
  let backupTar: { bytes: Uint8Array<ArrayBuffer>; files: number } | null = null;
  let backupFailed = false;
  if (oldSandbox) {
    backupTar = await backupSandboxViaTar(oldSandbox);""",
    """  let backupFiles: BackupFile[] = [];
  let backupTar: { bytes: Uint8Array<ArrayBuffer>; files: number } | null = null;
  let backupFailed = false;
  // HF-FIRST (AI Runner Stability PRD §2/§6): when durable storage is
  // configured, the VERIFIED pre_rotate HF snapshot committed below is the
  // ONLY transfer — the new sandbox restores the workspace from Hugging
  // Face inside createAndCacheSandbox (restore-on-create). The in-memory
  // E2B→E2B tar sync below is the LEGACY filesystem-transfer path, kept
  // ONLY as the fallback for deployments with no storage configured.
  const durableConfigured = Boolean(resolveConfiguredBackupAdapter());
  if (oldSandbox && !durableConfigured) {
    backupTar = await backupSandboxViaTar(oldSandbox);""",
    label="rotation: skip tar when HF configured",
)

# stale pause-era log/comment in the rotation guards
sub(
    ROUTE,
    """        console.log(
          `[sandbox] rotation SKIPPED — ${blocking.length} live process(es) on ${oldSandbox.sandboxId} (in-flight exec); the sandbox pauses at the E2B timeout instead and auto-resumes on next use`,
        );""",
    """        console.log(
          `[sandbox] rotation SKIPPED — ${blocking.length} live process(es) on ${oldSandbox.sandboxId} (in-flight exec); the sandbox keeps running until its timeout window`,
        );""",
    label="rotation guard log refresh",
)
sub(
    ROUTE,
    """      // FAIL-SAFE GUARD: commands.list() failed (envd blip / connect
      // flakiness) — the old code PROCEEDED with the rotation in that case,
      // killing sandboxes that could not be inspected. Rotation is an
      // OPTIMIZATION (the E2B 24h TTL is the only hard deadline and the
      // sandbox auto-pauses safely at its 1h timeout); skipping when the
      // liveness check is unavailable can never destroy work. The client
      // re-stamps its rotation clock and retries later.""",
    """      // FAIL-SAFE GUARD: commands.list() failed (envd blip / connect
      // flakiness) — the old code PROCEEDED with the rotation in that case,
      // killing sandboxes that could not be inspected. Rotation is an
      // OPTIMIZATION (the E2B 24h TTL is the only hard deadline); skipping
      // when the liveness check is unavailable can never destroy work. The
      // client re-stamps its rotation clock and retries later.""",
    label="rotation fail-safe comment refresh",
)

# ── 2. fresh_sandbox action — Settings "Start New Sandbox" ────────────────
sub(
    ROUTE,
    """      case "kill_all": {""",
    """      case "fresh_sandbox": {
        // AI Runner Stability PRD §7 — Settings → "Start a New Sandbox".
        // Terminates the ACTIVE sandboxes for this API key (cached + every
        // RUNNING Onyx-tagged sandbox discoverable by metadata), then
        // creates a fresh one whose workspace is restored from Hugging
        // Face — NEVER inherited from a killed sandbox's filesystem.
        // Failures are reported honestly: a sandbox that could not be
        // killed is listed in `pending` (termination-pending) and its
        // cache handle is dropped so it can never become the active
        // workspace writer again.
        const killed: string[] = [];
        const pending: string[] = [];
        const killOne = async (sandboxId: string) => {
          if (killed.includes(sandboxId) || pending.includes(sandboxId)) return;
          try {
            const sb = await Sandbox.connect(sandboxId, { apiKey });
            await sb.kill();
            killed.push(sandboxId);
          } catch {
            // connect/kill failed — either already dead (fine) or
            // unreachable (termination-pending; reported, not claimed)
            try {
              const probe = await Sandbox.connect(sandboxId, { apiKey });
              void probe;
              pending.push(sandboxId);
            } catch {
              killed.push(sandboxId); // unreachable twice = dead
            }
          }
        };
        // 1. every CACHED sandbox for this key (shared + separate) — the
        //    handles we hold; kill via the cached object.
        for (const [k, entry] of sharedCache.entries()) {
          if (k.startsWith(apiKey)) {
            try {
              await entry.sandbox.kill();
              killed.push(entry.sandbox.sandboxId);
            } catch {
              pending.push(entry.sandbox.sandboxId);
            }
            sharedCache.delete(k);
          }
        }
        for (const [k, entry] of separateCache.entries()) {
          if (k.startsWith(apiKey)) {
            try {
              await entry.sandbox.kill();
              killed.push(entry.sandbox.sandboxId);
            } catch {
              pending.push(entry.sandbox.sandboxId);
            }
            separateCache.delete(k);
          }
        }
        // 2. RUNNING Onyx sandboxes found by metadata (any scope) — the
        //    same discovery the reconnect path uses, so nothing is left
        //    behind that a later reconnect could resume.
        try {
          const paginator = Sandbox.list({ apiKey, limit: 50 });
          const page = await paginator.nextItems();
          for (const s of page) {
            if ((s.state as string) !== "running") continue; // paused ones expire on their own
            const m = s.metadata as Record<string, string> | string | null | undefined;
            let meta: Record<string, string> = {};
            try {
              meta = typeof m === "string" ? (JSON.parse(m) as Record<string, string>) : (m ?? {});
            } catch {
              meta = {};
            }
            if (meta["onyx-app"] !== ONYX_APP_TAG) continue; // not ours — never touch
            await killOne(s.sandboxId);
          }
        } catch {
          // listing failed — cached kills already happened; the metadata
          // lookup re-checks liveness before any reconnect anyway
        }
        for (const id of [...killed, ...pending]) dropCacheEntriesForSandbox(id);
        // 3. Fresh sandbox — createAndCacheSandbox restores the Hugging
        //    Face workspace snapshot BEFORE the sandbox is returned, so the
        //    first tool call never sees a half-restored workspace.
        const sandbox = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
        return NextResponse.json({
          ok: pending.length === 0,
          sandboxId: sandbox.sandboxId,
          killed,
          pending,
        });
      }

      case "kill_all": {""",
    label="fresh_sandbox action added",
)

# ── 3. client.ts — freshSandbox method ───────────────────────────────────
sub(
    CLIENT,
    """  static async killAllSandboxes(apiKey: string): Promise<string[]> {""",
    """  /** START A NEW SANDBOX (AI Runner Stability PRD §7): terminates the
   *  other active sandboxes for this key and creates a fresh one restored
   *  from Hugging Face. `pending` lists sandboxes that could not be
   *  terminated (termination-pending — never claimed as killed). */
  async freshSandbox(): Promise<{
    ok: boolean;
    sandboxId: string;
    killed: string[];
    pending: string[];
  }> {
    return await this.call("fresh_sandbox", {});
  }

  static async killAllSandboxes(apiKey: string): Promise<string[]> {""",
    label="freshSandbox client method",
)

# ── 4. use-chat.ts — remove the orphaned pause comment block ─────────────
sub(
    CHAT,
    """  // ── STOP (explicit user action ONLY) ───────────────────────────────────
  // ── PAUSE / RESUME (the explicit user actions, distinct from cancel) ────
  // Pause freezes the WHOLE sandbox VM mid-flight (full state preserved
  // indefinitely; nothing is lost, the run is NOT cancelled); Resume
  // reconnects (connect auto-resumes) + re-arms the window. Both patch the
  // store mirror; the adoption poll notices via isPaused and stops probing
  // while paused (any connect would auto-resume the sandbox).

  // The paused probe for the adoption loops (both lanes): while paused the
  // poll must not touch the sandbox at all.""",
    """  // ── STOP (explicit user action ONLY) ───────────────────────────────────
  // (E2B pause/resume REMOVED — AI Runner Stability PRD §2: freezing the
  // sandbox VM inside E2B was the legacy durable-filesystem mechanism.
  // Interrupted runs continue via exec_recover on a replacement sandbox.)

  // The paused probe for the adoption loops (both lanes): while paused the
  // poll must not touch the sandbox at all.""",
    label="use-chat pause comment cleanup",
)

# ── 5. headless-agent.ts — can_resume is EXEC-SCOPED only ────────────────
# The legacy no-exec_id lane used the GLOBAL /home/user/chat_history.json +
# .onyx/agent/checkpoint.json — a fresh legacy run in a reused sandbox could
# continue a CRASHED run's history (old files / old conversation leaking
# into a new task). Resume is now valid ONLY within one exec's own
# directory (the exec lane writes checkpoint.json under .onyx/exec/<id>/).
sub(
    HEADLESS,
    """    can_resume = (
        isinstance(existing_ckpt, dict)
        and str(existing_ckpt.get("status") or "") not in ("completed", "cancelled")
        and isinstance(existing_history, list)
        and len(existing_history) > 0
        and (
            bool(cfg.get("resume_from_checkpoint"))
            or int(existing_ckpt.get("seq") or 0) > 0
        )
    )""",
    """    # EXEC-SCOPED ONLY (AI Runner Stability PRD §2/§3.1): the legacy
    # no-exec_id lane read the GLOBAL chat_history.json + .onyx/agent
    # checkpoint — a fresh run in a reused sandbox silently continued a
    # crashed run's history (the "old sandbox files" contamination). A run
    # WITHOUT exec_id now ALWAYS starts fresh; resumable state lives in the
    # per-exec directory only (.onyx/exec/<exec_id>/history.json).
    can_resume = (
        bool(EXEC_ID)
        and isinstance(existing_ckpt, dict)
        and str(existing_ckpt.get("status") or "") not in ("completed", "cancelled")
        and isinstance(existing_history, list)
        and len(existing_history) > 0
        and (
            bool(cfg.get("resume_from_checkpoint"))
            or int(existing_ckpt.get("seq") or 0) > 0
        )
    )""",
    label="runner: can_resume exec-scoped",
)

print("PATCH 2 COMPLETE")
