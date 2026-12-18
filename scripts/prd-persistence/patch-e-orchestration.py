#!/usr/bin/env python3
"""PATCH E — orchestration: stale-mirror overwrite guard + fail-open probes
+ sched-daemon cooperative-cancel filename fix.

E1. hydrateAndLaunchInSandbox NEVER overwrites fresher sandbox state with an
    older mirror bundle (the actual "handoff writing corruption": the mirror
    only advances while a stream is open, so a same-sandbox relaunch used to
    REGRESS the exec to the last-streamed snapshot and re-execute tools).
E2. probeRunnerAlive + execGet treat a FAILED probe (exception/timeout under
    load) as ALIVE — a false "dead" spawned duplicate runners; a probe that
    cannot run must never classify a live runner as dead.
E3. sched-daemon wrote <dir>/cancel.flag but the runner watches <dir>/cancel
    — its "cooperative" cancel was invisible; only the SIGKILL fallback
    ever worked.
"""
import sys

REC = "src/lib/e2b/exec-recovery-manager.ts"
CTRL = "src/lib/e2b/exec-controller.ts"
DAEMON = "src/lib/e2b/sched-daemon.ts"


def sub(path, old, new, label, count=1):
    s = open(path).read()
    if old not in s:
        print(f"MISS [{path}]: {label}")
        sys.exit(1)
    s = s.replace(old, new, count)
    open(path, "w").write(s)
    print(f"ok  [{path}] {label}")


# ── E1. freshness guard in hydrateAndLaunchInSandbox ──────────────────────
sub(
    REC,
    """  await extendSandboxWindow(sandbox);
  await sandbox.files.makeDir(dir).catch(() => {});

  // Restore mirrored execution state files (only write what we have)
  const writes: Promise<unknown>[] = [];
  if (bundle.checkpoint) {
    writes.push(sandbox.files.write(`${dir}/checkpoint.json`, JSON.stringify(bundle.checkpoint)));
  }
  if (Array.isArray(bundle.history) && bundle.history.length > 0) {
    writes.push(sandbox.files.write(`${dir}/history.json`, JSON.stringify(bundle.history)));
  }
  if (bundle.toolLedger) {
    writes.push(sandbox.files.write(`${dir}/tool_ledger.json`, JSON.stringify(bundle.toolLedger)));
  }
  if (bundle.eventsJsonl) {
    writes.push(sandbox.files.write(`${dir}/events.jsonl`, bundle.eventsJsonl));
  }

  const prevMeta = bundle.meta ?? {};""",
    """  await extendSandboxWindow(sandbox);
  await sandbox.files.makeDir(dir).catch(() => {});

  // FRESHNESS GUARD (Handoff Consistency, PRD §7.1 — the "stale handoff"
  // corruption): the mirror only advances while a stream is open; the
  // sandbox's OWN state files are the live truth. When the sandbox state
  // is NEWER than the mirror bundle (same-sandbox relaunch after the tab
  // closed, or a mirror that lagged a busy runner), DO NOT overwrite it —
  // the old behavior replayed an older checkpoint and re-executed tools
  // the (overwritten) ledger no longer knew about.
  let hydrateState = true;
  let prevMeta = bundle.meta ?? {};
  try {
    const liveCkpt = await readSandboxJson(sandbox, `${dir}/checkpoint.json`);
    const liveMeta = await readSandboxJson(sandbox, `${dir}/meta.json`);
    const stampOf = (raw: Record<string, unknown> | null) =>
      Number(extractCheckpointPayload(raw)?.saved_at ?? 0);
    const liveCkptStamp = stampOf(liveCkpt);
    const bundleCkptStamp = stampOf(bundle.checkpoint ?? null);
    const liveMetaStamp = Number(liveMeta?.updated_at ?? 0);
    const bundleMetaStamp = Number((bundle.meta as Record<string, unknown> | undefined)?.updated_at ?? 0);
    const sandboxIsFresher =
      (liveCkpt !== null && (bundle.checkpoint === undefined || liveCkptStamp > bundleCkptStamp + 500)) ||
      (liveMeta !== null && liveMetaStamp > bundleMetaStamp + 5_000);
    if (sandboxIsFresher) {
      hydrateState = false;
      if (liveMeta) prevMeta = liveMeta;
      diagnostics.recordOrchestration(executionId, "recovery.fresher_sandbox_state_kept", sandbox.sandboxId, {
        liveCkptStamp,
        bundleCkptStamp,
        liveMetaStamp,
        bundleMetaStamp,
      });
    }
  } catch {
    // Unreadable sandbox state → hydrate from the mirror as before.
  }

  // Restore mirrored execution state files (only when the mirror is NOT
  // stale relative to the sandbox — see the freshness guard above)
  const writes: Promise<unknown>[] = [];
  if (hydrateState) {
    if (bundle.checkpoint) {
      writes.push(sandbox.files.write(`${dir}/checkpoint.json`, JSON.stringify(bundle.checkpoint)));
    }
    if (Array.isArray(bundle.history) && bundle.history.length > 0) {
      writes.push(sandbox.files.write(`${dir}/history.json`, JSON.stringify(bundle.history)));
    }
    if (bundle.toolLedger) {
      writes.push(sandbox.files.write(`${dir}/tool_ledger.json`, JSON.stringify(bundle.toolLedger)));
    }
    if (bundle.eventsJsonl) {
      writes.push(sandbox.files.write(`${dir}/events.jsonl`, bundle.eventsJsonl));
    }
  }""",
    "hydrate freshness guard",
)

