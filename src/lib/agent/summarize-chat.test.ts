// @vitest-environment node
/**
 * "Summarize This Chat" (PRD 1 §C, 2026-12-30) — pure-function tests.
 *
 * Pins the three hard guarantees of the manual on-demand summary:
 *   1. The eight required section headings ride along in the prompt spec.
 *   2. Transcript rendering keeps roles, tool markers, and giant-message
 *      head/tail excerpts (display-only cut — never touches storage).
 *   3. Segmentation splits on MESSAGE boundaries within the char budget.
 * The provider resolution + LLM call are covered by live E2E, not here.
 */
import { describe, it, expect } from "vitest";
import {
  SUMMARIZE_SECTION_HEADINGS,
  renderTranscript,
  segmentMessages,
} from "./summarize-chat";
import type { ConversationMessage } from "@/types";

function msg(role: "user" | "assistant", content: string, id = Math.random().toString(36).slice(2)): ConversationMessage {
  return {
    id,
    conversation_id: "c1",
    role,
    content,
    created_at: new Date().toISOString(),
  };
}

describe("Summarize This Chat (PRD 1 §C)", () => {
  it("exports exactly the eight required sections in order", () => {
    expect([...SUMMARIZE_SECTION_HEADINGS]).toEqual([
      "Chat Overview",
      "What Has Been Built",
      "What Has Been Completed",
      "Current Work",
      "What Needs To Be Done",
      "Technical Details",
      "Important User Instructions",
      "Future Roadmap",
    ]);
  });

  it("renders the transcript with roles and tool markers", () => {
    const messages = [
      msg("user", "Build the login page"),
      {
        ...msg("assistant", "Created the page"),
        tool_calls: [
          {
            id: "tc1",
            message_id: "m",
            tool_call_id: "tc1",
            tool_name: "create_file",
            args: {},
            status: "completed",
            started_at: "2026-12-30T00:00:00Z",
          },
        ],
      } as ConversationMessage,
    ];
    const out = renderTranscript("My chat", messages);
    expect(out).toContain("Conversation: My chat");
    expect(out).toContain("### User");
    expect(out).toContain("Build the login page");
    expect(out).toContain("### Onyx");
    expect(out).toContain("[tool: create_file]");
  });

  it("cuts a giant message to a head+tail excerpt with an honesty marker (display-only)", () => {
    const giant = "x".repeat(30_000);
    const out = renderTranscript("T", [msg("user", giant)]);
    expect(out.length).toBeLessThan(20_000 + 500);
    expect(out).toContain("this is a display-only cut, the real conversation is untouched");
  });

  it("segments on message boundaries within the char budget", () => {
    const messages = Array.from({ length: 12 }, (_, i) =>
      msg(i % 2 === 0 ? "user" : "assistant", "y".repeat(900)),
    );
    // Budget that fits ~4 messages per segment.
    const segs = segmentMessages(messages, 4_000);
    expect(segs.length).toBeGreaterThan(1);
    for (const seg of segs) {
      // Every segment is a contiguous slice of whole messages.
      const total = seg.reduce((n, m) => n + m.content.length, 0);
      expect(total).toBeLessThanOrEqual(4_000 + 900); // one oversized message may exceed alone
    }
    // No message lost or duplicated.
    expect(segs.flat().length).toBe(messages.length);
  });

  it("an empty conversation yields zero segments", () => {
    expect(segmentMessages([], 10_000)).toEqual([]);
  });
});
