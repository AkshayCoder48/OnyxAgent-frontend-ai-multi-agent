import { describe, expect, it, vi } from "vitest";

import {
  COMPACTION_TAIL_MESSAGES,
  DEFAULT_COMPACTION_THRESHOLD_TOKENS,
  TokenCalibration,
  buildCompactionInstruction,
  callCompactionModel,
  compactedContextMessage,
  effectiveCompactionThreshold,
  estimateTokensForMessages,
  rebuildContextAfterCompaction,
  validateCompactedMarkdown,
} from "@/lib/agent/context-compaction";
import type { ChatCompletionMessage } from "@/lib/agent/runtime";

function msg(role: ChatCompletionMessage["role"], content: string, extra: Partial<ChatCompletionMessage> = {}): ChatCompletionMessage {
  return { role, content, ...extra };
}

const VALID_MD = [
  "# Compacted Agent Context",
  "## Current User Request",
  "Build the dashboard.",
  "## Project Context",
  "Next.js app.",
  "## Completed Work",
  "- created src/app.ts",
  "## Current Progress",
  "Styling the tables.",
  "## Pending Tasks",
  "- tests",
  "## Important Decisions",
  "Use Tailwind.",
  "## Tool Execution History",
  "- write_file src/app.ts",
  "## Errors and Issues",
  "none",
  "## Important File References",
  "src/app.ts",
  "## Active Agent State",
  "main agent",
  "## Next Actions",
  "Write the tests.",
].join("\n");

describe("effectiveCompactionThreshold", () => {
  it("keeps the 128K default for big-window models", () => {
    expect(effectiveCompactionThreshold("gpt-4o")).toBe(DEFAULT_COMPACTION_THRESHOLD_TOKENS);
    expect(effectiveCompactionThreshold("claude-3-7-sonnet")).toBe(DEFAULT_COMPACTION_THRESHOLD_TOKENS);
  });

  it("shrinks for models with a smaller resolved window (never after the window)", () => {
    // Unknown ids resolve to the SAFE 32K fallback in model-context.
    const t = effectiveCompactionThreshold("totally-unknown-llm-x1");
    expect(t).toBeLessThan(DEFAULT_COMPACTION_THRESHOLD_TOKENS);
    expect(t).toBeGreaterThanOrEqual(8_000);
    expect(t).toBeLessThanOrEqual(32_000 * 0.8 + 1);
  });
});

describe("estimateTokensForMessages", () => {
  it("counts content + per-message overhead + tool_calls JSON", () => {
    const tokens = estimateTokensForMessages([
      msg("user", "hello world, this is a test message"),
      msg("assistant", "sure", {
        tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{\"query\":\"cats\"}" } }],
      }),
    ]);
    expect(tokens).toBeGreaterThan(0);
    // CJK text is denser (≈1 token/1.5 chars) than the same-length Latin
    // text (≈1 token/3.5 chars) — the conservative estimator must agree.
    const latin = estimateTokensForMessages([msg("user", "abcd efgh ijkl mnop qrst")]);
    const cjk = estimateTokensForMessages([msg("user", "这是一段很长的中文文本内容示例啊")]);
    expect(cjk).toBeGreaterThan(latin);
  });
});

describe("TokenCalibration", () => {
  it("converges towards the provider's own tokenizer ratio and applies it", () => {
    const cal = new TokenCalibration();
    // Provider says our heuristic underestimates by 2×.
    for (let i = 0; i < 10; i++) cal.anchor(2_000, 1_000);
    expect(cal.apply(500)).toBeGreaterThan(900);
    // An anomalous report can never blow the factor out of the 0.25–4 band.
    cal.anchor(1, 1_000);
    expect(cal.apply(1_000)).toBeLessThanOrEqual(4_100);
  });

  it("ignores non-positive reports", () => {
    const cal = new TokenCalibration();
    cal.anchor(-5, 100);
    cal.anchor(NaN, 100);
    expect(cal.apply(100)).toBe(100);
    expect(cal.lastReported).toBeNull();
  });
});

describe("buildCompactionInstruction", () => {
  it("contains every required section heading", () => {
    const instruction = buildCompactionInstruction(null);
    for (const section of [
      "Current User Request",
      "Completed Work",
      "Current Progress",
      "Pending Tasks",
      "Next Actions",
    ]) {
      expect(instruction).toContain(section);
    }
  });

  it("asks the model to merge a previous summary when one exists", () => {
    expect(buildCompactionInstruction("# old summary")).toContain("merge it");
    expect(buildCompactionInstruction(null)).not.toContain("merge it");
  });
});

