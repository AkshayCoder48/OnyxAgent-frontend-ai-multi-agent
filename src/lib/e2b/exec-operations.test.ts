// @vitest-environment node
/**
 * The rebuild PRD's new server-side surface, behaviorally:
 *  · execOperations (See Raw) — groups the runner's ACTUALLY RECORDED
 *    events into per-operation records (provider requests + tool
 *    executions) and masks anything secret-shaped at the boundary.
 *  · The pause model — the poll loop NEVER probes a paused sandbox (any
 *    connect auto-resumes it, which would defeat the pause), and the pause
 *    actions drive exec_pause/exec_resume + the store mirror only.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { execOperations } from "./exec-controller";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const USE_CHAT = read("src/hooks/use-chat.ts");
const DETACHED_RUN = read("src/lib/agent/detached-run.ts");

type SandboxLike = {
  sandboxId: string;
  files: { read: (path: string, o?: { format?: string }) => Promise<string> };
};

function fakeSandbox(files: Record<string, string>): SandboxLike {
  return {
    sandboxId: "sbx_test",
    files: {
      read: async (path: string) => {
        if (path in files) return files[path];
        throw new Error("ENOENT");
      },
    },
  };
}

const ev = (i: number, type: string, data: Record<string, unknown>, ts = 1_700_000_000_000 + i) =>
  JSON.stringify({ i, id: `ev_${i}`, type, ts, exec_id: "x_op", data });

describe("execOperations — See Raw from real recorded events", () => {
  it("groups provider requests + tool executions into ordered operation records with durations + statuses", async () => {
    const sandbox = fakeSandbox({
      "/home/user/.onyx/exec/x_op/events.jsonl": [
        ev(1, "provider.request_started", {
          request_id: "req_1", model: "gpt-test", stream: true, tools: true,
          wire_mode: "full", endpoint: "https://gw/v1/chat/completions", method: "POST", messages_count: 3,
        }, 1000),
        ev(2, "provider.response_received", { request_id: "req_1", http_status: 200, duration_ms: 850 }, 1850),
        ev(3, "tool.started", { call_id: "call_a", name: "create_file", tool_execution_id: "texec_a", args: { path: "projects/app/main.py", content: "x" } }, 2000),
        ev(4, "tool.result", { call_id: "call_a", dispatched: true, duration_ms: 40, ok: true, result: "wrote projects/app/main.py" }, 2040),
        ev(5, "provider.request_started", { request_id: "req_2", model: "gpt-test", stream: true, tools: false, wire_mode: "full", endpoint: "https://gw/v1/chat/completions", method: "POST", messages_count: 4 }, 2100),
        ev(6, "provider.request_failed", { request_id: "req_2", http_status: 429, duration_ms: 120 }, 2220),
      ].join("\n"),
      "/home/user/.onyx/exec/x_op/meta.json": JSON.stringify({
        exec_id: "x_op", state: "completed",
        authorization: "Bearer super-secret", api_key: "sk-secret",
      }),
    });
    const out = (await execOperations(sandbox as never, { executionId: "x_op" })) as {
      operations: Record<string, unknown>[];
      count: number;
      meta: Record<string, unknown>;
    };
    expect(out.count).toBe(3);
    const [req1, tool1, req2] = out.operations;
    // Provider op: endpoint + model + status + duration from the REAL events.
    expect(req1.kind).toBe("ai_provider");
    expect(req1.endpoint).toBe("https://gw/v1/chat/completions");
    expect(req1.model).toBe("gpt-test");
    expect(req1.status).toBe("succeeded");
    expect(req1.http_status).toBe(200);
    expect(req1.duration_ms).toBe(850);
    expect(req1.messages_count).toBe(3);
    // Tool op: name + args + result + duration.
    expect(tool1.kind).toBe("tool");
    expect(tool1.tool_name).toBe("create_file");
    expect((tool1.args as { path: string }).path).toBe("projects/app/main.py");
    expect(tool1.status).toBe("succeeded");
    expect(tool1.duration_ms).toBe(40);
    // Failed provider op keeps its HTTP status.
    expect(req2.status).toBe("failed");
    expect(req2.http_status).toBe(429);
    // REDACTION — anything secret-shaped is masked at the boundary.
    expect(out.meta.authorization).toBe("[redacted]");
    expect(out.meta.api_key).toBe("[redacted]");
    const blob = JSON.stringify(out);
    expect(blob).not.toContain("super-secret");
    expect(blob).not.toContain("sk-secret");
  });

  it("returns an empty list (not an error) when nothing was recorded", async () => {
    const sandbox = fakeSandbox({
      "/home/user/.onyx/exec/x_op/meta.json": JSON.stringify({ exec_id: "x_op", state: "completed" }),
    });
    const out = (await execOperations(sandbox as never, { executionId: "x_op" })) as {
      operations: unknown[]; count: number;
    };
    expect(out.count).toBe(0);
    expect(out.operations).toEqual([]);
  });
});

describe("pause model — the frontend never cancels, pausing never probes", () => {
  it("the poll loop NEVER calls the sandbox while paused (a connect would auto-resume it)", () => {
    const gate = DETACHED_RUN.indexOf("input.isPaused?.()");
    expect(gate).toBeGreaterThan(-1);
    // Scoped to the ADOPTION LOOP body (the gate precedes every probe there).
    const fnStart = DETACHED_RUN.indexOf("export async function adoptDetachedRun");
    const loopStart = DETACHED_RUN.indexOf("for (;;) {", fnStart);
    const loopEnd = DETACHED_RUN.indexOf("} finally {", loopStart);
    const loop = DETACHED_RUN.slice(loopStart, loopEnd);
    const gateIn = loop.indexOf("input.isPaused?.()");
    const probeIn = loop.indexOf("await client.execGet(row.exec_id");
    const probeLegacyIn = loop.indexOf("await client.agentStatus(");
    expect(gateIn).toBeGreaterThan(-1);
    expect(probeIn).toBeGreaterThan(gateIn);
    if (probeLegacyIn >= 0) expect(probeLegacyIn).toBeGreaterThan(gateIn);
    // A frozen runner is not a dead runner: the streaks stay reset.
    // (The gate now sits at the very top of the loop — clamp the back-window
    // so the negative index can't empty the slice.)
    const region = loop.slice(Math.max(0, gateIn - 200), gateIn + 400);
    expect(region).toContain("noSandboxStreak = 0");
    expect(region).toContain("deadWhileRunningStreak = 0");
  });

  it("E2B pause is GONE — no execPause/execResume lane anywhere (AI Runner Stability PRD §2)", () => {
    // E2B pause was the legacy durable-filesystem mechanism (frozen FS+RAM
    // inside E2B, silently auto-resumed on any later connect — the source
    // of old crashed-sandbox files reappearing). Continuation of an
    // interrupted run goes through exec_recover on a replacement sandbox.
    expect(USE_CHAT).not.toContain("execPause");
    expect(USE_CHAT).not.toContain("execResume");
    expect(USE_CHAT).not.toContain("const pauseExecution");
    expect(USE_CHAT).not.toContain("const resumeExecution");
    const route = read("src/app/api/e2b/sandbox/route.ts");
    expect(route).not.toContain('case "pause"');
    expect(route).not.toContain('case "exec_pause"');
    // The E2B sandbox is never frozen at creation either.
    expect(route).not.toContain('onTimeout: "pause"');
  });

  it("STOP ONLY in the prompt box — Pause/Resume are gone (user directive: 'remove pause button next to stop button')", () => {
    const input = read("src/components/chat/chat-input.tsx");
    // The running phase and the foreground path share ONE Stop morph.
    expect(input).toContain('bgExecutionPhase === "running"');
    expect(input).toMatch(/bgExecutionPhase === "running" \|\| isProcessing/);
    // The Pause/Resume twins are GONE — Settings → E2B owns the sandbox
    // lifecycle controls instead.
    expect(input).not.toContain("onPauseExecution");
    expect(input).not.toContain("onResumeExecution");
    expect(input).not.toMatch(/title="Pause/);
    expect(input).not.toMatch(/title="Resume/);
    expect(input).toContain('import { ArrowUp, Loader2, Paperclip, Square } from "lucide-react"');
  });
});
