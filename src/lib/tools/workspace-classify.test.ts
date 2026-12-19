// @vitest-environment node
import { describe, expect, it } from "vitest";
import { classifyWorkspaceState } from "./workspace_sync";

describe("classifyWorkspaceState (round 9 — reset-sandbox detection)", () => {
  it("no syncable files → empty", () => {
    expect(classifyWorkspaceState([])).toBe("empty");
  });

  it("bootstrap/system files only → default (a fresh or RESET sandbox)", () => {
    expect(
      classifyWorkspaceState([
        "headless_runner.py",
        "agent_status.json",
        "chat_history.json",
        ".onyx/agent/run.json",
        "background.log",
        "todos.json",
      ]),
    ).toBe("default");
  });

  it("any real user content → has_work", () => {
    expect(classifyWorkspaceState(["headless_runner.py", "src/app/page.tsx"])).toBe("has_work");
    expect(classifyWorkspaceState(["notes.txt"])).toBe("has_work");
  });
});
