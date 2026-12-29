// @vitest-environment jsdom
/**
 * MODERN TOOL UI — the supplied implementation (ZIP 2026-12-28) adapted
 * for OnyxAgent. These tests pin the PRD's behavioral promises:
 *
 *   · Worked-section separation (§6/§8): Test A (consecutive tools → ONE
 *     section), Test B (text between tools → two sections + the bubble in
 *     between), Test C (multiple text interruptions → a section per run,
 *     chronology preserved, no empty sections).
 *   · Universal tool rendering (§5): every registered tool maps to an
 *     icon family; unknown tools fall back to the generic wrench and
 *     never break rendering (Test I).
 *   · Tool states (§10): pending/running/completed/failed/cancelled
 *     map and render with the right treatments (Test G).
 *   · The trace component itself: summary row, step rows, expandable
 *     detail drawers (Parameters/Output, Reasoning Trace), running
 *     shimmer/ellipsis, stable behavior across updates.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import React from "react";
import type { ChatMessage, ToolCall } from "@/types";
import type { FlowItem } from "../activity-bar";
import {
  buildWorkedSections,
  traceStatusFor,
  visualForTool,
  outputPreviewFor,
} from "./trace-grouping";
import { AgentActivityTrace } from "./agent-trace";
import { ModernToolFlow } from "./modern-tool-flow";
import { ToolIcon, BashTerminalIcon } from "./trace-icons";
import { useToolDisplayStore } from "@/stores/tool-display-store";

afterEach(cleanup);

// ── fixtures ────────────────────────────────────────────────────────────────

const NOW = 1_798_000_000_000;

function tc(
  id: string,
  name: string,
  args: Record<string, unknown>,
  over: Partial<ToolCall> = {},
): ToolCall {
  return {
    id,
    name,
    args,
    status: "completed",
    startedAt: NOW,
    endedAt: NOW + 100,
    ...over,
  };
}

const tool = (call: ToolCall): FlowItem => ({
  kind: "tool",
  partId: `p-${call.id}`,
  toolCall: call,
});
const text = (id: string, t: string): FlowItem => ({
  kind: "text",
  partId: id,
  text: t,
});
const think = (id: string, open = false): FlowItem => ({
  kind: "thinking",
  partId: id,
  text: "Considering the options",
  variant: "thinking",
  open,
  startedAt: NOW,
  endedAt: NOW + 500,
});

const baseMessage = {
  id: "m1",
  conversationId: "c1",
  role: "assistant",
  content: "",
  createdAt: NOW,
} as unknown as ChatMessage;

// ── Test A: consecutive tools → ONE worked section ─────────────────────────

describe("buildWorkedSections — Test A (consecutive tools)", () => {
  it("five tools without text between them form ONE section with five steps", () => {
    const items = [
      tool(tc("t1", "run_terminal", { command: "ls" })),
      tool(tc("t2", "web_search", { query: "capacitors" })),
      tool(tc("t3", "read_file", { path: "README.md" })),
      tool(tc("t4", "run_python", { code: "print(1)" })),
      tool(tc("t5", "edit_file", { path: "a.ts" })),
    ];
    const segs = buildWorkedSections(items);
    expect(segs).toHaveLength(1);
    expect(segs[0]!.kind).toBe("worked");
    if (segs[0]!.kind !== "worked") return;
    expect(segs[0]!.steps).toHaveLength(5);
    expect(segs[0]!.steps.every((s) => s.type === "tool")).toBe(true);
  });

  it("thinking runs belong to the SAME section as adjacent tools", () => {
    const segs = buildWorkedSections([
      think("th1"),
      tool(tc("t1", "run_terminal", { command: "ls" })),
      think("th2"),
    ]);
    expect(segs).toHaveLength(1);
    if (segs[0]!.kind !== "worked") return;
    expect(segs[0]!.steps).toHaveLength(3);
    const kinds = segs[0]!.steps.map((s) => s.type);
    expect(kinds).toEqual(["thought", "tool", "thought"]);
  });
});

// ── Test B: text between tools → two sections + the text bubble ─────────────

describe("buildWorkedSections — Test B (text between tools)", () => {
  it("two tools, text, two tools → [worked(2), text, worked(2)]", () => {
    const segs = buildWorkedSections([
      tool(tc("t1", "run_terminal", { command: "ls" })),
      tool(tc("t2", "web_search", { query: "x" })),
      text("txt1", "Here is the intermediate result."),
      tool(tc("t3", "create_file", { path: "s.js" })),
      tool(tc("t4", "run_terminal", { command: "node s.js" })),
    ]);
    expect(segs.map((s) => s.kind)).toEqual(["worked", "text", "worked"]);
    if (segs[0]!.kind === "worked" && segs[2]!.kind === "worked") {
      expect(segs[0]!.steps).toHaveLength(2);
      expect(segs[2]!.steps).toHaveLength(2);
    }
    if (segs[1]!.kind === "text") {
      expect(segs[1]!.text).toBe("Here is the intermediate result.");
    }
  });
});

// ── Test C: multiple text interruptions ─────────────────────────────────────

describe("buildWorkedSections — Test C (multiple interruptions)", () => {
  it("tools/text/tools/text/tools → three sections at the right positions", () => {
    const segs = buildWorkedSections([
      tool(tc("t1", "run_terminal", { command: "ls" })),
      text("a", "First explanation."),
      tool(tc("t2", "read_file", { path: "x" })),
      text("b", "Second explanation."),
      tool(tc("t3", "run_terminal", { command: "pwd" })),
    ]);
    expect(segs.map((s) => s.kind)).toEqual([
      "worked",
      "text",
      "worked",
      "text",
      "worked",
    ]);
    for (const s of segs) {
      if (s.kind === "worked") {
        expect(s.steps.length).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it("never emits empty sections (leading/trailing text)", () => {
    const segs = buildWorkedSections([
      text("t0", "Opening words."),
      tool(tc("t1", "run_terminal", { command: "ls" })),
      text("t2", "Closing words."),
    ]);
    expect(segs.map((s) => s.kind)).toEqual(["text", "worked", "text"]);
  });

  it("preserves chronological order across the whole walk", () => {
    const segs = buildWorkedSections([
      tool(tc("t1", "run_terminal", { command: "1" })),
      text("a", "one"),
      tool(tc("t2", "run_terminal", { command: "2" })),
      text("b", "two"),
      tool(tc("t3", "run_terminal", { command: "3" })),
    ]);
    const order: string[] = [];
    for (const s of segs) {
      if (s.kind === "worked") order.push(s.steps[0]!.id);
      else order.push(s.partId);
    }
    expect(order).toEqual(["p-t1", "a", "p-t2", "b", "p-t3"]);
  });

  it("deduplicates replayed tool calls by id (no double rows)", () => {
    const call = tc("t1", "run_terminal", { command: "ls" });
    const segs = buildWorkedSections([tool(call), tool({ ...call })]);
    expect(segs).toHaveLength(1);
    if (segs[0]!.kind !== "worked") return;
    expect(segs[0]!.steps).toHaveLength(1);
  });
});

// ── Tool states (§10 / Test G) ──────────────────────────────────────────────

describe("tool state mapping", () => {
  it("maps every ToolCall status onto the trace states", () => {
    expect(traceStatusFor(tc("a", "x", {}, { status: "pending" }))).toBe("pending");
    expect(traceStatusFor(tc("a", "x", {}, { status: "awaiting_approval" }))).toBe("pending");
    expect(traceStatusFor(tc("a", "x", {}, { status: "running" }))).toBe("running");
    expect(traceStatusFor(tc("a", "x", {}, { status: "completed" }))).toBe("completed");
    expect(traceStatusFor(tc("a", "x", {}, { status: "error" }))).toBe("failed");
    expect(traceStatusFor(tc("a", "x", {}, { status: "timed_out" }))).toBe("failed");
    expect(traceStatusFor(tc("a", "x", {}, { status: "cancelled" }))).toBe("cancelled");
  });

  it("live output surfaces while running, result after settle", () => {
    const running = tc("a", "run_terminal", {}, {
      status: "running",
      streamingOutput: "partial…",
    });
    expect(outputPreviewFor(running)).toBe("partial…");
    const done = tc("a", "run_terminal", {}, { result: "done" });
    expect(outputPreviewFor(done)).toBe("done");
  });
});

// ── Universal tool mapping (§5 / Test I) ────────────────────────────────────

describe("universal tool mapping", () => {
  it("maps every registered tool family to an icon kind", () => {
    const registered = [
      "read_file", "write_file", "edit_file", "delete_file", "create_folder",
      "move_file", "run_terminal", "run_python", "run_build", "run_tests",
      "run_lint", "run_typecheck", "run_diagnostics", "web_search", "search",
      "web_fetch", "webcmd", "use_browser", "browser_eval", "inspect_elements",
      "generate_image", "media_generation", "preview_image", "inspect_image",
      "spawn_subagent", "poll_subagent", "query_subagent", "steer_subagent",
      "complete_subagent", "cancel_subagent", "list_subagents",
      "set_subagent_config", "manage_subagent_chat", "manage_todo", "show_todo",
      "manage_skill", "list_skill", "load_skill", "read_skill", "mcp_call_tool",
      "mcp_search_tools", "composio_execute_tool", "composio_connect_platform",
      "composio_upload_file", "manage_database", "inspect_database",
      "schema_upsert", "kv_get", "kv_set", "kv_list", "kv_delete",
      "storage_read", "storage_write", "storage_list", "storage_delete",
      "storage_metadata", "git_commit", "git_pull", "push_workspace",
      "fuse_snapshots", "search_snapshots", "retrieve_workspace",
      "analyze_workspace", "workspace_sync", "manage_chats", "read_chat",
      "chat_inspect", "search_documents", "manage_env_var", "env_get",
      "env_set", "env_list", "env_delete", "security_audit", "solve_captcha",
      "bypass_cloudflare", "cf_clearance", "current_datetime", "create_chart",
      "chart", "create_app", "manage_preview", "start_preview", "code_app",
      "code_database", "code_diagnostics", "code_preview", "code_web_session",
      "manage_memory", "project_memory", "list_uploaded_files",
      "read_uploaded_file", "upload_file", "ocr_document", "ask_user",
      "read_file_section", "create_file", "create_file_chunk", "delete_folder",
      "send_file", "send_folder", "verify_path", "list_folder", "image_search",
      "video_search", "e2b_exec", "image_preview", "local_chats", "memory",
    ];
    for (const name of registered) {
      const v = visualForTool(name);
      expect(v.kind).not.toBe("generic");
      expect(v.actionLabel.length).toBeGreaterThan(0);
    }
  });

  it("unknown tools fall back to the generic visual (never break)", () => {
    expect(visualForTool("totally_unknown_xyz").kind).toBe("generic");
    expect(visualForTool("custom_weather_widget").actionLabel.length).toBeGreaterThan(0);
    expect(visualForTool("").kind).toBe("generic");
  });

  it("ToolIcon renders the generic wrench for unknown kinds (Test I)", () => {
    const { container } = render(
      <ToolIcon kind={"generic" as never} className="w-[17px] h-[17px]" />,
    );
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it("the supplied icons stay intact (terminal artwork verbatim)", () => {
    const { container } = render(<BashTerminalIcon />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 18 18");
    expect(svg?.innerHTML).toContain("#232934");
  });
});

// ── The trace component (supplied implementation's behavior) ────────────────

describe("AgentActivityTrace", () => {
  const steps = buildWorkedSections([
    think("th1"),
    tool(tc("t1", "run_terminal", { command: "node server.js" })),
    tool(
      tc("t2", "run_terminal", { command: "missing-cmd" }, {
        status: "error",
        result: { ok: false, stderr: "not found" },
      }),
    ),
  ])[0];

  it("renders the collapsed summary row (Worked · counts)", () => {
    render(
      <AgentActivityTrace
        steps={steps!.kind === "worked" ? steps.steps : []}
        workedSeconds={12}
        trailingSummaryText=""
      />,
    );
    expect(screen.getByText(/Worked 12s/)).toBeTruthy();
    expect(screen.getByText(/2 tool calls/)).toBeTruthy();
    expect(screen.getByText(/1 thought/)).toBeTruthy();
  });

  it("expands into step rows and detail drawers", () => {
    render(
      <AgentActivityTrace
        steps={steps!.kind === "worked" ? steps.steps : []}
        workedSeconds={12}
        trailingSummaryText=""
        defaultExpanded
      />,
    );
    expect(screen.getAllByText("Ran bash").length).toBe(2);
    expect(screen.getAllByText(/node server\.js/).length).toBeGreaterThan(0);

    // Click a tool row → its Parameters/Output drawer opens. (The grid
    // accordion keeps collapsed drawers in the DOM — hidden via CSS —
    // so every tool row contributes a Parameters label.)
    fireEvent.click(screen.getAllByText(/node server\.js/)[0]!);
    expect(screen.getAllByText("Parameters").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Output").length).toBeGreaterThanOrEqual(2);

    // Click the thought row → its Reasoning Trace drawer opens.
    fireEvent.click(screen.getByText(/Thinking process/));
    expect(screen.getByText("Reasoning Trace")).toBeTruthy();
  });

  it("marks failures with the failed pill and keeps the row visible (Test G)", () => {
    render(
      <AgentActivityTrace
        steps={steps!.kind === "worked" ? steps.steps : []}
        workedSeconds={12}
        trailingSummaryText=""
        defaultExpanded
      />,
    );
    expect(screen.getByText("failed")).toBeTruthy();
  });

  it("shows Working + the live tail while running (no fake duration)", () => {
    const live = buildWorkedSections([
      tool(tc("r1", "run_terminal", { command: "sleep 5" }, { status: "running" })),
    ])[0];
    render(
      <AgentActivityTrace
        steps={live!.kind === "worked" ? live.steps : []}
        workedSeconds={3}
        trailingSummaryText=""
        isRunning
        runningSeconds={4}
        defaultExpanded
      />,
    );
    expect(screen.getByText(/Working 4s/)).toBeTruthy();
    expect(screen.getByText("…")).toBeTruthy(); // running step's duration slot
  });
});

// ── The message-level flow ─────────────────────────────────────────────────

describe("ModernToolFlow", () => {
  it("renders Worked sections around normal text (the PRD's core story)", () => {
    const items = [
      tool(tc("t1", "run_terminal", { command: "ls" })),
      tool(tc("t2", "web_search", { query: "capacitors" })),
      text("txt1", "Intermediate explanation."),
      tool(tc("t3", "create_file", { path: "server.js" })),
      tool(tc("t4", "run_terminal", { command: "node server.js" })),
    ];
    const texts: string[] = [];
    render(
      <ModernToolFlow
        message={baseMessage}
        items={items}
        turnLive={false}
        renderText={(it) => {
          texts.push(it.text);
          return <p key={it.partId}>{it.text}</p>;
        }}
      />,
    );
    // Settled 2-section story → the FINAL PARENT wraps the complete
    // history: ONE parent summary + the TWO individual Worked sections
    // inside its fold (§3.3).
    expect(screen.getAllByText(/Worked/).length).toBe(3);
    expect(screen.getByText(/2 sections/)).toBeTruthy();
    // …and the text bubble between them via the caller's renderer.
    expect(texts).toEqual(["Intermediate explanation."]);
    expect(screen.getByText("Intermediate explanation.")).toBeTruthy();
  });

  it("renders the sections directly while LIVE (no parent yet), the same core story", () => {
    const items = [
      tool(tc("t1", "run_terminal", { command: "ls" })),
      tool(tc("t2", "web_search", { query: "capacitors" })),
      text("txt1", "Intermediate explanation."),
      tool(tc("t3", "create_file", { path: "server.js" })),
      tool(tc("t4", "run_terminal", { command: "node server.js" })),
    ];
    render(
      <ModernToolFlow
        message={baseMessage}
        items={items}
        turnLive
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    // While the turn is live the individual sections render directly —
    // NO parent row. The FIRST section (interrupted by the text) already
    // finished its work → "Worked"; the LAST section is the turn's LIVE
    // TAIL → "Working" for its entire lifecycle (PRD §3: an individual
    // tool result never settles the parent work process).
    expect(screen.getAllByText(/Worked/).length).toBe(1);
    expect(screen.queryByText(/sections/)).toBeNull();
    expect(screen.getByText("Intermediate explanation.")).toBeTruthy();
  });

  it("renders a single section for consecutive tools with no text", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal", { command: "ls" })),
          tool(tc("t2", "read_file", { path: "x" })),
        ]}
        turnLive={false}
        renderText={() => null}
      />,
    );
    expect(screen.getAllByText(/Worked/).length).toBe(1);
    expect(screen.getByText(/2 tool calls/)).toBeTruthy();
  });
});

// ── The final parent Worked component (PRD §3.3–§3.7) ─────────────────────

describe("ModernToolFlow — the final parent (§3.3–§3.7)", () => {
  const story = (): FlowItem[] => [
    think("th1"),
    tool(tc("t1", "run_terminal", { command: "ls" })),
    tool(tc("t2", "web_search", { query: "capacitors" })),
    text("txt1", "Here is what I found so far."),
    tool(tc("t3", "create_file", { path: "server.js" })),
    tool(tc("t4", "run_terminal", { command: "node server.js" })),
    text("final", "The final answer."),
  ];

  it("Case B (settled, 2 sections): ONE parent wraps the complete history", () => {
    const seen: string[] = [];
    render(
      <ModernToolFlow
        message={baseMessage}
        items={story()}
        turnLive={false}
        renderText={(it) => {
          seen.push(it.partId);
          return <p key={it.partId}>{it.text}</p>;
        }}
      />,
    );
    // The parent summary row — the one row a settled turn shows.
    const parentBtn = screen.getByRole("button", { name: /2 sections/ });
    expect(parentBtn.getAttribute("aria-expanded")).toBe("false");
    expect(parentBtn.textContent).toContain("4 tool calls");
    expect(parentBtn.textContent).toContain("1 thought");
    // The parent's fold (data-open=false while collapsed). The individual
    // sections live INSIDE it; the TRAILING answer stays OUTSIDE.
    const accordion = parentBtn.nextElementSibling as HTMLElement;
    expect(accordion.getAttribute("data-open")).toBe("false");
    expect(screen.getByText("The final answer.")).toBeTruthy();
    expect(accordion.contains(screen.getByText("The final answer."))).toBe(false);
    // Expand the parent → the individual sections AND the intervening
    // message, in chronological order, inside the fold.
    fireEvent.click(parentBtn);
    expect(accordion.getAttribute("data-open")).toBe("true");
    const sections = screen.getAllByText(/2 tool calls/);
    expect(sections).toHaveLength(2);
    expect(sections.every((el) => accordion.contains(el))).toBe(true);
    expect(screen.getByText("Here is what I found so far.")).toBeTruthy();
    expect(accordion.contains(screen.getByText("Here is what I found so far."))).toBe(true);
    // The intervening message rendered through the caller's renderer.
    expect(seen).toContain("txt1");
  });

  it("Case C (settled, 3 sections): the parent consolidates every interruption", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal", { command: "1" })),
          text("a", "One."),
          tool(tc("t2", "read_file", { path: "x" })),
          text("b", "Two."),
          tool(tc("t3", "run_terminal", { command: "3" })),
        ]}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    expect(screen.getByText(/3 sections/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /3 sections/ }));
    expect(screen.getAllByText(/1 tool call/)).toHaveLength(3);
    expect(screen.getByText("One.")).toBeTruthy();
    expect(screen.getByText("Two.")).toBeTruthy();
  });

  it("§3.5 — the single-section exception: NO parent when only ONE Worked component exists", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal", { command: "ls" })),
          tool(tc("t2", "read_file", { path: "x" })),
          text("final", "Answer."),
        ]}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    // The ONE individual section renders directly — no "sections" parent
    // summary, no wrapper.
    expect(screen.queryByText(/sections/)).toBeNull();
    expect(screen.getAllByText(/Worked/).length).toBe(1);
    expect(screen.getByText("Answer.")).toBeTruthy();
  });

  it("zero sections → no parent at all (messages only)", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[text("a", "One."), text("b", "Two.")]}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    expect(screen.queryByText(/sections/)).toBeNull();
    expect(screen.getByText("One.")).toBeTruthy();
    expect(screen.getByText("Two.")).toBeTruthy();
  });

  it("§3.4 — a LIVE multi-section turn renders the sections individually (no premature parent)", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={story()}
        turnLive
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    expect(screen.queryByText(/sections/)).toBeNull();
    // Both individual sections are visible while working.
    expect(screen.getAllByText(/2 tool calls/).length).toBe(2);
    expect(screen.getByText("Here is what I found so far.")).toBeTruthy();
  });

  it("§5 idempotency — re-processing the completed execution never duplicates the parent or children", () => {
    const { rerender } = render(
      <ModernToolFlow
        message={baseMessage}
        items={story()}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    // Re-render with the SAME completed history (as a refresh/replay does).
    rerender(
      <ModernToolFlow
        message={baseMessage}
        items={story()}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    expect(screen.getAllByText(/2 sections/).length).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: /2 sections/ }));
    expect(screen.getAllByText(/2 tool calls/).length).toBe(2);
    expect(screen.getAllByText("Here is what I found so far.").length).toBe(1);
  });

  it("Case E — a failed tool stays visible inside the parent with its failed pill", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal", { command: "ls" })),
          text("a", "Interlude."),
          tool(
            tc("t2", "run_terminal", { command: "bad" }, {
              status: "error",
              result: { ok: false, stderr: "not found" },
            }),
          ),
        ]}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    expect(screen.getByText(/2 sections/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /2 sections/ }));
    // Expand the failed tool's section to see its row + pill.
    fireEvent.click(screen.getAllByText(/Ran bash/)[0]!.closest("button")!);
    expect(screen.getByText(/1 failed/)).toBeTruthy();
  });

  it("leading text renders ABOVE the parent; the trailing answer BELOW it (chronology intact)", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          text("lead", "Let me check that."),
          tool(tc("t1", "run_terminal", { command: "ls" })),
          text("mid", "Halfway there."),
          tool(tc("t2", "read_file", { path: "x" })),
          text("final", "All done."),
        ]}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    const parentBtn = screen.getByRole("button", { name: /2 sections/ });
    const accordion = parentBtn.nextElementSibling as HTMLElement;
    // The leading message and the trailing answer never interrupt a Worked
    // component — they render OUTSIDE the parent's fold, always visible.
    expect(screen.getByText("Let me check that.")).toBeTruthy();
    expect(screen.getByText("All done.")).toBeTruthy();
    expect(accordion.contains(screen.getByText("Let me check that."))).toBe(false);
    expect(accordion.contains(screen.getByText("All done."))).toBe(false);
    // The INTERVENING message lives inside the parent's fold.
    expect(accordion.contains(screen.getByText("Halfway there."))).toBe(true);
  });
});

// ── The mode itself ─────────────────────────────────────────────────────────

describe("tool display store — the modern mode", () => {
  it("accepts and persists the modern mode", () => {
    useToolDisplayStore.getState().setMode("modern");
    expect(useToolDisplayStore.getState().mode).toBe("modern");
    // Restore the default for other suites.
    useToolDisplayStore.getState().setMode("simple");
  });
});

// ── The Working lifecycle + the blue orb (Work Lifecycle PRD §3/§4) ────────

describe("ModernToolFlow — Working stays Working for the whole turn (§3/§4)", () => {
  // THE USER BUG: a live turn whose LAST section has NO live steps (every
  // tool completed, every thinking run closed) flipped to "Worked" + the
  // checklist icon the moment the last tool settled — while the AI was
  // still working between calls, and the blue orb was replaced by the
  // checklist SVG.
  const liveGapItems = [
    think("th1"),
    tool(tc("t1", "run_terminal", { command: "node --version" })),
    think("th2"),
    tool(tc("t2", "read_file", { path: "README.md" })),
  ];

  it("a LIVE turn keeps the tail section Working (no live step in it either)", () => {
    const { container } = render(
      <ModernToolFlow
        message={baseMessage}
        items={liveGapItems}
        turnLive
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    // ONE section; its summary says Working — never a premature Worked.
    expect(screen.queryByText(/Worked/)).toBeNull();
    expect(screen.getAllByText(/Working/).length).toBeGreaterThan(0);
    // The BLUE ORB stays (the ping halo) — the checklist SVG never
    // replaces it while the parent work process is still going.
    const orb = container.querySelector(".animate-ping");
    expect(orb).toBeTruthy();
  });

  it("the orb is NOT replaced when an individual tool call completes (§4)", () => {
    // Even with a RUNNING tool + a settled one, the summary keeps the orb.
    const { container } = render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal", { command: "ls" })),
          tool(tc("t2", "run_python", { code: "print(1)" }, { status: "running" })),
        ]}
        turnLive
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    expect(container.querySelector(".animate-ping")).toBeTruthy();
    expect(screen.queryByText(/Worked/)).toBeNull();
  });

  it("the SAME items settle to Worked + the checklist once the turn genuinely ends", () => {
    const { container } = render(
      <ModernToolFlow
        message={baseMessage}
        items={liveGapItems}
        turnLive={false}
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    expect(screen.getByText(/^Worked/)).toBeTruthy();
    expect(screen.queryByText(/Working/)).toBeNull();
    // The orb is gone — the summary glyph is the checklist SVG now.
    expect(container.querySelector(".animate-ping")).toBeNull();
    const summaryBtn = screen.getByRole("button", { name: /Worked/ });
    expect(summaryBtn.querySelector("svg")).toBeTruthy();
  });

  it("a section interrupted by normal text does NOT extend (only the tail does)", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal", { command: "ls" })),
          tool(tc("t2", "web_search", { query: "q" })),
          text("txt1", "Progress note."),
          tool(tc("t3", "create_file", { path: "server.js" })),
        ]}
        turnLive
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    // Section 1 (interrupted by the text) is DONE → Worked. The tail
    // section is the live one → Working. One of each, no more.
    expect(screen.getAllByText(/Worked/).length).toBe(1);
    expect(screen.getAllByText(/Working/).length).toBe(1);
  });

  it("multiple independent sections keep their own states (one never finalizes another)", () => {
    render(
      <ModernToolFlow
        message={baseMessage}
        items={[
          tool(tc("t1", "run_terminal", { command: "ls" })),
          text("txt1", "First note."),
          tool(tc("t2", "web_search", { query: "q" })),
          text("txt2", "Second note."),
          tool(tc("t3", "read_file", { path: "x" })),
        ]}
        turnLive
        renderText={(it) => <p key={it.partId}>{it.text}</p>}
      />,
    );
    // Sections 1 and 2 are interrupted (settled) → Worked ×2; the tail
    // is live → Working ×1.
    expect(screen.getAllByText(/Worked/).length).toBe(2);
    expect(screen.getAllByText(/Working/).length).toBe(1);
  });
});
