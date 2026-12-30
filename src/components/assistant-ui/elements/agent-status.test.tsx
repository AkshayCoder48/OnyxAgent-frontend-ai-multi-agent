// @vitest-environment jsdom
/**
 * AgentStatus — the Pause removal (user directive: "remove pause button
 * and keep stop button only"). The trailing Pause/Run-again icon button
 * is GONE: the pill is pure status (glyph + label + elapsed). Stop lives
 * in the composer, which this element never duplicated.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AgentStatus } from "./agent-status";

describe("AgentStatus — no Pause control (Stop-only execution UI)", () => {
  it("renders no button at all while working", () => {
    render(<AgentStatus state="working" label="Refactoring composer" elapsed="0:04" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Refactoring composer")).toBeTruthy();
    expect(screen.getByText("0:04")).toBeTruthy();
  });

  it("renders no Run-again button when done either", () => {
    render(<AgentStatus state="done" label="Finished, 2 files changed" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Finished, 2 files changed")).toBeTruthy();
  });

  it("renders no waiting-state button", () => {
    render(<AgentStatus state="waiting" label="Waiting for approval" elapsed="3s" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
