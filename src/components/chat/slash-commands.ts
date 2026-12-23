/**
 * Slash command registry — drives the `/command` palette in <ChatInput>.
 *
 * Two layers:
 *   - BUILTIN_COMMANDS below — defined in code, shared across every user.
 *     Some are "client" actions (clear chat, open settings); others send a
 *     canned prompt as a user message.
 *   - User-defined commands fetched from `/api/v1/me/slash-commands`. Always
 *     "send-as-message" — they're just shortcuts for prompts the user types
 *     a lot. Settings page lets users disable individual built-ins, too.
 *
 * `mergeWithUserCommands()` fuses the two — that's what <ChatContainer> hands
 * down to <ChatInput>.
 */

import type { UserSlashCommandRecord } from "@/lib/slash-commands-api";

export type SlashCommandAction =
  | { kind: "client"; run: (ctx: SlashCommandContext) => void }
  | { kind: "send-as-message"; replaceWith: string };

export interface SlashCommand {
  /** No leading slash — e.g. "clear", "regen". */
  name: string;
  /** One-line description shown in the palette. */
  description: string;
  /** Optional alias slugs that also resolve to this command. */
  aliases?: string[];
  action: SlashCommandAction;
  /** Marks user-defined entries so the UI can label/edit them differently. */
  source?: "builtin" | "custom";
  /** True when the command consumes the rest of the input line as its
   *  argument (e.g. `/image a red dragon` → args "a red dragon"). The
   *  palette passes the remainder via SlashCommandContext.args. */
  takesArgs?: boolean;
  /** True when the command still does something meaningful with NO
   *  argument (e.g. bare `/askbeforeexec` toggles the mode on). Without
   *  this flag, a takesArgs command with no argument only shows the
   *  "add a prompt" hint and never runs. */
  argsOptional?: boolean;
}

export interface SlashCommandContext {
  /** Clear all messages from the chat. */
  clearChat: () => void;
  /** Trigger a regeneration of the last assistant turn (no-op if none). */
  regenerateLast: () => void;
  /** Open the model picker / chat settings panel. */
  openSettings: () => void;
  /** The remainder of the input line after an argument-taking command
   *  (present only when the palette ran a takesArgs command). */
  args?: string;
  /** DIRECT IMAGE GENERATION (`/image <prompt>`): routes the prompt straight
   *  to the Pollinations image endpoint — NO text-model round-trip, no agent
   *  runtime. Wired from <ChatContainer> to use-chat's /image intercept. */
  generateImage?: (prompt: string) => void;
  /** `/unhide` — returns the CURRENT hidden chat (opened at /hiddens/<id>)
   *  to the regular chat list. (`/hide` was removed by user directive
   *  2026-12-22 — hiding now lives ONLY in the hiddens page picker; unhiding
   *  stays a typed command because it must work INSIDE /hiddens/<chatId>.) */
  unhideChat?: () => void;
  /** Send a chat message as the user (used by argument-taking commands that
   *  combine a mode switch with a task — `/askbeforeexec search for dogs`
   *  enables the mode AND sends "search for dogs" as the user's message). */
  sendMessage?: (message: string) => void;
}

/** The parse result of an /askbeforeexec argument. */
export type AskBeforeExecParse =
  | { kind: "on" }
  | { kind: "off" }
  | { kind: "task"; task: string };

/** Pure argument classifier for /askbeforeexec (unit-tested):
 *  ""/on/enable/true → on · off/disable/false/stop → off · anything else is
 *  a TASK — the mode turns on AND the text is sent as the user's message. */
export function parseAskBeforeExecArg(raw: string | undefined | null): AskBeforeExecParse {
  const arg = (raw ?? "").trim().toLowerCase();
  if (arg === "off" || arg === "disable" || arg === "false" || arg === "stop") {
    return { kind: "off" };
  }
  if (arg === "" || arg === "on" || arg === "enable" || arg === "true") {
    return { kind: "on" };
  }
  return { kind: "task", task: (raw ?? "").trim() };
}

