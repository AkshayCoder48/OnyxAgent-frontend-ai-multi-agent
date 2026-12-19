/**
 * Consecutive-group presentation registry (MASTER PRD §12 + user directive
 * 2026-12-19: "Ran"-limited group vocabulary) — the group/single labels,
 * the stable step identities, and the single-call card rule.
 */
import { describe, it, expect } from "vitest";
import {
  timelineStepFor,
  toolGroupRestingLabel,
  toolRunRestingLabel,
  toolSingleCallLabel,
  toolCallNeedsCard,
} from "@/lib/agent-tool-steps";
import type { ToolCall } from "@/types";

const tc = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id,
  name,
  args,
  status: "completed",
});

describe("toolGroupRestingLabel — 'Ran'-limited group labels (2026-12-19)", () => {
  it("commands and tools each count: 'Ran 3 commands · 2 tools'", () => {
    const calls = [
      tc("1", "read_file", { path: "a.ts" }),
      tc("2", "read_file", { path: "b.ts" }),
      tc("3", "run_terminal", { command: "pnpm vitest" }),
      tc("4", "run_terminal", { command: "pnpm lint" }),
      tc("5", "run_terminal", { command: "pnpm build" }),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Ran 3 commands · 2 tools");
  });

  it("tools only: 'Ran 3 tools'", () => {
    const calls = [
      tc("1", "web_search", { query: "x" }),
      tc("2", "read_file", { path: "a.ts" }),
      tc("3", "read_file", { path: "b.ts" }),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Ran 3 tools");
  });

  it("commands only (python counts as a command): 'Ran 10 commands'", () => {
    const calls = [
      ...Array.from({ length: 9 }, (_, i) => tc(`t${i}`, "run_terminal", { command: `cmd-${i}` })),
      tc("p1", "run_python", { code: "print(1)" }),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Ran 10 commands");
  });

  it("workspace ops fold into the tool count (single vocabulary)", () => {
    const calls = [
      tc("1", "push_workspace", {}),
      tc("2", "retrieve_workspace", {}),
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Ran 2 tools");
  });

  it("deduplicates replayed tool_call_ids — replays never inflate the label (§24)", () => {
    const a = tc("1", "read_file", {});
    const replay = { ...a };
    expect(toolGroupRestingLabel([a, replay, tc("2", "read_file", {})] as ToolCall[])).toBe(
      "Ran 2 tools",
    );
  });

  it("pre-emit placeholders (pending-<n>) never count (§23)", () => {
    expect(
      toolGroupRestingLabel([
        tc("1", "read_file", {}),
        { ...tc("", "pending-0"), name: "pending-0" },
      ]),
    ).toBe("Ran 1 tool");
  });

  it("umbrella calls count under their resolved action (files → read_file)", () => {
    const calls = [
      { id: "1", name: "files", args: { action: "read_file", path: "a" }, status: "completed" } as ToolCall,
      { id: "2", name: "files", args: { action: "read_file", path: "b" }, status: "completed" } as ToolCall,
    ];
    expect(toolGroupRestingLabel(calls)).toBe("Ran 2 tools");
  });

  it("unmapped tools still get a plain, human label — never a raw identifier", () => {
    const label = toolGroupRestingLabel([tc("1", "some_unknown_tool", {})]);
    expect(label).not.toContain("some_unknown_tool");
    expect(label).toBe("Ran 1 tool");
  });
});

describe("toolSingleCallLabel / toolRunRestingLabel — lone-call labels (2026-12-19)", () => {
  it("a lone command shows its preview: 'Ran cd /tmp && timeout 60 …'", () => {
    expect(
      toolSingleCallLabel(tc("1", "run_terminal", { command: "cd /tmp && timeout 60 python3 -c \"import os\"" })),
    ).toBe("Ran cd /tmp && timeout 60 python3 -c \"impor…");
  });

  it("a lone command without args counts itself", () => {
    expect(toolSingleCallLabel(tc("1", "run_terminal", {}))).toBe("Ran 1 command");
  });

  it("a lone tool names itself: 'Ran Read Uploaded File tool'", () => {
    expect(toolSingleCallLabel(tc("1", "read_uploaded_file", { name: "A" }))).toBe(
      "Ran Read Uploaded File tool",
    );
    expect(toolSingleCallLabel(tc("1", "web_search", { query: "weather" }))).toBe(
      "Ran Web Search tool",
    );
  });

  it("runRestingLabel routes: 1 call → single label, N calls → counts", () => {
    expect(toolRunRestingLabel([tc("1", "read_file", { path: "a" })])).toBe(
      "Ran Read File tool",
    );
    expect(
      toolRunRestingLabel([
        tc("1", "run_terminal", { command: "ls" }),
        tc("2", "run_terminal", { command: "pwd" }),
      ]),
    ).toBe("Ran 2 commands");
  });
});

describe("toolCallNeedsCard — the single-call card rule (2026-12-19)", () => {
  it("a plain completed call does NOT get a card (no double card)", () => {
    expect(toolCallNeedsCard(tc("1", "read_uploaded_file", { name: "A" }))).toBe(false);
    expect(toolCallNeedsCard(tc("1", "read_file", { path: "a.ts" }))).toBe(false);
    expect(toolCallNeedsCard(tc("1", "web_search", { query: "x" }))).toBe(false);
  });

  it("payload tools keep their card (charts, todos, Q&A, python answers)", () => {
    expect(toolCallNeedsCard(tc("1", "create_chart", {}))).toBe(true);
    expect(toolCallNeedsCard(tc("1", "show_todo", {}))).toBe(true);
    expect(toolCallNeedsCard(tc("1", "ask_user", {}))).toBe(true);
    expect(toolCallNeedsCard(tc("1", "run_python", { code: "print(1)" }))).toBe(true);
  });

  it("the approval gate and honest failure states keep the card", () => {
    expect(toolCallNeedsCard({ ...tc("1", "run_terminal", { command: "x" }), status: "awaiting_approval" })).toBe(true);
    expect(toolCallNeedsCard({ ...tc("1", "run_terminal", { command: "x" }), status: "error" })).toBe(true);
    expect(toolCallNeedsCard({ ...tc("1", "run_terminal", { command: "x" }), status: "timed_out" })).toBe(true);
  });
});

describe("timelineStepFor — stable step identities (§5)", () => {
  it("the step id IS the tool_call_id — never an array index", () => {
    const step = timelineStepFor(tc("call-xyz", "read_file", { path: "a.ts" }));
    expect(step.id).toBe("call-xyz");
    expect(step.verb).toBe("Read");
    expect(step.chip).toBe("a.ts");
  });

  it("read_uploaded_file maps to verb Read + the file name chip (no doubled name)", () => {
    const step = timelineStepFor(tc("u1", "read_uploaded_file", { name: "notes.txt" }));
    expect(step.verb).toBe("Read");
    expect(step.chip).toBe("notes.txt");
    // The old bug: verb AND chip both rendered "Read Uploaded File".
    expect(step.chip).not.toBe("Read Uploaded File");
  });

  it("run_python chips show the code preview", () => {
    const step = timelineStepFor(tc("p1", "run_python", { code: "import requests" }));
    expect(step.verb).toBe("Ran");
    expect(step.chip).toBe("import requests");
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
