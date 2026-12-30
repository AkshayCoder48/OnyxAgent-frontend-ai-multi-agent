#!/usr/bin/env python3
"""
PRD: Onyx Agent AI Runner Stability, E2B Cleanup, Sandbox Lifecycle & Upload
Access — PATCH 1 of 3: remove E2B pause/autoResume as a durable-filesystem
mechanism (E2B-as-storage was the root cause of old crashed-sandbox files
reappearing after a reset).

Files touched:
  src/app/api/sandbox/route.ts
  src/lib/e2b/exec-controller.ts
  src/lib/e2b/lifecycle-client.ts
  src/lib/e2b/client.ts
  src/hooks/use-chat.ts (remove dead pause/resume execution callbacks)
"""
import re
import sys

ROUTE = "src/app/api/sandbox/route.ts"
CTRL = "src/lib/e2b/exec-controller.ts"
LIFE = "src/lib/e2b/lifecycle-client.ts"
CLIENT = "src/lib/e2b/client.ts"
CHAT = "src/hooks/use-chat.ts"


def sub(path, old, new, count=1, required=True, label=""):
    s = open(path).read()
    if old not in s:
        if required:
            print(f"MISS [{path}] {label}")
            sys.exit(1)
        return
    s = s.replace(old, new, count)
    open(path, "w").write(s)
    print(f"ok  [{path}] {label}")


def splice(path, start_marker, end_marker, replacement, label=""):
    """Replace everything from start_marker (inclusive) to end_marker
    (exclusive) with `replacement`."""
    s = open(path).read()
    i = s.find(start_marker)
    if i < 0:
        print(f"MISS start [{path}] {label}")
        sys.exit(1)
    j = s.find(end_marker, i + len(start_marker))
    if j < 0:
        print(f"MISS end [{path}] {label}")
        sys.exit(1)
    s = s[:i] + replacement + s[j:]
    open(path, "w").write(s)
    print(f"ok  [{path}] splice {label}")


# ── 1. route.ts — creation lifecycle: no E2B pause/autoResume ────────────
sub(
    ROUTE,
    """    //
    // LIFECYCLE: onTimeout "pause" + autoResume. Without this E2B's default
    // KILLS the sandbox when its timeout expires — including any in-flight
    // command running inside it. With it, the sandbox auto-PAUSES at timeout
    // (full memory + filesystem preserved, running processes frozen
    // mid-flight — a detached headless-agent run included) and any later
    // Sandbox.connect AUTO-RESUMES it, continuing exactly where it froze.
    return await Sandbox.create({
      apiKey,
      ...(templateId ? { template: templateId } : {}),
      timeoutMs,
      envs,
      metadata: onyxSandboxMetadata(mode, conversationId),
      lifecycle: { onTimeout: "pause", autoResume: true },
    });""",
    """    //
    // LIFECYCLE (AI Runner Stability PRD §2/§4): NO E2B pause/autoResume.
    // Pausing preserved the FULL filesystem + RAM inside E2B — a second
    // durable filesystem next to Hugging Face, and the root cause of "old
    // crashed sandbox files" reappearing after a reset (any later connect
    // auto-resumed the frozen old sandbox). The sandbox now simply dies at
    // timeout; durable files live in Hugging Face (restore-on-create below)
    // and the AI runner resumes from its last committed checkpoint on a
    // replacement sandbox (exec_recover).
    return await Sandbox.create({
      apiKey,
      ...(templateId ? { template: templateId } : {}),
      timeoutMs,
      envs,
      metadata: onyxSandboxMetadata(mode, conversationId),
    });""",
    label="remove pause lifecycle at create",
)

