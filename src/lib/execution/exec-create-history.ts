/**
 * HISTORY FOR THE BACKGROUND LANE (the amnesia fix, 2026-12-28): the run
 * config carries the conversation as `seed_messages` — [system?,
 * ...prior user/assistant turns, the NEW prompt] (built by
 * buildDetachedRunConfig from the full conversation tail, tool activity
 * included). exec_create used to read a nonexistent `history` field on the
 * config, so EVERY background turn was submitted with an empty history —
 * the model answered each message as a brand-new chat and "forgot
 * everything after every response". Derive the Worker-lane history from the
 * seed: the user/assistant entries minus the trailing new-prompt duplicate
 * (the Worker appends `userMessage` itself when assembling the model
 * messages, and `system_prompt` rides separately).
 */
export function execCreateHistoryFromConfig(cfg: Record<string, unknown>): Array<{
  role: string;
  content: string;
}> {
  const fromSeed = Array.isArray(cfg.seed_messages)
    ? (cfg.seed_messages as unknown[]).filter(
        (m): m is { role: "user" | "assistant"; content: string } =>
          typeof m === "object" &&
          m !== null &&
          ((m as { role?: unknown }).role === "user" ||
            (m as { role?: unknown }).role === "assistant") &&
          typeof (m as { content?: unknown }).content === "string" &&
          ((m as { content: string }).content ?? "").trim().length > 0,
      )
    : [];
  const history =
    fromSeed.length > 0
      ? fromSeed.map((m) => ({ role: m.role, content: m.content }))
      : Array.isArray(cfg.history)
        ? (cfg.history as Array<{ role: string; content: string }>)
        : [];
  // Drop the trailing duplicate of the NEW prompt (buildSeedMessages ends
  // the seed with it; the Worker appends userMessage itself).
  const prompt = String(cfg.prompt ?? "");
  if (
    history.length > 0 &&
    prompt &&
    history[history.length - 1]!.role === "user" &&
    history[history.length - 1]!.content === prompt
  ) {
    history.pop();
  }
  return history;
}
