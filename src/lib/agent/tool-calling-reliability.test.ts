import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { HEADLESS_RUNNER_PY, HEADLESS_RUNNER_VERSION } from "@/lib/e2b/headless-agent";
import { mergeStreamedToolName } from "@/lib/agent/runtime";
import { createExecutionChatStore } from "@/stores/chat-store";
import { AgentEventProcessor } from "@/lib/agent/event-processor";
import { executionHub } from "@/lib/agent/execution-hub";

describe("P0 Tool-Calling & Background Execution Reliability", () => {
  it("bumps HEADLESS_RUNNER_VERSION and compiles valid Python AST with working wire-hygiene & SSE parsers", () => {
    expect(HEADLESS_RUNNER_VERSION).toBeGreaterThanOrEqual(15);

    const probe = `
import ast, io, json, sys, types

src = sys.stdin.read()
ast.parse(src)

ns = {"__name__": "onyx_runner_test"}
exec(compile(src, "headless_runner.py", "exec"), ns)

# 1. strip_wire_metadata ALWAYS removes internal reasoning & sanitizes malformed tool args
dirty = [
    {"role": "system", "content": "sys"},
    {
        "role": "assistant",
        "content": "checking",
        "reasoning": "internal chain of thought",
        "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "run_terminal", "arguments": '{"command": "ls"}'}} ,
            {"id": "c2", "type": "function", "function": {"name": "create_file", "arguments": '{"path": "unterminated'}},
        ],
    },
    {"role": "tool", "tool_call_id": "c1", "name": "run_terminal", "content": "ok"},
]
clean = ns["strip_wire_metadata"](dirty)
assert "reasoning" not in clean[1], "reasoning leaked onto wire"
assert json.loads(clean[1]["tool_calls"][0]["function"]["arguments"]) == {"command": "ls"}
repaired = json.loads(clean[1]["tool_calls"][1]["function"]["arguments"])
assert "_malformed_arguments" in repaired

# 2. _merge_streamed_name handles chunked, repeated, and cumulative tool names
merge = ns["_merge_streamed_name"]
assert merge("", "run_terminal") == "run_terminal"
assert merge("run_terminal", "run_terminal") == "run_terminal"
assert merge("run_", "terminal") == "run_terminal"
assert merge("run_", "run_terminal") == "run_terminal"
assert merge("run_terminal", "run_") == "run_terminal"

# 3. parse_sse_stream handles repeated full names, partial chunks, legacy function_call, stop_reason & malformed args preservation
ns["EVENTS_PATH"] = "/tmp/onyx_p0_test_events.jsonl"
ns["reset_events"]()

class FakeResp:
    def __init__(self, lines):
        self._lines = [l.encode("utf-8") for l in lines]
    def __iter__(self):
        return iter(self._lines)

sse_lines = [
    "data: " + json.dumps({"choices": [{"delta": {"content": "Let me inspect."}}]}),
    "data: " + json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "run_", "arguments": '{"command":'}}]}}]}),
    "data: " + json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"name": "terminal", "arguments": ' "pwd"}'}}]}}]}),
    "data: " + json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 1, "id": "call_2", "function": {"name": "read_file", "arguments": '{"path": "broken'}}]}}]}),
    "data: " + json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 1, "function": {"name": "read_file"}}]}, "stop_reason": "tool_calls"}]}),
    "data: [DONE]",
]
parsed = ns["parse_sse_stream"](FakeResp(sse_lines), "req_test")
assert parsed["finish_reason"] == "tool_calls"
assert len(parsed["tool_calls"]) == 2
assert parsed["tool_calls"][0]["function"]["name"] == "run_terminal"
assert json.loads(parsed["tool_calls"][0]["function"]["arguments"]) == {"command": "pwd"}
assert parsed["tool_calls"][1]["function"]["name"] == "read_file"
assert parsed["tool_calls"][1]["function"]["arguments"] == '{"path": "broken', "malformed args must be preserved, not turned into {}"

# Legacy delta.function_call
legacy_lines = [
    "data: " + json.dumps({"choices": [{"delta": {"function_call": {"name": "list_folder", "arguments": '{"path":"."}'}}, "finish_reason": "function_call"}]}),
    "data: [DONE]",
]
legacy = ns["parse_sse_stream"](FakeResp(legacy_lines), "req_legacy")
assert len(legacy["tool_calls"]) == 1
assert legacy["tool_calls"][0]["function"]["name"] == "list_folder"

# 4. Fallback tool call extraction (fenced + XML + DSML)
bt3 = chr(96) * 3
fenced_text = "Checking files." + chr(10) + bt3 + "tool_call" + chr(10) + '{"name":"list_folder","arguments":{"path":"."}}' + chr(10) + bt3
fb_calls, fb_clean = ns["_extract_fallback_tool_calls"](fenced_text, 1)
assert len(fb_calls) == 1
assert fb_calls[0]["function"]["name"] == "list_folder"
assert bt3 not in fb_clean

xml_text = 'Doing it <tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>'
xml_calls, xml_clean = ns["_extract_fallback_tool_calls"](xml_text, 1)
assert len(xml_calls) == 1
assert xml_calls[0]["function"]["name"] == "read_file"
assert "<tool_call>" not in xml_clean

# 5. Narration detector catches forward promises and spares completed answers
assert ns["_looks_like_action_narration"]("Let me check the package.json file now.") is True
assert ns["_looks_like_action_narration"]("I will run the build to verify.") is True
assert ns["_looks_like_action_narration"]("All 12 tests passed and the build succeeded.") is False

print("PYTHON_P0_OK")
`;

    const out = execFileSync("python3", ["-c", probe], {
      input: HEADLESS_RUNNER_PY,
      encoding: "utf-8",
    });
    expect(out.trim()).toBe("PYTHON_P0_OK");
  });

  it("mergeStreamedToolName handles chunked, repeated, and cumulative tool names cleanly", () => {
    expect(mergeStreamedToolName("", "run_terminal")).toBe("run_terminal");
    expect(mergeStreamedToolName("run_terminal", "run_terminal")).toBe("run_terminal");
    expect(mergeStreamedToolName("run_", "terminal")).toBe("run_terminal");
    expect(mergeStreamedToolName("run_", "run_terminal")).toBe("run_terminal");
    expect(mergeStreamedToolName("run_terminal", "run_")).toBe("run_terminal");
  });

  it("event-processor preserves tool_call_delta arguments when tool name repeats or chunks", () => {
    const store = createExecutionChatStore();
    const proc = new AgentEventProcessor({
      store,
      getConversationId: () => "conv_tool_delta",
    });
    proc.handle({
      type: "model_request_start",
      data: { round: 1, generation_id: "gen_1" },
    });
    proc.handle({
      type: "tool_call",
      data: {
        tool_call_id: "tc_1",
        tool_name: "run_terminal",
        args: { _streaming: "" },
        _preemit: true,
        generation_id: "gen_1",
      },
    });
    proc.handle({
      type: "tool_call_delta",
      data: {
        tool_calls: [
          { index: 0, id: "tc_1", name: "run_", arguments: '{"command":"ec' },
          { index: 0, id: "tc_1", name: "terminal", arguments: 'ho hi"}' },
          { index: 0, id: "tc_1", name: "run_terminal" },
        ],
        generation_id: "gen_1",
      },
    });

    const buf = (proc as unknown as { toolArgBuffer: Map<number, { id: string; name: string; args: string }> })
      .toolArgBuffer.get(0);
    expect(buf?.name).toBe("run_terminal");
    expect(buf?.args).toBe('{"command":"echo hi"}');
    proc.dispose();
  });

  it("chat-store inserts paragraph separator when multi-round text spans a round or tool boundary", () => {
    const store = createExecutionChatStore();
    store.getState().addMessage({
      id: "m1",
      role: "assistant",
      content: "",
      timestamp: new Date(),
      isStreaming: true,
      parts: [],
      toolCalls: [],
    });

    store.getState().appendTextDelta("m1", "First round prose.", 1);
    store.getState().addToolCallPart(
      "m1",
      { id: "tc1", name: "run_terminal", args: { command: "ls" }, status: "completed" },
      1,
    );
    store.getState().appendTextDelta("m1", "Second round summary.", 2);

    const msg = store.getState().messages.find((m) => m.id === "m1");
    expect(msg?.content).toBe("First round prose.\n\nSecond round summary.");
    expect(msg?.parts?.filter((p) => p.type === "text")).toHaveLength(2);
  });

  it("executionHub deduplicates concurrent resume calls and enforces terminal immutability", () => {
    const convId = `conv_p0_${Date.now()}`;
    const first = executionHub.createExecution({
      conversationId: convId,
      mode: "background",
      trigger: "resume",
    });
    const dup = executionHub.createExecution({
      conversationId: convId,
      mode: "background",
      trigger: "resume",
    });

    expect(dup.id).toBe(first.id);

    executionHub.stopExecution(first.id);
    expect(first.status).toBe("stopped");
    expect(first.lifecycleState).toBe("CANCELLED");

    // Late completion after explicit user stop must NOT overwrite CANCELLED
    executionHub.finishExecution(first.id, "completed");
    expect(first.status).toBe("stopped");
    expect(first.lifecycleState).toBe("CANCELLED");
  });
});
