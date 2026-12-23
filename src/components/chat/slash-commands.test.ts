// @vitest-environment jsdom
/**
 * Typed slash-command interception tests (user report 2026-12-23:
 * "/askbeforeexec on" hit Enter and fell through to the MODEL as plain
 * text — the palette's prefix filter cannot match a query that includes
 * arguments, so the model role-played the feature while nothing toggled).
 *
 * Covers:
 *   · matchTypedCommand — first-token exact match (name + alias) with the
 *     typed remainder as args; unknown /commands and plain text fall
 *     through to the model (legacy behavior preserved).
 *   · parseAskBeforeExecArg — on / off / <task> semantics.
 *   · the /askbeforeexec command action — the real mode toggles (and a task
 *     is re-sent as the user's message), never a text-only pretense.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_COMMANDS,
  matchTypedCommand,
  parseAskBeforeExecArg,
  type SlashCommand,
} from "./slash-commands";
import {
  resetAskModeForTests,
  useAskBeforeExecMode,
} from "@/lib/agent/ask-before-exec";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn(), message: vi.fn() },
}));

afterEach(() => {
  resetAskModeForTests();
  vi.restoreAllMocks();
});

describe("matchTypedCommand (the typed-command fall-through fix)", () => {
  it("matches a command typed WITH arguments (the reported bug)", () => {
    const m = matchTypedCommand(BUILTIN_COMMANDS, "/askbeforeexec on");
    expect(m?.command.name).toBe("askbeforeexec");
    expect(m?.args).toBe("on");
  });

  it("matches the user's original task form and splits the task off", () => {
    const m = matchTypedCommand(
      BUILTIN_COMMANDS,
      "/askbeforeexec search for dog images and let me edit query",
    );
    expect(m?.command.name).toBe("askbeforeexec");
    expect(m?.args).toBe("search for dog images and let me edit query");
  });

  it("matches aliases and is case-insensitive", () => {
    expect(matchTypedCommand(BUILTIN_COMMANDS, "/askfirst off")?.command.name).toBe("askbeforeexec");
    expect(matchTypedCommand(BUILTIN_COMMANDS, "/ASKBEFOREEXEC")?.args).toBe("");
    expect(matchTypedCommand(BUILTIN_COMMANDS, "  /image   a red dragon  ")?.args).toBe("a red dragon");
  });

  it("returns null for unknown commands and plain text (legacy send path)", () => {
    expect(matchTypedCommand(BUILTIN_COMMANDS, "/notacommand hello")).toBeNull();
    expect(matchTypedCommand(BUILTIN_COMMANDS, "just a normal message")).toBeNull();
    expect(matchTypedCommand(BUILTIN_COMMANDS, "")).toBeNull();
    expect(matchTypedCommand(BUILTIN_COMMANDS, "ask / nothing")).toBeNull();
  });

  it("multi-line input never matches (paste safety)", () => {
    expect(matchTypedCommand(BUILTIN_COMMANDS, "/askbeforeexec\nsecond line")).toBeNull();
  });
});

describe("parseAskBeforeExecArg", () => {
  it("on-words and bare toggle on", () => {
    expect(parseAskBeforeExecArg("")).toEqual({ kind: "on" });
    expect(parseAskBeforeExecArg("on")).toEqual({ kind: "on" });
    expect(parseAskBeforeExecArg("ON")).toEqual({ kind: "on" });
    expect(parseAskBeforeExecArg("enable")).toEqual({ kind: "on" });
    expect(parseAskBeforeExecArg("true")).toEqual({ kind: "on" });
    expect(parseAskBeforeExecArg(undefined)).toEqual({ kind: "on" });
  });

  it("off-words toggle off", () => {
    expect(parseAskBeforeExecArg("off")).toEqual({ kind: "off" });
    expect(parseAskBeforeExecArg("disable")).toEqual({ kind: "off" });
    expect(parseAskBeforeExecArg("stop")).toEqual({ kind: "off" });
    expect(parseAskBeforeExecArg("false")).toEqual({ kind: "off" });
  });

  it("anything else is a TASK (mode on + task runs)", () => {
    expect(parseAskBeforeExecArg("search for dog images")).toEqual({
      kind: "task",
      task: "search for dog images",
    });
    expect(parseAskBeforeExecArg("  do the thing  ")).toEqual({
      kind: "task",
      task: "do the thing",
    });
  });
});

describe("/askbeforeexec command action (real toggles, no text pretense)", () => {
  const command = (name: string): SlashCommand => {
    const cmd = BUILTIN_COMMANDS.find((c) => c.name === name);
    if (!cmd) throw new Error(`command ${name} not found`);
    return cmd;
  };

  it("args 'on' enables the real mode", async () => {
    const run = command("askbeforeexec").action;
    expect(run.kind).toBe("client");
    if (run.kind !== "client") return;
    run.run({ args: "on" });
    await vi.waitFor(() => expect(useAskBeforeExecMode.getState().active).toBe(true));
  });

  it("args 'off' disables the mode", async () => {
    useAskBeforeExecMode.getState().enable("slash_command");
    const run = command("askbeforeexec").action;
    if (run.kind !== "client") return;
    run.run({ args: "off" });
    await vi.waitFor(() => expect(useAskBeforeExecMode.getState().active).toBe(false));
  });

  it("a task argument enables the mode AND sends the task as the user's message", async () => {
    const sendMessage = vi.fn();
    const run = command("askbeforeexec").action;
    if (run.kind !== "client") return;
    run.run({ args: "search for dog images and let me edit query", sendMessage });
    await vi.waitFor(() => expect(useAskBeforeExecMode.getState().active).toBe(true));
    // The task goes out as the user's message (with the mode already on, so
    // every tool call in the task is gated).
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith("search for dog images and let me edit query"));
  });

  it("bare invocation (no args) toggles the mode on — argsOptional", async () => {
    const run = command("askbeforeexec").action;
    if (run.kind !== "client") return;
    run.run({ args: "" });
    await vi.waitFor(() => expect(useAskBeforeExecMode.getState().active).toBe(true));
    // No sendMessage → nothing is sent; the mode just turns on.
  });
});
