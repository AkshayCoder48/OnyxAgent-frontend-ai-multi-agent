/**
 * Consecutive-group presentation registry (MASTER PRD §12 + PRD2 §3) —
 * the aggregated resting/active labels and the stable step identities.
 */
import { describe, it, expect } from "vitest";
import {
  timelineStepFor,
  toolGroupRestingLabel,
  toolGroupActiveLabel,
} from "@/lib/agent-tool-steps";
import type { ToolCall } from "@/types";

const tc = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id,
  name,
  args,
  status: "completed",
});

describe("toolGroupRestingLabel — aggregated group labels (§12.1)", () => {
  it("aggregates by family: 'Read 2 Files · Ran 3 Commands'", () => {
    const calls = [
      tc("1", "read_file", { path: "a.ts" }),
      tc("2", "read_file", { path: "b.ts" }),
      tc("3", "run_terminal", { command: "pnpm vitest" }),
      tc("4", "run_terminal", { command: "pnpm lint" }),
      tc("5", "run_terminal", { command: "pnpm build" }),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Read 2 Files · Ran 3 Commands");
  });

  it("mass nouns count with ×N: 'Searched Web · Read 2 Files'", () => {
    const calls = [
      tc("1", "web_search", { query: "x" }),
      tc("2", "read_file", { path: "a.ts" }),
      tc("3", "read_file", { path: "b.ts" }),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Searched Web · Read 2 Files");
  });

  it("single-countable reads naturally: 'Read 1 File'", () => {
    expect(toolGroupRestingLabel([tc("1", "read_file", { path: "a" })])).toBe("Read 1 File");
    expect(toolGroupRestingLabel([tc("1", "run_terminal", {})])).toBe("Ran 1 Command");
  });

  it("PRD2 §3 workspace vocabulary: '2 Workspace Push · 3 Workspace Retrieve'", () => {
    const calls = [
      tc("1", "push_workspace", {}),
      tc("2", "push_workspace", {}),
      tc("3", "retrieve_workspace", {}),
      tc("4", "retrieve_workspace", {}),
      tc("5", "retrieve_workspace", {}),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("2 Workspace Push · 3 Workspace Retrieve");
  });

  it("singular workspace ops keep the PRD2 phrasing", () => {
    expect(toolGroupRestingLabel([tc("1", "push_workspace", {})])).toBe("1 Workspace Push");
    expect(toolGroupRestingLabel([tc("1", "retrieve_workspace", {})])).toBe(
      "1 Workspace Retrieve",
    );
  });

  it("caps at three segments and summarizes the rest with +N more", () => {
    const calls = [
      tc("1", "read_file", {}),
      tc("2", "web_search", {}),
      tc("3", "run_terminal", {}),
      tc("4", "edit_file", {}),
      tc("5", "screenshot", {}),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Read 1 File · Searched Web · Ran 1 Command · +2 more");
  });

  it("deduplicates replayed tool_call_ids — replays never inflate the label (§24)", () => {
    const a = tc("1", "read_file", {});
    const replay = { ...a };
    expect(toolGroupRestingLabel([a, replay, tc("2", "read_file", {})])).toBe(
      "Read 2 Files",
    );
  });

  it("pre-emit placeholders (pending-<n>) never count (§23)", () => {
    expect(
      toolGroupRestingLabel([
        tc("1", "read_file", {}),
        { ...tc("", "pending-0"), name: "pending-0" },
      ]),
    ).toBe("Read 1 File");
  });

  it("umbrella calls aggregate under their resolved action (files → read_file)", () => {
    const calls = [
      { id: "1", name: "files", args: { action: "read_file", path: "a" }, status: "completed" } as ToolCall,
      { id: "2", name: "files", args: { action: "read_file", path: "b" }, status: "completed" } as ToolCall,
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Read 2 Files");
  });

  it("unmapped tools still get a plain, human label — never a raw identifier", () => {
    const label = toolGroupRestingLabel([tc("1", "some_unknown_tool", {})]);
    expect(label).not.toContain("some_unknown_tool");
    expect(label.length).toBeGreaterThan(0);
  });
});

describe("toolGroupActiveLabel — live vocabulary (PRD1 §3)", () => {
  it("'Working · 8 actions' counts real executions", () => {
    const calls = Array.from({ length: 8 }, (_, i) => tc(`t${i}`, "run_terminal"));
    expect(toolGroupActiveLabel(calls)).toBe("Working · 8 actions");
  });

  it("singular for one action; replays deduplicated", () => {
    const a = tc("1", "run_terminal");
    expect(toolGroupActiveLabel([a])).toBe("Working · 1 action");
    expect(toolGroupActiveLabel([a, { ...a }])).toBe("Working · 1 action");
  });

  it("empty group says just 'Working'", () => {
    expect(toolGroupActiveLabel([])).toBe("Working");
  });
});

describe("timelineStepFor — stable step identities (§5)", () => {
  it("the step id IS the tool_call_id — never an array index", () => {
    const step = timelineStepFor(tc("call-xyz", "read_file", { path: "a.ts" }));
    expect(step.id).toBe("call-xyz");
    expect(step.verb).toBe("Read");
    expect(step.chip).toBe("a.ts");
  });

  it("every registered tool maps to a verb+chip+icon, never a wrench for everything", () => {
    const names = [
      "run_python",
      "run_terminal",
      "web_search",
      "edit_file",
      "create_file",
      "delete_file",
      "list_files",
      "ocr_document",
    ];
    const wrench = timelineStepFor(tc("x", "totally_unknown_thing")).icon;
    for (const n of names) {
      const step = timelineStepFor(tc(`id-${n}`, n, {}));
      expect(step.verb.length).toBeGreaterThan(0);
      expect(step.chip.length).toBeGreaterThan(0);
      // Mapped tools get their own icons, not the generic fallback.
      expect(step.icon).not.toBe(wrench);
    }
  });

  it("umbrella calls resolve: files{action:edit_file} → verb Edited", () => {
    const call = {
      id: "u1",
      name: "files",
      args: { action: "edit_file", path: "x.ts" },
      status: "completed",
    } as ToolCall;
    const step = timelineStepFor(call);
    expect(step.verb).toBe("Edited");
    expect(step.chip).toBe("x.ts");
  });
});