# ── E2a. probeRunnerAlive: failed probe ≠ dead runner ─────────────────────
sub(
    REC,
    """async function probeRunnerAlive(sandbox: Sandbox, dir: string): Promise<boolean> {
  try {
    const probe = await sandbox.commands.run(
      `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
      { timeoutMs: EXECUTION_TIMEOUTS.statusRetrievalMs },
    );
    return (probe.stdout ?? "").trim() === "1";
  } catch {
    return false;
  }
}""",
    """async function probeRunnerAlive(sandbox: Sandbox, dir: string): Promise<boolean> {
  try {
    const probe = await sandbox.commands.run(
      `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
      { timeoutMs: EXECUTION_TIMEOUTS.statusRetrievalMs },
    );
    return (probe.stdout ?? "").trim() === "1";
  } catch {
    // FAIL-OPEN (AI Runner Reliability PRD §8.4): a probe that could NOT
    // run (envd busy under a heavy tool, connect flakiness) must never be
    // classified as "runner dead" — the old `return false` spawned
    // DUPLICATE runners on the same exec dir. Absence of evidence is not
    // evidence of death: treat an errored probe as alive and let the
    // pgrep-verified idempotent-launch guard handle the true-dead case.
    return true;
  }
}""",
    "probeRunnerAlive fail-open",
)

# ── E2b. execGet liveness probe: same fail-open rule via heartbeat ───────
sub(
    CTRL,
    """  // Liveness evidence: heartbeat freshness (the runner rewrites meta every
  // 10s) + the process probe.
  let runnerAlive = false;
  try {
    const probe = await sandbox.commands.run(
      `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
      { timeoutMs: 15_000 },
    );
    runnerAlive = (probe.stdout ?? "").trim() === "1";
  } catch {
    // best-effort
  }""",
    """  // Liveness evidence: heartbeat freshness (the runner rewrites meta every
  // 10s) + the process probe.
  let runnerAlive = false;
  let probeFailed = false;
  try {
    const probe = await sandbox.commands.run(
      `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
      { timeoutMs: 15_000 },
    );
    runnerAlive = (probe.stdout ?? "").trim() === "1";
  } catch {
    // FAIL-OPEN (AI Runner Reliability PRD §8.4): a probe that could NOT
    // run must never classify a live runner as dead (duplicate-runner
    // races). Fall back to the heartbeat evidence below.
    probeFailed = true;
  }
  if (probeFailed) {
    const heartbeatAgeFallback =
      typeof meta?.heartbeat_at === "number" ? Date.now() - meta.heartbeat_at : null;
    // A fresh heartbeat is independent evidence of a live runner.
    runnerAlive = heartbeatAgeFallback !== null && heartbeatAgeFallback <= 60_000;
  }""",
    "execGet probe fail-open (heartbeat fallback)",
)

# ── E3. sched-daemon: the runner watches <dir>/cancel, not cancel.flag ────
s = open(DAEMON).read()
n = s.count('cancel_path = exec_dir + "/cancel.flag"')
if n == 0:
    print("MISS sched-daemon cancel paths")
    sys.exit(1)
s = s.replace(
    'cancel_path = exec_dir + "/cancel.flag"',
    'cancel_path = exec_dir + "/cancel"  # the runner watches <dir>/cancel (the old ".flag" name was invisible to it)',
)
open(DAEMON, "w").write(s)
print(f"ok  [{DAEMON}] cancel filename x{n}")

print("PATCH E COMPLETE")