export const BUILTIN_COMMANDS: SlashCommand[] = [
  {
    name: "askbeforeexec",
    description:
      "Review & edit tool arguments before they run: /askbeforeexec · /askbeforeexec off · /askbeforeexec <task> turns it on and runs the task. The AI generates arguments, you approve each tool call.",
    aliases: ["askfirst", "confirmtools"],
    takesArgs: true,
    argsOptional: true,
    action: {
      kind: "client",
      run: (ctx) => {
        const parsed = parseAskBeforeExecArg(ctx.args);
        void (async () => {
          const { useAskBeforeExecMode } = await import("@/lib/agent/ask-before-exec");
          const { toast } = await import("sonner");
          if (parsed.kind === "off") {
            useAskBeforeExecMode.getState().disable();
            toast.success("Ask-before-execute OFF — tools run without review again.");
            return;
          }
          // "on" AND "task" both enable the mode (a task with review ON).
          const wasActive = useAskBeforeExecMode.getState().active;
          useAskBeforeExecMode.getState().enable("slash_command");
          toast.success(
            "Ask-before-execute ON — every tool call now shows its arguments for you to review, edit and approve before running. Use /askbeforeexec off to disable.",
          );
          if (parsed.kind === "task") {
            const task = parsed.task;
            if (task && ctx.sendMessage && !wasActive) {
              // A brief beat so the toast registers before the turn starts.
              setTimeout(() => ctx.sendMessage?.(task), 60);
            } else if (task && ctx.sendMessage) {
              ctx.sendMessage(task);
            }
          }
        })();
      },
    },
    source: "builtin",
  },
  {
    name: "image",
    description:
      "Generate an image directly from a prompt (no text-model call): /image a red dragon on a cliff",
    aliases: ["img"],
    takesArgs: true,
    action: {
      kind: "client",
      run: (ctx) => {
        const prompt = (ctx.args ?? "").trim();
        if (!prompt) {
          return; // empty args → the palette falls back to a hint (see ChatInput)
        }
        ctx.generateImage?.(prompt);
      },
    },
    source: "builtin",
  },
  {
    name: "clear",
    description: "Clear the current chat (does not delete the conversation).",
    aliases: ["reset"],
    action: { kind: "client", run: (ctx) => ctx.clearChat() },
    source: "builtin",
  },
  {
    name: "regen",
    description: "Regenerate the last assistant response.",
    aliases: ["regenerate", "retry"],
    action: { kind: "client", run: (ctx) => ctx.regenerateLast() },
    source: "builtin",
  },
  {
    name: "settings",
    description: "Open chat settings (model, temperature, thinking).",
    action: { kind: "client", run: (ctx) => ctx.openSettings() },
    source: "builtin",
  },
  {
    name: "unhide",
    description: "Return this hidden chat to the regular chat list (use inside /hiddens/<chatId>).",
    action: { kind: "client", run: (ctx) => ctx.unhideChat?.() },
    source: "builtin",
  },
  {
    name: "summarize",
    description: "Ask the agent to summarize the conversation so far.",
    action: {
      kind: "send-as-message",
      replaceWith:
        "Please give me a concise summary of our conversation so far — key topics, decisions, and any open questions.",
    },
    source: "builtin",
  },
  {
    name: "explain",
    description: "Ask the agent to explain its last response in simpler terms.",
    action: {
      kind: "send-as-message",
      replaceWith:
        "Explain your last response again, in simpler terms — assume I don't have technical background.",
    },
    source: "builtin",
  },
];

/**
 * Merge built-ins with the user's overrides + custom commands.
 *
 *   - Built-in disabled by user → dropped from the result.
 *   - User-defined custom command → appended (always "send-as-message").
 *   - Custom commands marked is_enabled=false → dropped.
 *
 * Pass an empty array for `userRecords` (e.g. before the API responds) to
 * get plain BUILTIN_COMMANDS.
 */
export function mergeWithUserCommands(userRecords: UserSlashCommandRecord[]): SlashCommand[] {
  const overridesByName = new Map<string, UserSlashCommandRecord>();
  const customs: SlashCommand[] = [];

  for (const r of userRecords) {
    if (r.prompt === null) {
      // Built-in override row — only the is_enabled flag matters.
      overridesByName.set(r.name, r);
    } else if (r.is_enabled) {
      customs.push({
        name: r.name,
        description: previewPrompt(r.prompt),
        action: { kind: "send-as-message", replaceWith: r.prompt },
        source: "custom",
      });
    }
  }

  const builtins = BUILTIN_COMMANDS.filter((c) => {
    const ovr = overridesByName.get(c.name);
    return ovr ? ovr.is_enabled : true;
  });

  return [...builtins, ...customs];
}

/** Truncate a stored prompt for the palette description line. */
function previewPrompt(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? oneLine.slice(0, 77) + "…" : oneLine;
}

/**
 * TYPED-COMMAND MATCH (the "/askbeforeexec on fell through to the model" fix,
 * user report 2026-12-23): when the user TYPES a full command line and hits
 * Enter — without picking a palette row — the palette's prefix filter cannot
 * match (the query includes the arguments, so no command name starts with
 * it) and the raw text used to be sent to the model as a chat message. This
 * parser matches the FIRST TOKEN exactly (name or alias, case-insensitive)
 * and returns the command plus the remainder as its args — the typed path
 * and the picked-from-palette path now behave identically.
 */
export function matchTypedCommand(
  commands: SlashCommand[],
  raw: string,
): { command: SlashCommand; args: string } | null {
  const text = raw.trim();
  if (!text.startsWith("/")) return null;
  const tokens = text.replace(/^\/+/, "").trim();
  if (!tokens || tokens.includes("\n")) return null;
  const first = tokens.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!first) return null;
  const cmd = commands.find((c) =>
    [c.name, ...(c.aliases ?? [])].some((s) => s.toLowerCase() === first),
  );
  if (!cmd) return null;
  return { command: cmd, args: tokens.slice(first.length).trim() };
}

/**
 * Filter commands by a query — matches name + aliases by prefix, falls back
 * to substring on description.
 */
export function searchCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase().replace(/^\/+/, "");
  if (!q) return commands;
  const prefix = commands.filter((c) =>
    [c.name, ...(c.aliases ?? [])].some((s) => s.startsWith(q)),
  );
  if (prefix.length > 0) return prefix;
  return commands.filter(
    (c) =>
      c.name.includes(q) ||
      c.aliases?.some((a) => a.includes(q)) ||
      c.description.toLowerCase().includes(q),
  );
}
