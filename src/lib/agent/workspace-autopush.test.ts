// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Workspace auto-push coordinator — automatic cloud persistence (PRD §9).
 * Mutations → quiet-window debounce → ONE verified push (never a push
 * mid-write), status transitions surfaced through the store, version-gated
 * so an unchanged workspace never re-pushes.
 */

const pushHandler = vi.fn();

vi.mock("@/lib/tools/registry", () => ({
  getTool: (name: string) =>
    name === "push_workspace" ? { handler: pushHandler } : undefined,
}));

vi.mock("@/stores", () => ({
  useAuthStore: { getState: () => ({ user: { id: "u1" } }) },
}));

import {
  installWorkspaceAutoPush,
  scheduleWorkspaceAutoPush,
  useWorkspacePersistence,
} from "@/lib/agent/workspace-autopush";
import { bumpWorkspaceVersion } from "@/lib/tools/workspace-snapshot";

describe("workspace auto-push coordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pushHandler.mockReset();
    pushHandler.mockResolvedValue({ ok: true, updatedFiles: 2, unchangedFiles: 1, syncedFiles: 3 });
    useWorkspacePersistence.getState().set({
      status: "idle",
      lastPushedAt: null,
      lastError: null,
      lastSummary: null,
    });
  });

  it("schedules a push after the quiet window when a file mutation happens", async () => {
    installWorkspaceAutoPush();
    bumpWorkspaceVersion(); // a file-mutating tool succeeded

    expect(useWorkspacePersistence.getState().status).toBe("pending");
    // Nothing pushed before the quiet window elapses (never mid-write).
    expect(pushHandler).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(pushHandler).toHaveBeenCalledTimes(1);
    expect(useWorkspacePersistence.getState().status).toBe("completed");
    expect(useWorkspacePersistence.getState().lastPushedAt).not.toBeNull();
    expect(useWorkspacePersistence.getState().lastSummary).toContain("2 updated");
  });

  it("never pushes when the workspace has not changed (version gate)", async () => {
    installWorkspaceAutoPush();
    // No mutation → no push.
    scheduleWorkspaceAutoPush("manual check");
    // (version 0 === lastPushedVersion 0 after a successful push of v0)
    await vi.advanceTimersByTimeAsync(15_000);
    expect(pushHandler).not.toHaveBeenCalled();
  });

  it("coalesces a burst of mutations into ONE push", async () => {
    installWorkspaceAutoPush();
    for (let i = 0; i < 20; i++) {
      bumpWorkspaceVersion(); // 20 writes in a burst
      await vi.advanceTimersByTimeAsync(2_000); // all inside the quiet window
    }
    await vi.advanceTimersByTimeAsync(15_000);
    expect(pushHandler).toHaveBeenCalledTimes(1);
  });

  it("schedules a follow-up when files change DURING the push", async () => {
    installWorkspaceAutoPush();
    bumpWorkspaceVersion();
    await vi.advanceTimersByTimeAsync(14_999);
    // A write lands while the push is about to start → version moved again.
    pushHandler.mockImplementation(async () => {
      bumpWorkspaceVersion(); // mutation mid-push
      return { ok: true, updatedFiles: 1, unchangedFiles: 0, syncedFiles: 1 };
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(pushHandler).toHaveBeenCalledTimes(1);
    // The coordinator noticed the mid-push change and schedules a follow-up.
    expect(useWorkspacePersistence.getState().status).toBe("pending");
    await vi.advanceTimersByTimeAsync(15_100);
    expect(pushHandler).toHaveBeenCalledTimes(2);
  });

  it("marks a failed push honestly (never fakes success)", async () => {
    installWorkspaceAutoPush();
    bumpWorkspaceVersion();
    pushHandler.mockResolvedValue({
      ok: false,
      status: "error",
      errors: [{ message: "KV_WRITE_FAILED: quota" }],
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(useWorkspacePersistence.getState().status).toBe("failed");
    expect(useWorkspacePersistence.getState().lastError).toContain("quota");
  });

  it("treats not_configured as a permanent idle state (no retry loop)", async () => {
    installWorkspaceAutoPush();
    bumpWorkspaceVersion();
    pushHandler.mockResolvedValue({
      ok: false,
      status: "not_configured",
      errors: [{ message: "no key" }],
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(useWorkspacePersistence.getState().status).toBe("idle");
  });
});
