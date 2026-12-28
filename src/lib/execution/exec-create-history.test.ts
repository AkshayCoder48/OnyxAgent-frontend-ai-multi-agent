// @vitest-environment jsdom
/**
 * The amnesia fix (2026-12-28, "ai forgets everything after every
 * response"): the run config carries the conversation as seed_messages
 * ([system, ...prior user/assistant turns, THE NEW PROMPT]) — exec_create
 * used to read a nonexistent `history` field, so every background turn was
 * submitted with an EMPTY history and the model answered each message as a
 * brand-new chat. These tests pin the derivation the route now uses.
 */
import { describe, expect, it } from "vitest";
import { execCreateHistoryFromConfig } from "@/lib/execution/exec-create-history";

describe("execCreateHistoryFromConfig (the Worker-lane amnesia fix)", () => {
  it("derives history from seed_messages — the reported bug shipped [] every turn", () => {
    const out = execCreateHistoryFromConfig({
      prompt: "So why you got bad_token?",
      system_prompt: "You are Onyx.",
      seed_messages: [
        { role: "system", content: "You are Onyx." },
        { role: "user", content: "Generate 110+ images of 2b, hinata, tsunade…" },
        {
          role: "assistant",
          content:
            "I investigated the skill… every generate request returns bad_token.\n[Tool activity: …]",
        },
        { role: "user", content: "So why you got bad_token?" },
      ],
    });
    // The system entry and the trailing new-prompt duplicate are dropped;
    // the prior turns (user + assistant, tool activity included) survive.
    expect(out).toEqual([
      { role: "user", content: "Generate 110+ images of 2b, hinata, tsunade…" },
      {
        role: "assistant",
        content:
          "I investigated the skill… every generate request returns bad_token.\n[Tool activity: …]",
      },
    ]);
  });

  it("keeps history when the last seed entry is NOT the prompt (nothing popped)", () => {
    const out = execCreateHistoryFromConfig({
      prompt: "make a server",
      seed_messages: [
        { role: "user", content: "make a server" },
        { role: "assistant", content: "What kind of server?" },
      ],
    });
    expect(out).toEqual([
      { role: "user", content: "make a server" },
      { role: "assistant", content: "What kind of server?" },
    ]);
  });

  it("falls back to cfg.history when no seed_messages exist (legacy shapes)", () => {
    const out = execCreateHistoryFromConfig({
      prompt: "hi",
      history: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi there" },
      ],
    });
    expect(out).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi there" },
    ]);
  });

  it("first-message send (seed = system + new prompt only) yields empty history", () => {
    const out = execCreateHistoryFromConfig({
      prompt: "make a server",
      seed_messages: [
        { role: "system", content: "You are Onyx." },
        { role: "user", content: "make a server" },
      ],
    });
    expect(out).toEqual([]);
  });

  it("drops empty/garbage entries and keeps the LAST duplicate only when it matches the prompt", () => {
    const out = execCreateHistoryFromConfig({
      prompt: "again",
      seed_messages: [
        { role: "assistant", content: "   " }, // whitespace-only — dropped
        { role: "user", content: "again" },
        { role: "user", content: "again" }, // trailing duplicate — popped once
      ],
    });
    expect(out).toEqual([{ role: "user", content: "again" }]);
  });
});
