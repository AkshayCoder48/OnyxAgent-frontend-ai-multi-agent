// @vitest-environment node
/**
 * BEHAVIOR tests for the sandbox runner's APPROACH-LOOP CONTROLLER — the
 * real Python is extracted from the embedded runner source
 * (src/lib/e2b/headless-agent.ts) and EXECUTED, so these pin actual
 * behavior, not strings (same harness as narration-gate.test.ts).
 *
 * THE USER REPORT (Anti-Repetition PRD, 2026-12-29): the model generated
 * dozens of NEARLY identical sentences —
 *   "Let me try fetching the generator page through a different approach."
 *   "Let me try to find the token by looking at the bridge source code."
 *   "Let me try fetching the generator page through a different proxy."
 *   "Let me try examining the bridge source more carefully."
 *   "Let me try fetching the generator page with different headers."
 * — the literal RetryBudget never tripped (secondary args differ each
 * time) and the exact-signature guard never fired (the wording changes).
 * The controller must catch exactly this class while leaving genuine
 * retries and multi-tool progression alone.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const TS_SRC = readFileSync(
  join(process.cwd(), "src/lib/e2b/headless-agent.ts"),
  "utf8",
);

function extractRunnerPython(): string {
  const marker = "# OnyxAgent headless orchestrator";
  const idx = TS_SRC.indexOf(marker);
  if (idx < 0) throw new Error("runner marker not found");
  const start = TS_SRC.lastIndexOf("`", idx);
  let end = -1;
  for (let i = start + 1; i < TS_SRC.length; i++) {
    const ch = TS_SRC[i] as string;
    if (ch === "`") {
      end = i;
      break;
    }
  }
  return TS_SRC.slice(start + 1, end);
}

function runPython(program: string): { code: number; stdout: string; stderr: string } {
  const r = spawnSync("python3", ["-c", program], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Drive the controller through a scripted round sequence. */
function controllerProgram(roundsJson: string): string {
  const py = extractRunnerPython();
  // Slice the module up to the controller definition + its helpers (stop
  // before the rest of the runner — it needs the sandbox environment).
  const cut = py.indexOf("def _result_is_error");
  const module = py.slice(0, cut);
  return `${module}

import json
rounds = json.loads(${JSON.stringify(roundsJson)})
ctrl = ApproachLoopController()
events = []
for r in rounds:
    ctrl.record_round(r["narration"], r.get("calls") or [], r.get("ok") or [])
    verdict, payload = ctrl.evaluate()
    if verdict != "allow":
        events.append({"round": r["name"], "verdict": verdict, "nudged": ctrl.nudged,
                       "streak": ctrl.no_evidence_streak,
                       "mentions_tried": "Approaches already tried" in (payload or ""),
                       "lists_target": "perchance" in (payload or "") or "generator" in (payload or "")})
print(json.dumps(events))
`;
}

const tc = (name: string, args: Record<string, unknown>) => ({
  function: { name, arguments: JSON.stringify(args) },
});

