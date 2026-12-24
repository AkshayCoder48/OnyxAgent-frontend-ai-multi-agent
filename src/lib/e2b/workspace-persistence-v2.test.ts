import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  MemoryBackupStorageAdapter,
  createIncrementalVerifiedSnapshot,
  computeWorkspaceContentSha,
  blobKeyFor,
  pruneWorkspaceSnapshots,
  snapshotRetentionPolicy,
  HuggingFaceDatasetBackupAdapter,
  type WorkspaceFileEntry,
} from "./workspace-backup";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

function entry(path: string, sha: string, size = 10): WorkspaceFileEntry {
  return { path, size, mtimeMs: 0, sha256: sha };
}

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_A2 = "c".repeat(64);
const SHA_C = "d".repeat(64);

/** Counting adapter wrapper — tracks every byte handed to storage. */
function countingAdapter(base = new MemoryBackupStorageAdapter()) {
  const calls: Array<{ key: string; bytes: number }> = [];
  const adapter = {
    ...base,
    get backendName() {
      return base.backendName;
    },
    putObject: async (key: string, data: Uint8Array) => {
      calls.push({ key, bytes: data.byteLength });
      return base.putObject(key, data);
    },
    getObject: (key: string) => base.getObject(key),
    listKeys: (prefix: string, limit?: number) => base.listKeys(prefix, limit),
    deleteObjects: (keys: string[]) => base.deleteObjects(keys),
    calls,
    objects: base.objects,
  };
  return adapter as typeof adapter & { calls: typeof calls };
}

async function push(
  adapter: ReturnType<typeof countingAdapter>,
  files: WorkspaceFileEntry[],
  readWorkspaceFile: (p: string) => Promise<Uint8Array> = async () => new Uint8Array([1, 2, 3]),
  now = Date.now(),
) {
  return await createIncrementalVerifiedSnapshot({
    adapter,
    workspaceKey: "ws-v2-test",
    sandboxId: "sbx_test",
    files,
    readWorkspaceFile,
    trigger: "periodic",
    now,
  });
}

