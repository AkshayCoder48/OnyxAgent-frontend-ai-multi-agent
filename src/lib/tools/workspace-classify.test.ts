// @vitest-environment node
import { describe, expect, it } from "vitest";
import { classifyWorkspaceState } from "./workspace_sync";

describe("classifyWorkspaceState (round 9 — reset-sandbox detection)", () => {
  it("no syncable files → empty", () => {
    expect(classifyWorkspaceState([])).toBe("empty");
  });

  it("bootstrap/system files only → empty from the sync perspective (a fresh or RESET sandbox)", () => {
    // AUDIT FIX 2026-12-20: the runner's runtime files (.onyx/, the root
    // logs, headless_runner.py…) are now SYNC-EXCLUDED — they carried
    // provider keys in run.json and mutated mid-push. A sandbox holding
    // ONLY them therefore has ZERO syncable files → "empty". The reset
    // guidance still fires: resetLike = localState in ("empty", "default")
    // && cloud has files, so the model is still told to RESTORE instead of
    // rebuilding from scratch — the original contract this suite pins.
    expect(
      classifyWorkspaceState([
        "headless_runner.py",
        "agent_status.json",
        "chat_history.json",
        ".onyx/agent/run.json",
        "background.log",
        "todos.json",
      ]),
    ).toBe("empty");
  });

  it("NON-excluded bootstrap leftovers only → default (legacy sandboxes)", () => {
    // Files the system classifier knows but that are NOT sync-excluded
    // (an old sandbox state) still classify as "default".
    expect(
      classifyWorkspaceState([".gitkeep"]),
    ).toBe("default");
  });

  it("any real user content → has_work", () => {
    expect(classifyWorkspaceState(["headless_runner.py", "src/app/page.tsx"])).toBe("has_work");
    expect(classifyWorkspaceState(["notes.txt"])).toBe("has_work");
  });
});
