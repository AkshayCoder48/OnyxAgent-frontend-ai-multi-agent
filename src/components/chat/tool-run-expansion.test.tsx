// @vitest-environment jsdom
// The shared expansion machine wired through ToolRunTimeline (Critical PRD
// 2026-12-30 §5B/§5C/§5D): settled groups stay collapsed, clicks open
// manually, LIVE groups auto-expand, manual collapse survives live growth.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { ToolRunTimeline } from "@/components/chat/tool-run-timeline";
import { useActivityExpansionStore } from "@/stores/activity-expansion-store";
import type { ToolCall } from "@/types";

const mk = (id: string, name: string, status: string): ToolCall =>
  ({ id, name, args: {}, status, result: "{}" }) as unknown as ToolCall;

describe("tool group expansion — the shared machine (2026-12-30)", () => {
  beforeEach(() => {
    cleanup();
    useActivityExpansionStore.getState().resetExpansion();
  });

  it("a SETTLED group stays collapsed (registration is not growth); a click opens it", async () => {
    const calls = [mk("tc-a", "web_search", "completed"), mk("tc-b", "web_fetch", "completed")];
    const { container } = render(
      React.createElement(ToolRunTimeline, {
        calls,
        turnLive: false,
        isLastGroup: false,
        groupKey: "g1",
      }),
    );
    const g = container.querySelector("[data-tool-run-timeline]")!;
    expect(g).toBeTruthy();
    const trigger = g.querySelector<HTMLElement>("[data-slot='collapsible-trigger']")!;
    expect(trigger).toBeTruthy();
    // Settled: the initial signature registration NEVER opens the group.
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(
        g.querySelector("[data-slot='collapsible-trigger']")!.getAttribute("aria-expanded"),
      ).toBe("true");
    });
    expect(g.querySelectorAll("[data-tool-run-step]").length).toBe(2);
  });

  it("a LIVE group auto-expands via the machine (§5B); manual collapse STICKS (§5C)", async () => {
    const calls = [mk("tc-c", "web_search", "running"), mk("tc-d", "web_fetch", "running")];
    const { container, rerender } = render(
      React.createElement(ToolRunTimeline, {
        calls,
        turnLive: true,
        isLastGroup: true,
        groupKey: "g2",
      }),
    );
    await waitFor(() => {
      const g = container.querySelector("[data-tool-run-timeline]")!;
      expect(
        g.querySelector("[data-slot='collapsible-trigger']")!.getAttribute("aria-expanded"),
      ).toBe("true");
    });
    // §5C: the user manually collapses — live events must NOT reopen it.
    const g = container.querySelector("[data-tool-run-timeline]")!;
    fireEvent.click(g.querySelector<HTMLElement>("[data-slot='collapsible-trigger']")!);
    await waitFor(() => {
      expect(
        g.querySelector("[data-slot='collapsible-trigger']")!.getAttribute("aria-expanded"),
      ).toBe("false");
    });
    // A genuinely NEW call joins the live group (growth) — the fold stays
    // closed because manual-closed ALWAYS wins (§5C precedence).
    const grown = [calls[0]!, calls[1]!, mk("tc-e", "run_terminal", "pending")];
    rerender(
      React.createElement(ToolRunTimeline, {
        calls: grown,
        turnLive: true,
        isLastGroup: true,
        groupKey: "g2",
      }),
    );
    // Flush any auto notifications.
    await new Promise((r) => setTimeout(r, 50));
    expect(
      g.querySelector("[data-slot='collapsible-trigger']")!.getAttribute("aria-expanded"),
    ).toBe("false");
  });
});