describe("ApproachLoopController (the reported 'Let me try…' loop)", () => {
  it("the EXACT user report: re-worded narration + same target through varied secondary args escalates to nudge", () => {
    // Five rounds of the reported pattern: each "fetch the generator page"
    // via a DIFFERENT secondary route (approach / proxy / headers), each
    // failing. Narration is re-worded every round.
    const rounds = [
      {
        name: "r1", narration: "Let me try fetching the generator page through a different approach.",
        calls: [tc("web_fetch", { url: "https://perchance.org/generator", proxy: "p1" })], ok: [false],
      },
      {
        name: "r2", narration: "Let me try to find the token by looking at the bridge source code.",
        calls: [tc("read_file", { path: "bridge.js" })], ok: [false],
      },
      {
        name: "r3", narration: "Let me try fetching the generator page through a different proxy.",
        calls: [tc("web_fetch", { url: "https://perchance.org/generator", proxy: "p2" })], ok: [false],
      },
      {
        name: "r4", narration: "Let me try examining the bridge source more carefully.",
        calls: [tc("read_file", { path: "bridge.js" })], ok: [false],
      },
      {
        name: "r5", narration: "Let me try fetching the generator page with different headers.",
        calls: [tc("web_fetch", { url: "https://perchance.org/generator", headers: { ua: "x" } })], ok: [false],
      },
    ];
    const { code, stdout, stderr } = runPython(controllerProgram(JSON.stringify(rounds)));
    expect(code).toBe(0);
    const events = JSON.parse(stdout.trim()) as Array<{
      verdict: string; nudged: boolean; mentions_tried: boolean; lists_target: boolean;
    }>;
    expect(events.length).toBeGreaterThan(0);
    // The same (web_fetch, perchance.org/generator) approach hit the cap →
    // the controller fires (nudge at the reported pattern, then stop if it
    // persists).
    expect(events[0]!.verdict === "nudge" || events[0]!.verdict === "stop").toBe(true);
    expect(events[0]!.nudged).toBe(true);
    // The nudge carries the ATTEMPTED-APPROACHES memory naming the target.
    expect(events[0]!.mentions_tried).toBe(true);
    expect(events[0]!.lists_target).toBe(true);
    // One escalation per controller lifetime for the nudge tier.
    expect(events.filter((e) => e.verdict === "nudge").length).toBe(1);
  });

  it("persistence after the nudge ends the loop with an honest stop (no endless rounds)", () => {
    // The pattern continues past the nudge — the controller must STOP.
    const rounds = [];
    const narrations = [
      "Let me try fetching the generator page through a different approach.",
      "Let me try fetching the generator page through a different proxy.",
      "Let me try fetching the generator page with different headers.",
      "Let me try fetching the generator page once more with new settings.",
      "Let me try fetching the generator page again after checking.",
      "Let me try fetching the generator page one more time now.",
    ];
    for (let i = 0; i < narrations.length; i++) {
      rounds.push({
        name: `r${i + 1}`, narration: narrations[i]!,
        calls: [tc("web_fetch", { url: "https://perchance.org/generator", proxy: `p${i}` })],
        ok: [false],
      });
    }
    const { code, stdout } = runPython(controllerProgram(JSON.stringify(rounds)));
    expect(code).toBe(0);
    const events = JSON.parse(stdout.trim()) as Array<{ verdict: string }>;
    const verdicts = events.map((e) => e.verdict);
    // nudge once, then stop — the loop never runs unbounded.
    expect(verdicts).toContain("nudge");
    expect(verdicts[verdicts.length - 1]).toBe("stop");
    expect(verdicts.filter((v) => v === "nudge").length).toBe(1);
  });

  it("legitimate multi-tool progression NEVER trips (different targets, successes)", () => {
    // A healthy research run: different resources each round, several
    // succeed — the controller must stay silent throughout.
    const rounds = [
      {
        name: "r1", narration: "I'll check the environment first.",
        calls: [tc("run_terminal", { command: "node --version" })], ok: [true],
      },
      {
        name: "r2", narration: "Now let me read the README to understand the scaffold.",
        calls: [tc("read_file", { path: "README.md" })], ok: [true],
      },
      {
        name: "r3", narration: "Let me look up the caching best practices in the docs.",
        calls: [tc("web_fetch", { url: "https://expressjs.com/en/starter/static-files.html" })], ok: [true],
      },
      {
        name: "r4", narration: "Time to create the server file.",
        calls: [tc("create_file", { path: "server.js" })], ok: [true],
      },
      {
        name: "r5", narration: "Let me verify the server responds.",
        calls: [tc("run_terminal", { command: "curl -s localhost:3000" })], ok: [true],
      },
    ];
    const { code, stdout } = runPython(controllerProgram(JSON.stringify(rounds)));
    expect(code).toBe(0);
    const events = JSON.parse(stdout.trim()) as unknown[];
    expect(events).toEqual([]);
  });

  it("a legitimate retry after NEW information is allowed (one failed probe, then a different successful one)", () => {
    // Round 1 fails on target A. Round 2 SUCCEEDS on a different target
    // (new information), round 3 retries A with a fix — allowed.
    const rounds = [
      {
        name: "r1", narration: "Let me install the dependency.",
        calls: [tc("run_terminal", { command: "pip install fastapi" })], ok: [false],
      },
      {
        name: "r2", narration: "Let me check the Python version to understand the failure.",
        calls: [tc("run_terminal", { command: "python3 --version" })], ok: [true],
      },
      {
        name: "r3", narration: "Now let me retry the install with the right index.",
        calls: [tc("run_terminal", { command: "pip install fastapi --index-url x" })], ok: [true],
      },
    ];
    const { code, stdout } = runPython(controllerProgram(JSON.stringify(rounds)));
    expect(code).toBe(0);
    const events = JSON.parse(stdout.trim()) as unknown[];
    expect(events).toEqual([]);
  });

  it("the same (tool, target) hammered past the cap trips even with varied narration", () => {
    const rounds = [];
    for (let i = 0; i < 6; i++) {
      rounds.push({
        name: `r${i + 1}`, narration: `Attempt number ${i + 1} with completely unique words ${i}.`,
        calls: [tc("web_fetch", { url: "https://example.com/api", mode: `m${i}` })],
        ok: [false],
      });
    }
    const { code, stdout } = runPython(controllerProgram(JSON.stringify(rounds)));
    expect(code).toBe(0);
    const events = JSON.parse(stdout.trim()) as Array<{ verdict: string }>;
    expect(events.length).toBeGreaterThan(0);
    expect(["nudge", "stop"]).toContain(events[0]!.verdict);
  });
});
