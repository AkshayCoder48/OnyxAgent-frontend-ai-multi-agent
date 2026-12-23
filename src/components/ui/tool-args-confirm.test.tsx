// @vitest-environment jsdom
/**
 * Tool argument confirm card (PRD "Universal Ask User Field for All Tools"
 * §3 — the interactive argument editor): schema-derived inputs, editing,
 * Reset/Cancel/Execute actions, validation gating, optional + custom args.
 */
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToolConfirmCard, ToolConfirmStack } from "./tool-args-confirm";
import { usePendingToolConfirms, type PendingToolConfirm } from "@/lib/agent/ask-before-exec";

// jsdom lacks scrollIntoView — Radix Select's option focus crashes without it.
if (typeof window !== "undefined") {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
}

function makeConfirm(overrides?: Partial<PendingToolConfirm>): PendingToolConfirm {
  return {
    confirm_id: "tconf_test",
    tool_call_id: "call_1",
    tool_name: "web_search",
    description: "Search the web. Returns results.",
    original_args: { query: "React dashboard" },
    args_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query." },
        limit: { type: "integer", description: "Max results." },
        safe: { type: "boolean", description: "Safe mode." },
        region: { type: "string", enum: ["us", "eu", "in"], description: "Region." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    conversation_id: "conv_1",
    source: "chat",
    reason: "ai_flag",
    opened_at: Date.now(),
    ...overrides,
  };
}

describe("ToolConfirmCard", () => {
  it("renders the tool name, description, and schema-derived fields", () => {
    render(<ToolConfirmCard confirm={makeConfirm()} />);
    expect(screen.getByText("web_search")).toBeInTheDocument();
    expect(screen.getByText(/Search the web/)).toBeInTheDocument();
    // query (required string) is rendered as an input with its value.
    expect(screen.getByLabelText("query")).toHaveValue("React dashboard");
    // Optional schema fields not in the args appear as addable chips.
    expect(screen.getByText("limit")).toBeInTheDocument();
    expect(screen.getByText("safe")).toBeInTheDocument();
    expect(screen.getByText("region")).toBeInTheDocument();
    // Actions per PRD §3.
    expect(screen.getByRole("button", { name: "Execute" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument();
  });

  it("Execute responds with the (unchanged) args when nothing was edited", async () => {
    const onRespond = vi.fn();
    render(<ToolConfirmCard confirm={makeConfirm()} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole("button", { name: "Execute" }));
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith("tconf_test", {
        kind: "execute",
        args: { query: "React dashboard" },
      }),
    );
  });

  it("editing a value: Execute responds with the EDITED arguments (PRD §6 step 6-9)", async () => {
    const onRespond = vi.fn();
    render(<ToolConfirmCard confirm={makeConfirm()} onRespond={onRespond} />);
    const input = screen.getByLabelText("query");
    fireEvent.change(input, { target: { value: "Next.js glassmorphism dashboard" } });
    fireEvent.click(screen.getByRole("button", { name: "Execute" }));
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith("tconf_test", {
        kind: "execute",
        args: { query: "Next.js glassmorphism dashboard" },
      }),
    );
    // The "Edited: query" hint surfaces the change.
    expect(await screen.findByText(/Edited:/)).toBeInTheDocument();
  });

  it("Reset restores the AI's original arguments", async () => {
    const onRespond = vi.fn();
    render(<ToolConfirmCard confirm={makeConfirm()} onRespond={onRespond} />);
    fireEvent.change(screen.getByLabelText("query"), { target: { value: "changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByLabelText("query")).toHaveValue("React dashboard");
  });

  it("Cancel responds with a cancellation — never executes", async () => {
    const onRespond = vi.fn();
    render(<ToolConfirmCard confirm={makeConfirm()} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith("tconf_test", { kind: "cancel" }),
    );
  });

  it("validation gates Execute: a schema-invalid draft disables the button with the issue", async () => {
    const onRespond = vi.fn();
    render(<ToolConfirmCard confirm={makeConfirm()} onRespond={onRespond} />);
    // Required 'query' emptied → invalid draft.
    fireEvent.change(screen.getByLabelText("query"), { target: { value: "" } });
    const exec = screen.getByRole("button", { name: "Execute" }) as HTMLButtonElement;
    expect(exec.disabled).toBe(true);
    expect(screen.getByTestId("tool-confirm-validation")).toHaveTextContent(/query/i);
    fireEvent.click(exec);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("adding an optional argument then editing it flows into the executed args", async () => {
    const onRespond = vi.fn();
    render(<ToolConfirmCard confirm={makeConfirm()} onRespond={onRespond} />);
    // Add the optional enum field.
    fireEvent.click(screen.getByText("region"));
    // Enum → select. Pick "eu".
    const trigger = await screen.findByRole("combobox");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText("eu"));
    fireEvent.click(screen.getByRole("button", { name: "Execute" }));
    await waitFor(() =>
      expect(onRespond).toHaveBeenCalledWith("tconf_test", {
        kind: "execute",
        args: { query: "React dashboard", region: "eu" },
      }),
    );
  });

  it("boolean + number fields render as toggle/number-input from the schema", async () => {
    const onRespond = vi.fn();
    render(<ToolConfirmCard confirm={makeConfirm()} onRespond={onRespond} />);
    fireEvent.click(screen.getByText("safe")); // add optional boolean
    const toggle = await screen.findByRole("switch");
    expect(toggle).toBeInTheDocument();
    fireEvent.click(screen.getByText("limit")); // add optional integer
    const num = await screen.findByLabelText("limit");
    expect(num).toHaveAttribute("type", "number");
  });
});

describe("ToolConfirmStack", () => {
  it("renders one card per pending confirm (parallel calls, §7) — none when empty", () => {
    const { rerender } = render(<ToolConfirmStack />);
    expect(screen.queryByTestId("tool-confirm-stack")).toBeNull();
    act(() => {
      usePendingToolConfirms.getState().upsert(makeConfirm());
      usePendingToolConfirms.getState().upsert(
        makeConfirm({ confirm_id: "tconf_2", tool_name: "run_terminal", tool_call_id: "call_2" }),
      );
    });
    rerender(<ToolConfirmStack />);
    const cards = screen.getAllByTestId("tool-confirm-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute("data-tool", "web_search");
    expect(cards[1]).toHaveAttribute("data-tool", "run_terminal");
    act(() => {
      usePendingToolConfirms.getState().clear();
    });
  });
});
