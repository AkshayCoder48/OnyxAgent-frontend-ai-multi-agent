// @vitest-environment node
/** Auto-persist lifecycle tests (PRD §8): dirty gate, single-flight,
 *  no-throw, and the auto-commit opt-out (user directive 2026-12-20). */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Auto-persist (PRD §8) ─────────────────────────────────────────────────

const pushMock = vi.fn();
let fsVersion = 0;
// Mutable settings row — tests flip auto_workspace_persist to exercise the
// opt-out gate (vi.hoisted so the vi.mock factory can close over it).
const h = vi.hoisted(() => ({
  settings: { sandbox_mode: "shared" as string, auto_workspace_persist: true },
  hfNull: false,
}));

vi.mock("@/lib/tools/workspace-snapshot", () => ({
  getWorkspaceFsVersion: () => fsVersion,
}));
vi.mock("@/lib/e2b/client", () => ({
  getE2BClient: () => ({ __fake: true }),
}));
vi.mock("@/lib/services", () => ({
  settingsService: {
    getDecryptedSandboxKey: async () => "e2b-key",
    get: async () => h.settings,
    update: async () => undefined,
  },
}));
vi.mock("@/stores", () => ({
  useAuthStore: { getState: () => ({ user: { id: "u1" } }) },
}));
vi.mock("@/lib/hf/workspace-creds", () => ({
  resolveHfWorkspace: async () => (h.hfNull ? null : { hf: { __hf: true }, repoId: "u/onyxagent-workspace" }),
  stampHfLastPushed: vi.fn(async () => undefined),
}));
vi.mock("@/lib/hf/workspace-snapshots", () => ({
  pushWorkspaceSnapshot: (opts: unknown) => pushMock(opts),
}));

import { finalizeWorkspaceCheckpoint, markPersistedClean, workspaceDirtySinceLastPersist } from "./auto-persist";
import { getPersistStatus, resetPersistStatusForTests } from "./persist-status";

describe("auto-persist", () => {
  beforeEach(() => {
    pushMock.mockReset();
    fsVersion = 0;
    h.settings = { sandbox_mode: "shared", auto_workspace_persist: true };
    h.hfNull = false;
    resetPersistStatusForTests();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clean workspace (fsVersion matches the persisted marker) → NO push", async () => {
    fsVersion = 7;
    markPersistedClean();
    expect(workspaceDirtySinceLastPersist()).toBe(false);
    const res = await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:completed" });
    expect(res).toBeNull();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("dirty workspace → pushes once, marks clean", async () => {
    fsVersion = 7;
    pushMock.mockResolvedValue({ ok: true, status: "success", snapshotId: "s1", generation: 1 });
    const res = await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:stopped" });
    expect(res?.status).toBe("success");
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(workspaceDirtySinceLastPersist()).toBe(false);
  });

  it("single-flight: concurrent triggers coalesce into ONE push", async () => {
    fsVersion = 3;
    let release!: (v: unknown) => void;
    pushMock.mockReturnValue(
      new Promise((r) => {
        release = r;
      }),
    );
    const p1 = finalizeWorkspaceCheckpoint({ source: "auto", reason: "stop" });
    const p2 = finalizeWorkspaceCheckpoint({ source: "auto", reason: "finishExecution" });
    release({ ok: true, status: "success" });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(r1?.status).toBe("success");
    expect(r2?.status).toBe("success");
  });

  it("never throws — a failed push resolves null", async () => {
    fsVersion = 9;
    pushMock.mockRejectedValue(new Error("hub down"));
    const res = await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:failed" });
    expect(res).toBeNull();
  });

  // ── OUTCOME RECORDING (2026-12-22 "AI not pushing workspace" fix) ──────
  // Every lane outcome lands in the persist-status board so the model
  // (next-turn prompt) and the Files panel can see it.

  it("records a successful auto-save on the auto lane", async () => {
    fsVersion = 7;
    pushMock.mockResolvedValue({ ok: true, status: "success", snapshotId: "snap-42", filesChanged: 12 });
    await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:completed" });
    const s = getPersistStatus("auto");
    expect(s).not.toBeNull();
    expect(s?.ok).toBe(true);
    expect(s?.status).toBe("success");
    expect(s?.snapshotId).toBe("snap-42");
    expect(s?.filesChanged).toBe(12);
  });

  it("NO HF TOKEN: records not_configured as a FAILURE on the auto lane (no more silent off)", async () => {
    fsVersion = 7; // dirty — files exist that would be lost
    h.hfNull = true;
    const res = await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:completed" });
    expect(res).toBeNull();
    expect(pushMock).not.toHaveBeenCalled();
    const s = getPersistStatus("auto");
    expect(s).not.toBeNull();
    expect(s?.ok).toBe(false);
    expect(s?.status).toBe("not_configured");
  });

  it("a failed push records the error on the auto lane", async () => {
    fsVersion = 9;
    pushMock.mockResolvedValue({ ok: false, status: "error", errors: [{ code: "KV_WRITE_FAILED", message: "boom" }] });
    await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:completed" });
    const s = getPersistStatus("auto");
    expect(s?.ok).toBe(false);
    expect(s?.status).toBe("error");
    expect(s?.detail).toBe("boom");
  });

  it("clean workspace records a benign skipped:not_dirty (ok=true, NOT a failure)", async () => {
    fsVersion = 7;
    markPersistedClean();
    await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:completed" });
    const s = getPersistStatus("auto");
    expect(s?.ok).toBe(true);
    expect(s?.status).toBe("skipped:not_dirty");
  });

  it("AUTO-COMMIT OPT-OUT (user directive 2026-12-20): toggle off → NO push, even on a dirty workspace", async () => {
    fsVersion = 7; // dirty
    pushMock.mockResolvedValue({ ok: true, status: "success", snapshotId: "s1", generation: 1 });
    h.settings = { sandbox_mode: "shared", auto_workspace_persist: false };
    const res = await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:completed" });
    expect(res).toBeNull();
    expect(pushMock).not.toHaveBeenCalled();
    // And the workspace STAYS dirty — a later explicit push_workspace still has work to do.
    expect(workspaceDirtySinceLastPersist()).toBe(true);
  });

  it("opt-out default is ON: an unset flag still pushes (back-compat)", async () => {
    fsVersion = 7; // dirty
    pushMock.mockResolvedValue({ ok: true, status: "success", snapshotId: "s2", generation: 2 });
    h.settings = { sandbox_mode: "shared" }; // no auto_workspace_persist key at all
    const res = await finalizeWorkspaceCheckpoint({ source: "auto", reason: "execution:completed" });
    expect(res?.status).toBe("success");
    expect(pushMock).toHaveBeenCalledTimes(1);
  });
});