# ── 2. route.ts — metadata lookup: RUNNING sandboxes only ────────────────
sub(
    ROUTE,
    """    // Prefer RUNNING sandboxes (instant reconnect), then paused ones
    // (auto-resume on connect — full state restored).
    const running = candidates.find((s) => s.state === "running") ?? candidates[0];
    if (running) {""",
    """    // RUNNING only (AI Runner Stability PRD §2/§3.1): a paused sandbox is
    // a frozen E2B filesystem — an old crashed sandbox's files must NEVER
    // be silently resumed into a new execution. Paused sandboxes are
    // skipped and left to expire; the durable workspace comes from the
    // Hugging Face snapshot instead.
    const running = candidates.find((s) => s.state === "running");
    if (running) {""",
    label="metadata lookup: running-only reconnect",
)

# ── 3. route.ts — splice out the pause + resume actions entirely ─────────
splice(
    ROUTE,
    '      case "pause": {',
    '      case "lifecycle_status": {',
    """      // PAUSE/RESUME REMOVED (AI Runner Stability PRD §2): E2B pause was
      // the legacy durable-filesystem mechanism (full FS + RAM frozen in
      // E2B, auto-resumed on any later connect) — replaced by Hugging Face
      // workspace snapshots + exec checkpoint recovery. The keepalive
      // action below still extends a RUNNING sandbox's window while the app
      // is open; Settings' lifecycle UI uses lifecycle_status.

""",
    label="remove pause/resume actions",
)

# ── 4. route.ts — splice out exec_pause + exec_resume actions ────────────
splice(
    ROUTE,
    '      case "exec_pause": {',
    '      case "backup_snapshot": {',
    """      // EXEC PAUSE/RESUME REMOVED (AI Runner Stability PRD §2/§5): pausing
      // a run froze the whole sandbox VM inside E2B (legacy persistence).
      // A user-paused logical task now simply lands its last committed
      // state — the exec lane's checkpoint mirror + HF snapshots make any
      // later continuation resume from the last committed point on a fresh
      // sandbox via exec_recover.

""",
    label="remove exec_pause/exec_resume actions",
)

# ── 5. route.ts — reset action: terminate the real sandbox ───────────────
sub(
    ROUTE,
    """      case "reset": {
        // Kill the current cached sandbox + remove from cache. The next
        // operation will create a fresh sandbox with empty files.
        const key = cacheKey(apiKey, conversationId, sandboxMode);
        const entry = evictCacheEntry(sandboxMode, key);
        if (entry) {
          return NextResponse.json({ ok: true, killed: entry.sandbox.sandboxId });
        }
        return NextResponse.json({ ok: true, killed: null });
      }""",
    """      case "reset": {
        // AI Runner Stability PRD §3.2 — a reset TERMINATES the old sandbox,
        // not just this instance's cache entry. The cached entry is killed
        // via evictCacheEntry; any OTHER still-RUNNING sandbox carrying this
        // scope's metadata (found through the exact lookup the reconnect
        // path uses) is connected + killed too, so nothing can silently
        // reconnect to the old filesystem afterwards. Durable files live in
        // Hugging Face — the next operation creates a fresh sandbox and
        // restores the workspace snapshot. Paused sandboxes are left to
        // expire (the metadata lookup only reconnects RUNNING ones now).
        const key = cacheKey(apiKey, conversationId, sandboxMode);
        const killed: string[] = [];
        const entry = evictCacheEntry(sandboxMode, key);
        if (entry) killed.push(entry.sandbox.sandboxId);
        try {
          const paginator = Sandbox.list({
            apiKey,
            limit: 20,
            query: { metadata: onyxSandboxMetadata(sandboxMode, conversationId) },
          });
          const page = await paginator.nextItems();
          for (const s of page) {
            if ((s.state as string) !== "running" || killed.includes(s.sandboxId)) continue;
            try {
              const sb = await Sandbox.connect(s.sandboxId, { apiKey });
              await sb.kill();
              killed.push(s.sandboxId);
            } catch {
              // already dead / unreachable — nothing to terminate
            }
          }
        } catch {
          // listing failed — the cached kill already happened; the metadata
          // lookup re-checks liveness on the next call anyway
        }
        for (const id of killed) dropCacheEntriesForSandbox(id);
        return NextResponse.json({ ok: true, killed });
      }""",
    label="reset: real termination",
)

