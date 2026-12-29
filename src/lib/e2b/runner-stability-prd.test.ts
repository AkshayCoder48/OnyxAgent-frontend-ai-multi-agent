import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { sandboxUploadPath } from "@/lib/uploads/registry";
import { claimRecoveryLease, releaseRecoveryLease } from "./exec-recovery-manager";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const ROUTE = read("src/app/api/e2b/sandbox/route.ts");
const HEADLESS = read("src/lib/e2b/headless-agent.ts");
const DETACHED_RUN = read("src/lib/agent/detached-run.ts");
const USE_CHAT = read("src/hooks/use-chat.ts");

describe("AI Runner Stability PRD — E2B-as-storage removal", () => {
  it("E2B pause/autoResume is gone: no onTimeout pause, no paused reconnect, no pause actions", () => {
    expect(ROUTE).not.toContain('onTimeout: "pause"');
    // Running-only reconnect: the paused fallback (`?? candidates[0]`) is gone.
    expect(ROUTE).not.toContain("?? candidates[0]");
    expect(ROUTE).not.toContain('case "pause"');
    expect(ROUTE).not.toContain('case "resume"');
    expect(ROUTE).not.toContain('case "exec_pause"');
    expect(ROUTE).not.toContain('case "exec_resume"');
    // Keepalive still exists (interactive UX), auto-pause does not.
    expect(ROUTE).toContain('case "keepalive"');
    const lifecycleClient = read("src/lib/e2b/lifecycle-client.ts");
    expect(lifecycleClient).not.toContain("installSandboxAutoPause");
    expect(lifecycleClient).not.toContain("sendBeacon");
  });

  it("reset TERMINATES real sandboxes (not just the cache entry)", () => {
    const resetCase = ROUTE.slice(ROUTE.indexOf('case "reset"'), ROUTE.indexOf('case "restart"'));
    expect(resetCase).toContain("Sandbox.list");
    expect(resetCase).toContain("sb.kill()");
    expect(resetCase).toContain("dropCacheEntriesForSandbox");
  });

  it("restart no longer restores client OPFS backup files (legacy E2B-side recovery)", () => {
    const restartCase = ROUTE.slice(
      ROUTE.indexOf('case "restart"'),
      ROUTE.indexOf('case "fresh_sandbox"'),
    );
    expect(restartCase).not.toContain("backupFiles");
  });

  it("rotation is HF-first: the E2B→E2B tar transfer only runs when NO storage is configured", () => {
    const rotate = ROUTE.slice(
      ROUTE.indexOf("async function performRotation"),
      ROUTE.indexOf("interface RequestBody"),
    );
    expect(rotate).toContain("durableConfigured");
    expect(rotate).toContain("if (oldSandbox && !durableConfigured)");
  });

  it("the runner resumes ONLY within one exec's own directory (no global chat_history resume)", () => {
    // can_resume is gated on EXEC_ID — a run without an exec_id (the legacy
    // global-lane) ALWAYS starts fresh.
    const gate = HEADLESS.slice(
      HEADLESS.indexOf("can_resume = ("),
      HEADLESS.indexOf("start_round = 1"),
    );
    expect(gate).toContain("bool(EXEC_ID)");
    expect(gate).toContain("resume_from_checkpoint");
  });
});

describe("AI Runner Stability PRD — Settings: Start a New Sandbox", () => {
  it("fresh_sandbox action: kills other sandboxes honestly, restores workspace from HF", () => {
    const fresh = ROUTE.slice(
      ROUTE.indexOf('case "fresh_sandbox"'),
      ROUTE.indexOf('case "kill_all"'),
    );
    expect(fresh).toContain("pending"); // termination-pending — never claimed killed
    expect(fresh).toContain("ONYX_APP_TAG"); // never touches non-Onyx sandboxes
    expect(fresh).toContain("createAndCacheSandbox"); // HF restore-on-create
    expect(fresh).toContain('state as string) !== "running"'); // skips paused
  });

  it("the Settings section + confirm dialog + client slot clearing exist", () => {
    const section = read("src/components/settings/e2b-sandbox-panel.tsx");
    expect(section).toContain("fresh_sandbox");
    expect(section).toContain("ConfirmDialog");
    expect(section).toContain("clearSandboxIdSlots");
    expect(read("src/components/settings/settings-page.tsx")).toContain('id: "sandbox"');
  });
});

