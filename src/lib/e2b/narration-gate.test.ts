// @vitest-environment node
/**
 * BEHAVIOR tests for the sandbox runner's narration gate — the real Python
 * is extracted from the embedded runner source (src/lib/e2b/headless-agent.ts)
 * and EXECUTED, so these pin actual behavior, not just strings.
 *
 * The 2026-12-22 user report: "the AI makes the final answer 3+ times,
 * each saying it follows 'The user is enforcing the runtime discipline'"
 * — the narration gate used to challenge SUBSTANTIVE answers that merely
 * ended with a forward-looking sentence, regenerating near-duplicate
 * finals. The SUBSTANCE GATE accepts work-reporting answers; the pure
 * narration stub (the 2026-10-21 endless-narration bug) is still caught.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const TS_SRC = readFileSync(
  join(process.cwd(), "src/lib/e2b/headless-agent.ts"),
  "utf8",
);

/**
 * Extract the embedded Python runner source. The runner is a String.raw
 * template literal — escapes are NOT processed, so the slice between the
 * backticks IS the delivered Python, byte-for-byte.
 */
function extractRunnerPython(): string {
  const marker = "# OnyxAgent headless orchestrator";
  const idx = TS_SRC.indexOf(marker);
  if (idx === -1) throw new Error("runner marker not found");
  const start = TS_SRC.lastIndexOf("`", idx);
  let i = start + 1;
  for (; i < TS_SRC.length; i++) {
    const ch = TS_SRC[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") break;
  }
  return TS_SRC.slice(start + 1, i);
}

function runNarrationGateCases(cases: Array<{ text: string; expected: boolean }>): {
  ok: boolean;
  stderr: string;
} {
  const py = extractRunnerPython();
  const m = /def _looks_like_action_narration[\s\S]*?(?=\ndef |\nclass )/.exec(py);
  if (!m) throw new Error("_looks_like_action_narration not found in runner source");
  // JSON string literals are valid Python string literals (\n, \uXXXX and
  // \" escapes all match Python's grammar); booleans map to True/False.
  const pyCases = cases
    .map(
      (c) =>
        `{"text": ${JSON.stringify(c.text)}, "expected": ${c.expected ? "True" : "False"}}`,
    )
    .join(",\n");
  const program = `
import re as _re
${m[0]}
cases = [
${pyCases}
]
for i, case in enumerate(cases):
    got = _looks_like_action_narration(case["text"])
    if got != case["expected"]:
        raise SystemExit(f"case {i}: expected {case['expected']}, got {got} :: {case['text'][:80]}")
print("ALL_CASES_OK")
`;
  const res = spawnSync("python3", ["-c", program], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  if (res.error) {
    return { ok: false, stderr: `spawn failed: ${String(res.error.message)}` };
  }
  return {
    ok: /ALL_CASES_OK/.test(res.stdout ?? ""),
    stderr: `${(res.stderr ?? "").slice(0, 1200)}\n[exit ${res.status}] stdout=${(res.stdout ?? "").slice(0, 200)}`,
  };
}

describe("_looks_like_action_narration (real Python, extracted + executed)", () => {
  const CASES: Array<{ text: string; expected: boolean; why: string }> = [
    {
      why: "substantive answer ending with a benign forward-looking close is a FINAL ANSWER",
      text:
        "I completed the website task. The build ran and passed with 12 tests.\n" +
        "I verified the deployment: the server started on port 3000 and the health\n" +
        "check returned 200. All assets uploaded to the CDN.\n" +
        "I'll continue monitoring if anything looks off.",
      expected: false,
    },
    {
      why: "the 2026-10-21 pure-narration stub is STILL caught",
      text: "I can see the input field on the page. Let me type a request and send it to the AI helper.",
      expected: true,
    },
    {
      why: "code-backed answers are never challenged",
      text:
        "Here is the parser:\n```python\ndef parse(x): return x\n```\n" +
        "The tests passed. I will keep the structure as-is.",
      expected: false,
    },
    {
      why: "promise-dominated plans with no completed work are still caught",
      text: "First, I will check the config. Then I will create the module. Next step: write tests.",
      expected: true,
    },
    {
      why: "results + ONE benign promise reads as finished work",
      text: "The install succeeded and the service started. All 3 endpoints returned valid JSON. I'll clean up the temp files later.",
      expected: false,
    },
    {
      why: "the user-report shape: a final answer with rule-recital narration is accepted (never re-generated 3x)",
      text:
        "As required by the runtime discipline the user is enforcing, I verified everything: " +
        "the upload completed, tests passed, the build succeeded. I will now give my final answer once: done.",
      expected: false,
    },
  ];

  it("all behavior cases pass on the REAL extracted Python", () => {
    const res = runNarrationGateCases(CASES.map(({ text, expected }) => ({ text, expected })));
    if (!res.ok) throw new Error(res.stderr);
    expect(res.ok).toBe(true);
  });

  it("the substance gate + verb parity are in the runner source", () => {
    expect(TS_SRC).toContain("SUBSTANCE GATE");
    expect(TS_SRC).toContain("len(past_markers) > len(future_promises)");
    // Browser-action verbs now match runtime.ts's broader list (parity).
    expect(TS_SRC).toMatch(/launch\|type\|ask\|send\|fill\|enter\|click\|submit/);
  });
});