# ── 6. route.ts — restart: no client OPFS file restore ───────────────────
sub(
    ROUTE,
    """      case "restart": {
        // Kill the current cached sandbox, then create a new one immediately.
        // Also restores files from the backup provided in args.backupFiles
        // (if any — the client sends the OPFS backup so files survive restart).
        const key = cacheKey(apiKey, conversationId, sandboxMode);
        evictCacheEntry(sandboxMode, key);
        // Force-create a new sandbox by bypassing the cache lookup.
        const sandbox = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
        // Restore backup files if provided.
        const backupFiles = (args.backupFiles as Array<{ path: string; content: string }>) ?? [];
        let restored = 0;
        for (const f of backupFiles) {
          try {
            await sandbox.files.write(f.path, f.content);
            restored++;
          } catch {}
        }
        return NextResponse.json({
          ok: true,
          sandboxId: sandbox.sandboxId,
          restored,
        });
      }""",
    """      case "restart": {
        // Kill the current cached sandbox, then create a new one immediately.
        // NO client-OPFS file restore (AI Runner Stability PRD §2 — legacy
        // E2B-side file recovery removed): the durable workspace comes from
        // the Hugging Face snapshot inside createAndCacheSandbox's
        // restore-on-create.
        const key = cacheKey(apiKey, conversationId, sandboxMode);
        evictCacheEntry(sandboxMode, key);
        // Force-create a new sandbox by bypassing the cache lookup.
        const sandbox = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
        return NextResponse.json({ ok: true, sandboxId: sandbox.sandboxId });
      }""",
    label="restart: HF-only restore",
)

# ── 7. route.ts — kill_all: also drop other running onyx sandboxes ────────
# (kill_all stays, but the reset/fresh_sandbox actions now cover the
# terminate-others semantics; kill_all's cache-only loop is widened to also
# drop cache entries by sandbox id so nothing resurrects a killed handle.)
sub(
    ROUTE,
    """      case "kill_all": {
        // Kill ALL cached sandboxes for this API key (both shared + separate).
        // Used when the user switches sandbox allocation mode — the old
        // sandboxes' file systems are lost and fresh ones are created on the
        // next operation in the new mode.
        const killed: string[] = [];
        for (const [k, entry] of sharedCache.entries()) {
          if (k.startsWith(apiKey)) {
            killed.push(entry.sandbox.sandboxId);
            sharedCache.delete(k);
            void entry.sandbox.kill().catch(() => {});
          }
        }
        for (const [k, entry] of separateCache.entries()) {
          if (k.startsWith(apiKey)) {
            killed.push(entry.sandbox.sandboxId);
            separateCache.delete(k);
            void entry.sandbox.kill().catch(() => {});
          }
        }
        return NextResponse.json({ ok: true, killed });
      }""",
    """      case "kill_all": {
        // Kill ALL cached sandboxes for this API key (both shared + separate).
        // Used when the user switches sandbox allocation mode — the old
        // sandboxes are terminated and fresh ones are created on the next
        // operation in the new mode (durable files: Hugging Face snapshots).
        const killed: string[] = [];
        for (const [k, entry] of sharedCache.entries()) {
          if (k.startsWith(apiKey)) {
            killed.push(entry.sandbox.sandboxId);
            sharedCache.delete(k);
            void entry.sandbox.kill().catch(() => {});
          }
        }
        for (const [k, entry] of separateCache.entries()) {
          if (k.startsWith(apiKey)) {
            killed.push(entry.sandbox.sandboxId);
            separateCache.delete(k);
            void entry.sandbox.kill().catch(() => {});
          }
        }
        return NextResponse.json({ ok: true, killed });
      }""",
    label="kill_all: comment refresh (semantics unchanged)",
)