describe("AI Runner Stability PRD — runner continuation", () => {
  it("the Dexie row carries the run config and recovery passes it as fallbackRunConfig", () => {
    expect(DETACHED_RUN).toContain("run_config: config");
    expect(DETACHED_RUN).toContain("fallbackRunConfig: (row.run_config ?? null)");
    const db = read("src/lib/db/index.ts");
    expect(db).toContain("run_config?: Record<string, unknown> | null;");
  });

  it("claimRecoveryLease blocks a concurrent second recovery until released", () => {
    const id = "x_leasetest0001";
    releaseRecoveryLease(id);
    expect(claimRecoveryLease(id)).toBe(true); // first recovery proceeds
    expect(claimRecoveryLease(id)).toBe(false); // concurrent second blocked
    releaseRecoveryLease(id);
    expect(claimRecoveryLease(id)).toBe(true); // re-claimable after settle
    releaseRecoveryLease(id);
  });

  it("the periodic workspace checkpoint loop also syncs exec mirrors (tab-closed safe)", () => {
    const sched = read("src/lib/e2b/workspace-checkpoint-scheduler.ts");
    expect(sched).toContain("syncActiveExecMirrors");
    const recovery = read("src/lib/e2b/exec-recovery-manager.ts");
    expect(recovery).toContain("export async function syncActiveExecMirrors");
  });
});

describe("AI Runner Stability PRD — uploads reach the AI", () => {
  it("staged paths are collision-safe: same filename, different file ids → different paths", () => {
    const a = sandboxUploadPath({ fileId: "fid_one", filename: "report.pdf" });
    const b = sandboxUploadPath({ fileId: "fid_two", filename: "report.pdf" });
    expect(a).toBe("uploads/fid_one/report.pdf");
    expect(b).toBe("uploads/fid_two/report.pdf");
    expect(a).not.toBe(b);
  });

  it("staged paths sanitize traversal and control characters", () => {
    // Leading dot-runs collapse to "_" (no ".." start), slashes/backslashes
    // and control chars become "_" — the result can never traverse.
    const traversed = sandboxUploadPath({ fileId: "f1", filename: "../../etc/passwd" });
    expect(traversed.startsWith("uploads/f1/")).toBe(true);
    // The FILENAME segment (after the staged prefix) contains no path
    // separators — it can never traverse out of the uploads dir.
    const segment = traversed.slice("uploads/f1/".length);
    expect(segment.includes("/")).toBe(false);
    expect(segment.startsWith(".")).toBe(false);
    expect(traversed).toBe("uploads/f1/__.._etc_passwd");
    expect(sandboxUploadPath({ fileId: "f2", filename: "a/b\\c.txt" })).toBe(
      "uploads/f2/a_b_c.txt",
    );
    expect(sandboxUploadPath({ fileId: "f3", filename: "" })).toBe("uploads/f3/file");
  });

  it("staging is gated on the EFFECTIVE key and AWAITED before the detached dispatch", () => {
    const mirrorBlock = USE_CHAT.slice(
      USE_CHAT.indexOf("STAGE ATTACHED FILES"),
      USE_CHAT.indexOf("// Build the runtime options"),
    );
    // PRD §5 (round-start latency): the effective key resolves ONCE per
    // send (e2bKeyPromise, started just above the staging block) and the
    // mirror AWAITS that same resolution — the old block re-resolved
    // getEffectiveE2BKey itself.
    expect(USE_CHAT).toContain("e2bKeyPromise");
    expect(mirrorBlock).toContain("await e2bKeyPromise");
    expect(mirrorBlock).toContain("await Promise.all");
    // The vault-only gate is gone from the staging path.
    expect(mirrorBlock).not.toContain("getDecryptedSandboxKey");
  });

  it("the runner's system prompt documents the uploads access paths", () => {
    expect(USE_CHAT).toContain("uploads/<file_id>/<original-name>");
    // MODERNIZED: Onyx.md (rewritten in the persistence rework, 5872538) now
    // documents the registry-based access — read_uploaded_file by
    // name/file_id + the stable-file_id listing — instead of the old
    // staged-path spelling.
    const onyxMd = read("src/lib/agent/onyx-md.ts");
    expect(onyxMd).toContain("**read_uploaded_file**");
    expect(onyxMd).toContain("**list_uploaded_files**");
    expect(onyxMd).toContain("stable \\`file_id\\`s");
  });

  it("batch_write_bytes returns per-file byte counts (staging verification)", () => {
    expect(ROUTE).toContain("results.push({ path: f.path, bytes: bytes.byteLength })");
  });
});
