// DOM probe: simulate a realistic LIVE tool turn step by step and dump
// the rendered structure (order of the major blocks) at each step —
// ground truth for the "caption at the total bottom" report.
// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, cleanup } from "@testing-library/react";
import React from "react";
import { MessageItem } from "@/components/chat/message-item";
import type { ChatMessage } from "@/types";

vi.mock("@/hooks/use-data", () => ({
  useProviders: () => ({ providers: [] }),
}));

const shape = (parts: unknown[], isStreaming = true): ChatMessage =>
  ({
    id: "live",
    role: "assistant",
    content: "",
    isStreaming,
    createdAt: new Date().toISOString(),
    conversationId: "c1",
    parts,
  }) as unknown as ChatMessage;

const think = (text: string, open: boolean) => ({
  id: "p-think",
  type: "thinking",
  content: text,
  roundStartedAt: 1000,
  ...(open ? {} : { reasoningEndedAt: 3000 }),
});
const tool = (id: string, name: string, status: string, startedAt = 4000, endedAt?: number) => ({
  id,
  type: "tool",
  toolCall: { id: `tc-${id}`, name, args: {}, status, result: endedAt ? "{}" : undefined, startedAt, endedAt },
});
const text = (content: string) => ({
  id: "p-text",
  type: "text",
  content,
  roundStartedAt: 9000,
});

function dump(container: HTMLElement, label: string) {
  const lines: string[] = [];
  container.querySelectorAll<HTMLElement>("*").forEach((el) => {
    const interesting =
      el.getAttribute("aria-label")?.startsWith("Activity —") ||
      el.classList.contains("mb-collapse") ||
      el.getAttribute("role") === "status" ||
      el.closest?.('[aria-label^="Activity —"]');
    if (!interesting) return;
  });
  // Simpler: walk the top-level blocks of the message body in DOM order.
  const header = container.querySelector('[aria-label^="Activity —"]');
  const status = container.querySelector('[role="status"]');
  const order: string[] = [];
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      const cls = child.className && typeof child.className === "string" ? child.className.split(" ").slice(0, 3).join(".") : "";
      const txt = (child.textContent ?? "").trim().slice(0, 60).replace(/\s+/g, " ");
      order.push(`<${child.tagName.toLowerCase()} ${cls}> "${txt}"`);
      walk(child);
    }
  };
  const body = container.firstElementChild!;
  console.log(`\n===== ${label} =====`);
  console.log(`bar header: ${header ? JSON.stringify(header.getAttribute("aria-label")) + " expanded=" + header.getAttribute("aria-expanded") : "NONE"}`);
  console.log(`status line: ${status ? JSON.stringify(status.textContent?.trim()) : "NONE"}`);
  walk(body);
  console.log(order.slice(0, 60).join("\n"));
}

describe("live turn structure probe", () => {
  it("dumps the DOM order at each live stage", () => {
    // Stage 1: thinking streams
    let r = render(React.createElement(MessageItem, { message: shape([think("Let me figure out...", true)]) }));
    dump(r.container, "STAGE 1 — thinking streaming");
    cleanup();
    // Stage 2: thinking settled, first tool RUNNING
    r = render(React.createElement(MessageItem, { message: shape([think("Plan: search the web", false), tool("p-t1", "web_search", "running")]) }));
    dump(r.container, "STAGE 2 — tool RUNNING");
    cleanup();
    // Stage 3: two tools done, text streaming
    r = render(React.createElement(MessageItem, { message: shape([
      think("Plan: search the web", false),
      tool("p-t1", "web_search", "completed", 4000, 7000),
      tool("p-t2", "web_fetch", "running"),
      text("Based on my research, "),
    ]) }));
    dump(r.container, "STAGE 3 — 2nd tool running + text started");
    cleanup();
    // Stage 4: settled
    r = render(React.createElement(MessageItem, { message: shape([
      think("Plan: search the web", false),
      tool("p-t1", "web_search", "completed", 4000, 7000),
      tool("p-t2", "web_fetch", "completed", 7500, 12000),
      text("Based on my research, here is the answer."),
    ], false) }));
    dump(r.container, "STAGE 4 — settled");
    cleanup();
    expect(true).toBe(true);
  });
});