# ── 8. route.ts — batch_write_bytes: return per-file byte counts ─────────
sub(
    ROUTE,
    """        const files = (args.files as Array<{ path: string; base64: string }> | undefined) ?? [];
        let written = 0;
        const errors: Array<{ path: string; error: string }> = [];
        for (const f of files.slice(0, 400)) {
          try {
            const abs = normalizePath(f.path);
            const bytes = Buffer.from(f.base64, "base64");
            await sandbox.files.write(abs, new Blob([new Uint8Array(bytes)]));
            written++;
          } catch (err) {
            errors.push({ path: f.path, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          ok: errors.length === 0,
          written,
          errors,
        });""",
    """        const files = (args.files as Array<{ path: string; base64: string }> | undefined) ?? [];
        let written = 0;
        const errors: Array<{ path: string; error: string }> = [];
        // Per-file byte counts let the caller VERIFY the write (uploads
        // staging checks size === metadata before telling the AI the file
        // is available — PRD §8.5).
        const results: Array<{ path: string; bytes: number }> = [];
        for (const f of files.slice(0, 400)) {
          try {
            const abs = normalizePath(f.path);
            const bytes = Buffer.from(f.base64, "base64");
            await sandbox.files.write(abs, new Blob([new Uint8Array(bytes)]));
            written++;
            results.push({ path: f.path, bytes: bytes.byteLength });
          } catch (err) {
            errors.push({ path: f.path, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          ok: errors.length === 0,
          written,
          results,
          errors,
        });""",
    label="batch_write_bytes: byte counts",
)

# ── 9. exec-controller.ts — remove execPause/execResume ───────────────────
s = open(CTRL).read()
i = s.find("export async function execPause(")
if i < 0:
    print("MISS execPause start")
    sys.exit(1)
# walk back to the preceding doc comment block
di = s.rfind("/**", 0, i)
j = s.find("/** Keys whose VALUES are masked", i)
if di < 0 or j < 0:
    print("MISS execPause end")
    sys.exit(1)
s = s[:di] + """/**
 * EXEC PAUSE/RESUME REMOVED (AI Runner Stability PRD §2/§5): the old
 * implementation froze the whole sandbox VM via E2B pause — the legacy
 * durable-filesystem mechanism. A paused logical task now settles on its
 * last committed checkpoint (mirror + HF snapshot); continuation on a fresh
 * sandbox goes through exec_recover.
 */

""" + s[j:]
open(CTRL, "w").write(s)
print("ok  [exec-controller.ts] execPause/execResume removed")

# ── 10. lifecycle-client.ts — remove pause helpers + pagehide auto-pause ──
s = open(LIFE).read()
# Header comment rewrite
s = s.replace(
    """/**
 * E2B sandbox lifecycle client — pause/resume persistency (E2B docs:
 * https://docs.e2b.dev/sandbox/persistence).
 *
 * Pausing a sandbox freezes its FULL state — the filesystem AND the RAM
 * (running processes, variables, open connections) — with no automatic
 * deletion until it is explicitly killed. Any later Sandbox.connect
 * auto-resumes it in place, exactly where it froze.
 *
 * The app uses this two ways:
 *   1. AUTO-PAUSE ON EXIT: when the app is closed/navigated away from
 *      (pagehide), every known workspace sandbox is paused (sendBeacon —
 *      survives the unload). The sandbox stops burning its 1h runtime
 *      window immediately instead of idling to the timeout, and its state
 *      persists indefinitely. The next app open auto-resumes it
 *      (getSandbox → Sandbox.connect).
 *   2. MANUAL CONTROLS: Settings → E2B exposes pause / resume / status
 *      through the same /api/sandbox actions.
 */""",
    """/**
 * E2B sandbox lifecycle client.
 *
 * AI Runner Stability PRD §2: the pause/autoResume persistency machinery is
 * GONE — E2B is no longer a durable filesystem provider (frozen sandboxes
 * silently resurrecting old crashed files was the bug). What remains:
 *   - KEEPALIVE: extends RUNNING sandboxes' timeout windows while the app
 *     is open (interactive UX — no mid-session recreation).
 *   - LIFECYCLE STATUS: lists the account's sandboxes (Settings UI).
 * Durable files: Hugging Face workspace snapshots. Task continuity: the exec
 * checkpoint lane + exec_recover on a replacement sandbox.
 */""",
    1,
)
# Remove pauseSandbox + resumeSandbox helpers
s = re.sub(
    r"/\*\* Pause one sandbox through the API \(manual control \+ tests\)\. \*/\nexport async function pauseSandbox.*?\n}\n\n/\*\* Resume one sandbox \(Sandbox\.connect auto-resume\)\. \*/\nexport async function resumeSandbox.*?\n}\n\n",
    "",
    s,
    count=1,
    flags=re.S,
)
if "pauseSandbox" in s:
    print("MISS lifecycle pauseSandbox removal")
    sys.exit(1)