describe("Workspace Persistence v2 — incremental content-addressed snapshots", () => {
  it("deterministic content hash: mtimes are excluded, content is king", () => {
    const a = [{ path: "x", sha256: SHA_A }];
    const b = [{ path: "x", sha256: SHA_A }];
    const touched = [{ path: "x", sha256: SHA_A }].map((f) => ({ ...f, mtimeMs: 999999 }));
    expect(computeWorkspaceContentSha(a)).toBe(computeWorkspaceContentSha(b));
    // A mere mtime change must NOT mint a new snapshot generation.
    expect(computeWorkspaceContentSha([{ path: "x", sha256: SHA_A, mtimeMs: 0 }])).toBe(
      computeWorkspaceContentSha(touched as WorkspaceFileEntry[]),
    );
    expect(computeWorkspaceContentSha(a)).not.toBe(computeWorkspaceContentSha([{ path: "x", sha256: SHA_A2 }]));
  });

  it("NO-OP dedup actually fires: an unchanged workspace uploads NOTHING (the gzip-clock bug is gone)", async () => {
    const adapter = countingAdapter();
    const first = await push(adapter, [entry("a.js", SHA_A), entry("b.js", SHA_B)]);
    expect(first.ok).toBe(true);
    expect(first.noOp).toBeFalsy();
    const uploadsAfterFirst = adapter.calls.length;
    expect(uploadsAfterFirst).toBeGreaterThan(0);

    // Identical content (even with different mtimes) → no new snapshot,
    // no uploads, no new manifest — the active pointer stays as-is.
    const second = await push(adapter, [
      { ...entry("a.js", SHA_A), mtimeMs: 12345 },
      { ...entry("b.js", SHA_B), mtimeMs: 99999 },
    ]);
    expect(second.ok).toBe(true);
    expect(second.noOp).toBe(true);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(adapter.calls.length).toBe(uploadsAfterFirst); // ZERO new uploads
  });

  it("INCREMENTAL: one changed + one new file → only those blobs upload (unchanged files never re-upload)", async () => {
    const adapter = countingAdapter();
    await push(adapter, [entry("a.js", SHA_A), entry("b.js", SHA_B)]);
    const uploadsAfterFirst = adapter.calls.length;

    // a.js changed, b.js unchanged, c.js is new.
    const second = await push(adapter, [
      entry("a.js", SHA_A2),
      entry("b.js", SHA_B),
      entry("c.js", SHA_C),
    ]);
    expect(second.ok).toBe(true);
    expect(second.noOp).toBeFalsy();

    // ONLY the second push's uploads count.
    const uploadedKeys = adapter.calls
      .slice(uploadsAfterFirst)
      .map((c) => c.key)
      .filter((k) => k.includes("/blobs/"));
    expect(uploadedKeys).toContain(blobKeyFor("ws-v2-test", SHA_A2));
    expect(uploadedKeys).toContain(blobKeyFor("ws-v2-test", SHA_C));
    // b.js's blob was uploaded in snapshot 1 only — never again.
    const bCount = uploadedKeys.filter((k) => k === blobKeyFor("ws-v2-test", SHA_B)).length;
    expect(bCount).toBe(0);
  });

  it("a missing previous manifest degrades to a full blob upload (v1 pointer → v2)", async () => {
    const adapter = countingAdapter();
    // First-ever v2 push: no pointer at all.
    const first = await push(adapter, [entry("a.js", SHA_A)]);
    expect(first.ok).toBe(true);
    expect(first.noOp).toBeFalsy();
    expect(adapter.calls.some((c) => c.key.includes("/blobs/"))).toBe(true);
  });

  it("deleted files leave the manifest (REPLACE, not OVERRIDE — b.js is gone from snapshot 2)", async () => {
    const adapter = countingAdapter();
    await push(adapter, [entry("a.js", SHA_A), entry("b.js", SHA_B)]);
    const second = await push(adapter, [entry("a.js", SHA_A2)]);
    expect(second.ok).toBe(true);
    const manifest = JSON.parse(
      new TextDecoder().decode(
        adapter.objects.get(`workspaces/ws-v2-test/snapshots/${second.snapshotId}/manifest.json`)!,
      ),
    ) as { files: Array<{ path: string }> };
    expect(manifest.files.map((f) => f.path).sort()).toEqual(["a.js"]);
  });
});

describe("Snapshot retention + garbage collection", () => {
  it("keeps the active snapshot + N most recent; deletes the rest (bounded growth)", async () => {
    const adapter = countingAdapter();
    let t = Date.now();
    // 15 distinct generations (> keepRecent default 10).
    for (let i = 0; i < 15; i++) {
      const res = await push(
        adapter,
        [entry("a.js", "e".repeat(63) + String(i % 10))],
        async () => new Uint8Array([i]),
        t,
      );
      expect(res.ok).toBe(true);
      t += 60_000;
    }
    const gc = await pruneWorkspaceSnapshots(adapter, "ws-v2-test", {
      policy: { ...snapshotRetentionPolicy(), keepRecent: 5, keepDailyDays: 0 },
    });
    expect(gc.ok).toBe(true);
    expect(gc.deletedSnapshots.length).toBeGreaterThanOrEqual(9);
    expect(gc.retained.length).toBeLessThanOrEqual(6); // active + 5 recent
  });

  it("NEVER deletes the active snapshot; blobs shared with retained snapshots survive", async () => {
    const adapter = countingAdapter();
    await push(adapter, [entry("shared.js", SHA_A)]);
    await push(adapter, [entry("shared.js", SHA_A), entry("other.js", SHA_B)]);

    const gc = await pruneWorkspaceSnapshots(adapter, "ws-v2-test", {
      policy: { ...snapshotRetentionPolicy(), keepRecent: 1, keepDailyDays: 0 },
    });
    expect(gc.ok).toBe(true);
    expect(gc.retained.length).toBeGreaterThanOrEqual(1);
    // The active snapshot's manifest must still be readable.
    const pointer = JSON.parse(
      new TextDecoder().decode(adapter.objects.get("workspaces/ws-v2-test/latest.json")!),
    ) as { snapshotId: string };
    expect(adapter.objects.get(`workspaces/ws-v2-test/snapshots/${pointer.snapshotId}/manifest.json`))
      .toBeTruthy();
    expect(gc.deletedSnapshots).not.toContain(pointer.snapshotId);
  });

  it("aborts safely when a manifest is unreadable (fail-safe, never blind deletion)", async () => {
    const adapter = countingAdapter();
    // Two DISTINCT generations (identical content would no-op → 1 snapshot).
    await push(adapter, [entry("a.js", SHA_A), entry("b.js", SHA_B)]);
    await push(adapter, [entry("a.js", SHA_A2), entry("b.js", SHA_B), entry("c.js", SHA_C)]);
    const keys = [...adapter.objects.keys()].filter((k) => k.endsWith("/manifest.json"));
    expect(keys.length).toBe(2);
    // Corrupt the NEWEST (active) manifest — the worst case.
    const last = keys[keys.length - 1];
    adapter.objects.set(last, new TextEncoder().encode("{corrupt"));
    const gc = await pruneWorkspaceSnapshots(adapter, "ws-v2-test", {
      policy: { ...snapshotRetentionPolicy(), keepRecent: 1, keepDailyDays: 0 },
    });
    expect(gc.ok).toBe(false); // aborted
    expect(gc.deletedSnapshots).toEqual([]); // nothing destroyed
  });
});