describe("validateCompactedMarkdown", () => {
  it("accepts a complete document", () => {
    expect(validateCompactedMarkdown(VALID_MD)).toEqual({ ok: true, missing: [] });
  });

  it("rejects a summary that lost essential sections (retry-worthy)", () => {
    const broken = VALID_MD.replace("## Pending Tasks", "## Dropped").replace("## Next Actions", "## Dropped2");
    const res = validateCompactedMarkdown(broken);
    expect(res.ok).toBe(false);
    expect(res.missing).toContain("Pending Tasks");
    expect(res.missing).toContain("Next Actions");
  });
});

describe("rebuildContextAfterCompaction", () => {
  it("keeps system messages, the original user request, the compacted markdown and the recent tail", () => {
    const messages: ChatCompletionMessage[] = [
      msg("system", "system prompt"),
      msg("user", "original task"),
      msg("assistant", "step 1"),
      msg("user", "more details"),
      msg("assistant", "step 2"),
      msg("user", "keep this"),
      msg("assistant", "step 3"),
      msg("user", "and this"),
    ];
    const { rebuilt, tail } = rebuildContextAfterCompaction(messages, VALID_MD, 4);
    // System prompt first, original request preserved verbatim.
    expect(rebuilt[0]).toEqual(msg("system", "system prompt"));
    expect(rebuilt[1]).toEqual(msg("user", "original task"));
    // The compacted markdown rides as ONE message.
    const injected = rebuilt.find(
      (m) => m.role === "user" && (m.content ?? "").includes("[SYSTEM: Compacted conversation context"),
    );
    expect(injected).toBeTruthy();
    expect(injected!.content).toContain("# Compacted Agent Context");
    // The recent tail is verbatim.
    expect(tail.length).toBeGreaterThan(0);
    expect(tail[tail.length - 1]).toEqual(msg("user", "and this"));
  });

  it("never splits an assistant tool_calls message from its tool results (strict-gateway pair safety)", () => {
    const messages: ChatCompletionMessage[] = [
      msg("system", "sys"),
      msg("user", "task"),
      msg("assistant", "old narration"),
      msg("user", "middle exchange"),
      msg("assistant", "need tools", {
        tool_calls: [{ id: "call_1", type: "function", function: { name: "run_terminal", arguments: "{\"command\":\"ls\"}" } }],
      }),
      msg("tool", "file-a\nfile-b"),
    ];
    // Tail count 1 would start ON the tool result — the walk-back pulls the
    // owning assistant message in so the pair stays adjacent.
    const { rebuilt } = rebuildContextAfterCompaction(messages, VALID_MD, 1);
    const toolIdx = rebuilt.findIndex((m) => m.role === "tool");
    const ownerIdx = rebuilt.findIndex(
      (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc.id === "call_1"),
    );
    expect(toolIdx).toBeGreaterThan(-1);
    expect(ownerIdx).toBeGreaterThan(-1);
    expect(ownerIdx).toBe(toolIdx - 1);
  });

  it("defaults to the documented tail size", () => {
    expect(COMPACTION_TAIL_MESSAGES).toBe(6);
  });

  it("compacts the middle away (the markdown carries its essence)", () => {
    const messages: ChatCompletionMessage[] = [
      msg("system", "s"),
      msg("user", "task"),
      msg("assistant", "a1"), // compacted away
      msg("user", "u1"), // compacted away
      msg("assistant", "a2"), // tail (last 3)
      msg("user", "current"), // tail
      msg("assistant", "latest"), // tail
    ];
    const { compactedAway, tail } = rebuildContextAfterCompaction(messages, VALID_MD, 3);
    expect(compactedAway.length).toBe(2);
    expect(tail.length).toBe(3);
  });
});

describe("compactedContextMessage", () => {
  it("labels the injected summary so the model treats it as established facts", () => {
    const m = compactedContextMessage("# Compacted Agent Context\n…");
    expect(m.role).toBe("user");
    expect(m.content).toContain("[SYSTEM: Compacted conversation context");
  });
});

describe("callCompactionModel", () => {
  const provider = {
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "test-model",
  };

  it("posts to the SAME provider chat-completions URL with the instruction + context", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: VALID_MD } }], usage: { total_tokens: 1234 } }),
          { status: 200 },
        ),
    );
    const result = await callCompactionModel({
      provider,
      instruction: "summarize",
      contextMessages: [msg("user", "hello"), msg("assistant", "hi")],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.example.com/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("test-model");
    expect(body.stream).toBe(false);
    expect(body.messages[0]).toEqual({ role: "user", content: "summarize" });
    expect(body.messages).toHaveLength(3);
    expect(result.markdown).toContain("# Compacted Agent Context");
    expect(result.usageTokens).toBe(1234);
  });

  it("throws with the HTTP status + body detail on failure (retry path)", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("rate limited", { status: 429 }),
    );
    await expect(
      callCompactionModel({
        provider,
        instruction: "summarize",
        contextMessages: [],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 429/);
  });

  it("throws on an empty compaction response", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), { status: 200 }),
    );
    await expect(
      callCompactionModel({
        provider,
        instruction: "x",
        contextMessages: [],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/empty/);
  });
});
