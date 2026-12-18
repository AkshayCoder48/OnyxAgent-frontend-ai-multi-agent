// @vitest-environment node
/** Auto-persist lifecycle tests (PRD §8): dirty gate, single-flight, no-throw. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Auto-persist (PRD §8) ─────────────────────────────────────────────────

const pushMock = vi.fn();
let fsVersion = 0;

vi.mock("@/lib/tools/workspace-snapshot", () => ({
  getWorkspaceFsVersion: () => fsVersion,
}));
vi.mock("@/lib/e2b/client", () => ({
  getE2BClient: () => ({ __fake: true }),
}));
vi.mock("@/lib/services", () => ({
  settingsService: {
    getDecryptedSandboxKey: async () => "e2b-key",
    get: async () => ({ sandbox_mode: "shared" }),
    update: async () => undefined,
  },
}));
vi.mock("@/stores", () => ({
  useAuthStore: { getState: () => ({ user: { id: "u1" } }) },
}));
vi.mock("@/lib/hf/workspace-creds", () => ({
  resolveHfWorkspace: async () => ({ hf: { __hf: true }, repoId: "u/onyxagent-workspace" }),
  stampHfLastPushed: vi.fn(async () => undefined),
}));
vi.mock("@/lib/hf/workspace-snapshots", () => ({
  pushWorkspaceSnapshot: (opts: unknown) => pushMock(opts),
}));

import { finalizeWorkspaceCheckpoint, markPersistedClean, workspaceDirtySinceLastPersist } from "./auto-persist";

describe("auto-persist", () => {
  beforeEach(() => {
    pushMock.mockReset();
    fsVersion = 0;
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
});