describe("Rate-limit protection (PRD §4.5)", () => {
  it("a 429 with Retry-After is retried with backoff and succeeds — never an infinite loop", async () => {
    let attempts = 0;
    const flaky = {
      backendName: "memory" as const,
      objects: new Map<string, Uint8Array>(),
      putObject: async (key: string, data: Uint8Array) => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error("HuggingFace commit failed (429): too many requests"), {
            status: 429,
            retryAfterMs: 10,
          });
        }
        flaky.objects.set(key, new Uint8Array(data));
      },
      getObject: async (key: string) => flaky.objects.get(key) ?? null,
      listKeys: async () => [] as string[],
      deleteObjects: async () => undefined,
    };
    const res = await createIncrementalVerifiedSnapshot({
      adapter: flaky,
      workspaceKey: "ws-429",
      sandboxId: "sbx",
      files: [entry("a.js", SHA_A)],
      readWorkspaceFile: async () => new Uint8Array([9]),
      trigger: "periodic",
      retryDelayMs: 5,
    });
    expect(res.ok).toBe(true);
    expect(attempts).toBeGreaterThanOrEqual(2);
  });
});

describe("HF adapter deleteObjects wire format (verified record shape)", () => {
  it("sends deletedFile NDJSON records on the commit endpoint", async () => {
    const bodies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const adapter = new HuggingFaceDatasetBackupAdapter({ token: "t", repo: "user/repo" });
      await adapter.deleteObjects(["workspaces/ws/snapshots/snap_1/manifest.json"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(bodies).toHaveLength(1);
    const lines = bodies[0].split("\n").map((l) => JSON.parse(l) as { key: string; value: Record<string, string> });
    expect(lines[0].key).toBe("header");
    expect(lines[1]).toEqual({
      key: "deletedFile",
      value: { path: "workspaces/ws/snapshots/snap_1/manifest.json" },
    });
  });
});

describe("Reliability fixes — source contracts (bridge, runner, orchestration)", () => {
  it("bridge: dedup check runs BEFORE the ack; replays re-deliver the cached result", () => {
    const src = read("src/lib/agent/browser-tool-bridge.ts");
    const fn = src.slice(
      src.indexOf("export async function handleBrowserToolCall"),
      src.indexOf("const writeBack ="),
    );
    const dedupAt = fn.indexOf("isBridgeDone(dedupKey)");
    const ackAt = fn.indexOf('".ack.json"');
    expect(dedupAt).toBeGreaterThan(-1);
    expect(ackAt).toBeGreaterThan(dedupAt);
    expect(fn).toContain("getCachedBridgeResult(dedupKey)");
  });

  it("bridge: the done marker is only set after a successful write-back (never on a swallowed failure)", () => {
    const src = read("src/lib/agent/browser-tool-bridge.ts");
    const exec = src.slice(
      src.indexOf("const timeoutMs = bridgeHandlerTimeoutMs"),
      src.lastIndexOf("recordApprovalOutcome"),
    );
    // The success contract: an AWAITED write-back immediately before the
    // done marker (both payload variants).
    expect(exec).toContain("await writeBack(payload);\n      markBridgeDone(dedupKey, payload);");
    expect(exec).toContain("await writeBack(payload);\n        delivered = true;");
    // The old swallow-pattern is gone: no fire-and-forget writeBack
    // followed by an unconditional markBridgeDone.
    expect(exec).not.toMatch(/writeBack\([^)]*\)\.catch\(\(\) => \{\}\);\s*\n\s*markBridgeDone/);
    // Every failure branch explicitly REFUSES to mark done.
    expect(exec.split("do NOT mark done").length - 1).toBeGreaterThanOrEqual(2);
  });

  it("runner: timed-out bridge calls keep their result slot and late results are reaped", () => {
    const src = read("src/lib/e2b/headless-agent.ts");
    expect(src).toContain("_record_pending_bridge_call(token, name, call_id, deadline)");
    expect(src).toContain("def reap_late_bridge_results(messages):");
    expect(src).toContain("reap_late_bridge_results(messages)");
    expect(src).toContain("if timed_out:");
    expect(src).toContain("bridge.result_late");
  });

  it("runner: no silent stops — fatal exceptions write meta + result with a stop reason", () => {
    const src = read("src/lib/e2b/headless-agent.ts");
    const mainBlock = src.slice(src.indexOf('if __name__ == "__main__":'));
    expect(mainBlock).toContain('write_result("failed"');
    expect(mainBlock).toContain("UNKNOWN_EXECUTION_FAILURE");
    expect(mainBlock).toContain("RUNNER_CRASHED");
  });

  it("runner: round-budget exhaustion persists its stop reason", () => {
    const src = read("src/lib/e2b/headless-agent.ts");
    expect(src).toContain('stop_reason=("MAX_ITERATIONS_REACHED" if failure_code == "round_budget" else None)');
    expect(src).toContain("round_budget_exhausted");
  });

  it("orchestration: hydrate never overwrites fresher sandbox state (stale-mirror guard)", () => {
    const src = read("src/lib/e2b/exec-recovery-manager.ts");
    expect(src).toContain("recovery.fresher_sandbox_state_kept");
    expect(src).toContain("sandboxIsFresher");
    expect(src).toContain("hydrateState = false");
  });

  it("orchestration: failed liveness probes no longer classify live runners as dead", () => {
    const rec = read("src/lib/e2b/exec-recovery-manager.ts");
    const probe = rec.slice(rec.indexOf("async function probeRunnerAlive"), rec.indexOf("async function readSandboxJson"));
    expect(probe).toContain("return true;");
    expect(probe).not.toContain("return false;");
    const ctrl = read("src/lib/e2b/exec-controller.ts");
    expect(ctrl).toContain("probeFailed");
    expect(ctrl).toContain("heartbeatAgeFallback");
  });

  it("sched-daemon: the cooperative cancel uses the filename the runner actually watches", () => {
    const src = read("src/lib/e2b/sched-daemon.ts");
    expect(src).not.toContain('"/cancel.flag"');
    expect(src).toContain('exec_dir + "/cancel"');
  });

  it("push_workspace forwards the user's reason and the GC triggers are wired", () => {
    const tool = read("src/lib/tools/workspace_sync.ts");
    expect(tool).toContain("reason: (args.reason as string | undefined)?.trim().slice(0, 200)");
    expect(tool).toContain("sessionId: ctx.conversationId");
    const sched = read("src/lib/e2b/workspace-checkpoint-scheduler.ts");
    expect(sched).toContain("scheduleSnapshotGcIfDue");
    const route = read("src/app/api/e2b/sandbox/route.ts");
    expect(route).toContain("scheduleSnapshotGcIfDue");
  });
});