# Remove installSandboxAutoPause block
i = s.find("/**\n * Pause every known workspace sandbox on pagehide")
if i < 0:
    i = s.find("export function installSandboxAutoPause")
    if i < 0:
        print("MISS installSandboxAutoPause")
        sys.exit(1)
j = s.find("/** KEEPALIVE CADENCE", i)
if j < 0:
    print("MISS keepalive marker")
    sys.exit(1)
s = s[:i] + s[j:]
# Remove the install call + uninstall in SandboxLifecycleSync
s = s.replace(
    """    document.addEventListener("visibilitychange", refresh);
    const uninstall = installSandboxAutoPause();
    window.addEventListener("storage", refresh);""",
    """    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("storage", refresh);""",
    1,
)
s = s.replace(
    """      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("storage", refresh);
      clearInterval(keepaliveTimer);
      uninstall();
    };""",
    """      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("storage", refresh);
      clearInterval(keepaliveTimer);
    };""",
    1,
)
s = s.replace(
    """/**
 * SandboxLifecycleSync — mount ONCE (app providers). Pre-warms the
 * lifecycle caches while visible, installs the pagehide auto-pause, and
 * runs the keepalive loop that keeps interactive sandboxes from pausing.
 */""",
    """/**
 * SandboxLifecycleSync — mount ONCE (app providers). Pre-warms the
 * lifecycle caches while visible and runs the keepalive loop that keeps
 * interactive sandboxes from expiring mid-session.
 */""",
    1,
)
# keepalive comment refresh (no more paused-at-timeout)
s = s.replace(
    """/** KEEPALIVE CADENCE — resets every known sandbox's E2B timeout window
 *  while the app is open. Without it the 1h Hobby-plan window expires on
 *  ACTIVE sessions too, E2B auto-pauses the sandbox (onTimeout: "pause"),
 *  and the user's next `ls -la` pays a full auto-resume (tens of seconds)
 *  before the first byte — the "basic commands take minutes" report. Only
 *  fires while the document is VISIBLE (a hidden tab must not hold sandboxes
 *  awake); paused-at-timeout remains the closed-app behavior. */""",
    """/** KEEPALIVE CADENCE — resets every known sandbox's E2B timeout window
 *  while the app is open. Without it the 1h Hobby-plan window expires on
 *  ACTIVE sessions too and the next `ls -la` pays a full sandbox
 *  recreation + Hugging Face workspace restore (tens of seconds) before
 *  the first byte. Only fires while the document is VISIBLE (a hidden tab
 *  must not hold sandboxes awake); a closed app lets the sandbox expire —
 *  the workspace is restored from Hugging Face on the next open. */""",
    1,
)
# refreshLifecycleCache: effective key (sentinel users get keepalive too)
s = s.replace(
    """    const userId = useAuthStore.getState().user?.id;
    if (!userId) return;
    const key = await settingsService.getDecryptedSandboxKey(userId);
    if (key) cachedKey = key;
    cachedSandboxIds = knownSandboxIds();""",
    """    const userId = useAuthStore.getState().user?.id;
    if (!userId) return;
    // EFFECTIVE key (vault → legacy localStorage → ENV sentinel): the
    // server-key (sentinel) configuration gets keepalive too, not just
    // personal-key users.
    const { getEffectiveE2BKey } = await import("./env-key");
    const key = await getEffectiveE2BKey(userId);
    if (key) cachedKey = key;
    cachedSandboxIds = knownSandboxIds();""",
    1,
)
s = s.replace(
    """  } catch {
    // best-effort — auto-pause simply skips when the key is unavailable
    // (the E2B 1h timeout pause remains the fallback).
  }
}""",
    """  } catch {
    // best-effort — keepalive simply skips when no key is available.
  }
}""",
    1,
)
if "getBackupCreds" in s and "getBackupCreds" not in s.split("import { getBackupCreds }")[1][:50] if False else False:
    pass
# getBackupCreds import now unused (only pauseSandbox used it)
s = s.replace('import { getBackupCreds } from "./backup-creds";\n', "", 1)
open(LIFE, "w").write(s)
print("ok  [lifecycle-client.ts] auto-pause removed, keepalive retained")

# ── 11. client.ts — remove execPause/execResume methods; restart signature ─
sub(
    CLIENT,
    """  /** PAUSE (user action): freeze the whole sandbox VM mid-flight — full
   *  state preserved indefinitely; the run is NOT cancelled. (The route
   *  releases the SDK handle after this — a paused sandbox needs none.) */
  async execPause(executionId: string): Promise<{ executionId: string; ok?: boolean; paused?: boolean; reason?: string }> {
    return await this.call("exec_pause", { executionId });
  }

  /** RESUME (user action): any connect auto-resumes a paused sandbox; this
   *  re-arms the 24h window + flips the meta back to running. */
  async execResume(executionId: string): Promise<{ executionId: string; ok?: boolean; resumed?: boolean; reason?: string }> {
    return await this.call("exec_resume", { executionId });
  }

""",
    """  // EXEC PAUSE/RESUME REMOVED (AI Runner Stability PRD §2): E2B pause was
  // the legacy durable-filesystem mechanism. Continuation of an interrupted
  // run goes through execRecover (replacement sandbox + HF restore +
  // checkpoint resume).

""",
    label="remove execPause/execResume client methods",
)
sub(
    CLIENT,
    """   *  If backupFiles is provided, restores them to the new sandbox. */
  async restart(backupFiles?: Array<{ path: string; content: string }>): Promise<{ sandboxId: string; restored: number }> {
    return await this.call<{ ok: boolean; sandboxId: string; restored: number }>("restart", { backupFiles });
  }""",
    """   *  The durable workspace is restored from Hugging Face (restore-on-create). */
  async restart(): Promise<{ sandboxId: string }> {
    return await this.call<{ ok: boolean; sandboxId: string }>("restart", {});
  }""",
    label="restart: no OPFS backupFiles",
)

# ── 12. use-chat.ts — remove dead pause/resume execution callbacks ───────
s = open(CHAT).read()
i = s.find("  const pauseExecution = useCallback(async () => {")
if i < 0:
    print("MISS pauseExecution")
    sys.exit(1)
j = s.find("  }, [conversationId]);", s.find("  const resumeExecution = useCallback(async () => {"))
if j < 0:
    print("MISS resumeExecution end")
    sys.exit(1)
j += len("  }, [conversationId]);") + 1
s = s[:i] + s[j:]
s = s.replace("""    pauseExecution,
    resumeExecution,
""", "", 1)
open(CHAT, "w").write(s)
print("ok  [use-chat.ts] dead pause/resume callbacks removed")

print("PATCH 1 COMPLETE")
