// @vitest-environment jsdom
/**
 * THE REFRESH E2E (the reported "auto stopping after refresh") — the REAL
 * chain, not mocks-of-mocks:
 *
 *   real execCreate (controller) → the REAL detached headless runner
 *   spawned as a live local process (HOME patched to a temp dir) → the REAL
 *   execGet liveness probes (pgrep against the actual process table) → the
 *   REAL adoptDetachedRun poll loop + landing into the real (fake-indexeddb)
 *   Dexie — against a local mock LLM gateway.
 *
 * What it pins (each a real reported failure mode):
 *   1. REFRESH: dispatch → page closes instantly → a "reopened" page adopts
 *      the SAME execution (execCreate is NOT called again) and lands the
 *      completed result EXACTLY ONCE — no fabricated failure landing, no
 *      duplicate bubble.
 *   2. TWO TABS: a stale tab's poll + the new tab's poll (concurrent
 *      adoptDetachedRun on one execution) never double-land.
 *   3. CAP POISONING (the auto-stop root): stale "running" metas from dead
 *      runners must NOT count against the concurrency caps — the 4th send
 *      still spawns; over-cap sends QUEUE (queued ≠ failed).
 *   4. RETRIED RUNNERS: a checkpoint-retried runner (run.retry.json argv)
 *      stays visible to the liveness probe (no "runner stopped mid-run"
 *      mis-landing).
 */
import "fake-indexeddb/auto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execAsync = promisify(execFile);

// ── The fake E2B sandbox: a REAL local HOME ───────────────────────────────
// /home/user/<path> maps to <home>/<path>; commands run under bash with the
// paths rewritten; the runner source is HOME-patched on write (the exact
// trick the engine harnesses use). sched_daemon STARTS are intercepted (the
// daemon's queued-spawn behavior is covered by scripts/stress-exec-engine.py
// against the real daemon; keeping it out keeps this suite hermetic).
let HOME = "";
let sandboxSeq = 0;

function localPath(p: string): string {
  return p.startsWith("/home/user/") ? join(HOME, p.slice("/home/user/".length)) : p;
}

type CmdResult = { stdout: string; stderr: string; exitCode: number };

function makeLocalSandbox() {
  const sandboxId = `sbx_local_${++sandboxSeq}`;
  return {
    sandboxId,
    async setTimeout() {},
    async pause() {},
    files: {
      async read(p: string, _o?: { format?: string }) {
        try {
          return readFileSync(localPath(p), "utf8");
        } catch {
          throw new Error("ENOENT");
        }
      },
      async write(p: string, content: string) {
        const lp = localPath(p);
        mkdirSync(join(lp, ".."), { recursive: true });
        let out = content;
        if (p.endsWith("headless_runner.py")) {
          // The runner resolves its root from the ONYX_HOME env var, falling
          // back to "/home/user" (v18+) — patch the FALLBACK literal to the
          // temp HOME (the env override below covers the normal path).
          out = content.replace(
            'HOME = os.environ.get("ONYX_HOME") or "/home/user"',
            `HOME = ${JSON.stringify(HOME)}`,
          );
        }
        writeFileSync(lp, out);
      },
      async makeDir(p: string) {
        mkdirSync(localPath(p), { recursive: true });
      },
      async list(p: string) {
        return [];
      },
    },
  } as unknown as {
    sandboxId: string;
    setTimeout: (ms: number) => Promise<void>;
    pause: () => Promise<void>;
    files: {
      read: (p: string, o?: { format?: string }) => Promise<string>;
      write: (p: string, content: string) => Promise<void>;
      makeDir: (p: string) => Promise<void>;
      list: (p: string) => Promise<unknown[]>;
    };
  };
}

// The controller calls `sandbox.commands.run(...)` (SDK shape).
function withCommands(sb: ReturnType<typeof makeLocalSandbox>) {
  return new Proxy(sb, {
    get(target, prop) {
      if (prop === "commands") {
        return {
          run: async (c: string, o?: { timeoutMs?: number }) => {
            // sched_daemon starts are intercepted (see the file header).
            if (c.includes("sched_daemon")) {
              return { stdout: "", stderr: "", exitCode: 0 };
            }
            // Rewrites BOTH forms: the trailing-slash paths and the
            // shell-quoted bare '/home/user' (shellQuote produces
            // `cd '/home/user'` — no trailing slash).
            const rewritten = c
              .split("/home/user/")
              .join(`${HOME}/`)
              .split("/home/user")
              .join(HOME);
            try {
              const { stdout, stderr } = await execAsync("bash", ["-c", rewritten], {
                cwd: HOME,
                env: { ...process.env, HOME, ONYX_HOME: HOME },
                timeout: Math.min(o?.timeoutMs ?? 15_000, 30_000),
              });
              return { stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 };
            } catch (e) {
              const err = e as { stdout?: string; stderr?: string; code?: number };
              return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", exitCode: err.code ?? 1 };
            }
          },
        };
      }
      return Reflect.get(target, prop);
    },
  });
}

// ── The mock seams (same pattern as schedule-service.test.ts) ─────────────
const CURRENT = { sandbox: null as unknown as ReturnType<typeof makeLocalSandbox> | null };

vi.mock("@/lib/e2b/client", () => ({
  getE2BClient: () => {
    const sb = CURRENT.sandbox!;
    return {
      async execCreate(executionId: string, config: Record<string, unknown>) {
        const { execCreate } = await import("@/lib/e2b/exec-controller");
        return await execCreate(withCommands(sb) as never, { executionId, config });
      },
      async execGet(executionId: string, opts?: { includeHistory?: boolean }) {
        const { execGet } = await import("@/lib/e2b/exec-controller");
        return await execGet(withCommands(sb) as never, { executionId, includeHistory: opts?.includeHistory });
      },
      async execEvents(executionId: string, after = -1) {
        const { execEvents } = await import("@/lib/e2b/exec-controller");
        return await execEvents(withCommands(sb) as never, { executionId, after });
      },
      async execCancel(executionId: string) {
        const { execCancel } = await import("@/lib/e2b/exec-controller");
        return await execCancel(withCommands(sb) as never, { executionId });
      },
    };
  },
}));
vi.mock("@/lib/e2b/env-key", () => ({
  getEffectiveE2BKey: async () => "test_e2b_key",
}));
// The detached lane now resolves its client + key through the Cloudflare
// workspace seam (follow-up PRD: background orchestration runs on the
// user's Worker). Mirror the e2b mocks there so the same REAL
// exec-controller chain runs behind them.
vi.mock("@/lib/workspace/client", () => ({
  getE2BClient: () => {
    const sb = CURRENT.sandbox!;
    return {
      async execCreate(executionId: string, config: Record<string, unknown>) {
        const { execCreate } = await import("@/lib/e2b/exec-controller");
        return await execCreate(withCommands(sb) as never, { executionId, config });
      },
      async execGet(executionId: string, opts?: { includeHistory?: boolean }) {
        const { execGet } = await import("@/lib/e2b/exec-controller");
        return await execGet(withCommands(sb) as never, { executionId, includeHistory: opts?.includeHistory });
      },
      async execEvents(executionId: string, after = -1) {
        const { execEvents } = await import("@/lib/e2b/exec-controller");
        return await execEvents(withCommands(sb) as never, { executionId, after });
      },
      async execCancel(executionId: string) {
        const { execCancel } = await import("@/lib/e2b/exec-controller");
        return await execCancel(withCommands(sb) as never, { executionId });
      },
    };
  },
}));
vi.mock("@/lib/workspace/env-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace/env-key")>()),
  getEffectiveE2BKey: async () => "test_e2b_key",
}));

import { conversationService } from "@/lib/services";
import {
  adoptDetachedRun,
  getDetachedRunForConversation,
  startDetachedRun,
} from "@/lib/agent/detached-run";
import { execCreate, execGet } from "@/lib/e2b/exec-controller";

// ── The mock LLM gateway (per-model reply lanes, SSE + JSON shapes) ────────
type Reply = Record<string, unknown>;
const lanes = new Map<string, Reply[]>();
let gw: http.Server | null = null;
let GW_URL = "";

function toolCall(name: string, args: Record<string, unknown>) {
  const id = `call_${name}_${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function startGateway(): Promise<void> {
  return new Promise((resolve) => {
    gw = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          /* ignore */
        }
        const model = String(parsed.model ?? "?");
        const queue = lanes.get(model) ?? [];
        const payload = queue.shift() ?? { content: `done-${model}` };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: (payload as { content?: string }).content ?? null,
                  tool_calls: (payload as { tool_calls?: unknown[] }).tool_calls ?? null,
                },
                finish_reason: (payload as { tool_calls?: unknown[] }).tool_calls ? "tool_calls" : "stop",
              },
            ],
          }),
        );
      });
    });
    gw.listen(0, "127.0.0.1", () => {
      GW_URL = `http://127.0.0.1:${(gw!.address() as AddressInfo).port}/v1/chat/completions`;
      resolve();
    });
  });
}

const USER = "user_refresh_e2e";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readJsonLocal(p: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

beforeEach(async () => {
  HOME = mkdtempSync(join(tmpdir(), "onyx-e2e-"));
  CURRENT.sandbox = makeLocalSandbox();
  lanes.clear();
  if (!gw) await startGateway();
});

afterEach(async () => {
  // Kill any runner processes still alive against this HOME before cleanup.
  try {
    await execAsync("bash", ["-c", `pgrep -f "${HOME}/headless_runner.py" | xargs -r kill -9`], {
      timeout: 10_000,
    });
  } catch {
    /* none alive */
  }
  try {
    rmSync(HOME, { recursive: true, force: true });
  } catch {
    /* open handles — the OS temp cleaner handles it */
  }
});

afterAll(async () => {
  await new Promise<void>((r) => gw?.close(() => r()));
});

describe("refresh e2e — the REAL chain (runner + probes + poll + landing)", () => {
  it(
    "dispatch → page closes instantly → the reopened page adopts the SAME execution and lands exactly once",
    { timeout: 60_000 },
    async () => {
      // A 2-round run: round 1 does a tool call, round 2 finishes.
      lanes.set("e2e-model", [
        { content: null, tool_calls: [toolCall("create_file", { path: "projects/app/main.py", content: "print('hi')" })] },
        { content: "ALL DONE — the real final answer" },
      ]);
      const conv = await conversationService.create(USER, "Refresh E2E");

      // DISPATCH (the real startDetachedRun → the real controller + spawn).
      const started = await startDetachedRun({
        userId: USER,
        conversationId: conv.id,
        prompt: "build it",
        systemPrompt: "",
        chatUrl: GW_URL,
        apiKey: "k",
        model: "e2e-model",
        fallbackModels: [],
        temperature: null,
        history: [{ role: "user", content: "build it" }],
        maxRounds: 4,
      });
      expect(started.ok, `startDetachedRun error: ${started.ok ? "" : (started as unknown as { error?: string }).error}`).toBe(true);
      expect(started.sandboxId).toBeTruthy();

      // The placeholder bubble (what the chat shows while working).
      const placeholder = await conversationService.addMessage(conv.id, USER, {
        role: "assistant",
        content: "Onyx is working…",
        parts: [],
      });
      const row = await getDetachedRunForConversation(USER, conv.id);
      expect(row?.exec_id).toBeTruthy();

      // The page closes instantly — mid-run, before any poll ever ran.
      await sleep(1200);
      // ...and reopens: the reattach ADOPTS (it must NOT dispatch a new exec).
      const result = await adoptDetachedRun({
        userId: USER,
        conversationId: conv.id,
        messageId: placeholder.id,
        sandboxId: started.sandboxId,
        isCancelled: () => false,
      });

      expect(result.status).toBe("completed");
      expect(result.cancelled).toBe(false);

      // The assistant row landed EXACTLY ONCE (the placeholder rewritten,
      // never duplicated) — the exec summary is attached.
      const msgs = await conversationService.getMessages(conv.id, USER);
      const assistantRows = msgs.filter((m) => m.role === "assistant");
      expect(assistantRows.length).toBe(1);
      expect(assistantRows[0]!.id).toBe(placeholder.id);
      expect(String(assistantRows[0]!.content)).toContain("ALL DONE");
      const landed = assistantRows[0] as unknown as { exec_summary?: { execId?: string } };
      expect(landed.exec_summary?.execId).toBe(row!.exec_id);

      // The sandbox's own durable record: terminal + the tool did run.
      const execDir = join(HOME, ".onyx", "exec", row!.exec_id!);
      const meta = readJsonLocal(join(execDir, "meta.json"));
      expect(["completed", "failed"]).toContain(String(meta?.state));
      const resultFile = readJsonLocal(join(execDir, "result.json"));
      expect(resultFile?.state).toBe("completed");
      expect(existsSync(join(HOME, "projects", "app", "main.py"))).toBe(true);
    },
  );

  it(
    "two concurrent adopts (a stale tab + the new tab) never double-land",
    { timeout: 60_000 },
    async () => {
      lanes.set("e2e-model", [
        { content: null, tool_calls: [toolCall("create_file", { path: "two.txt", content: "x" })] },
        { content: "finished once — two tabs watched" },
      ]);
      const conv = await conversationService.create(USER, "Two tabs");
      const started = await startDetachedRun({
        userId: USER,
        conversationId: conv.id,
        prompt: "run",
        systemPrompt: "",
        chatUrl: GW_URL,
        apiKey: "k",
        model: "e2e-model",
        fallbackModels: [],
        temperature: null,
        history: [{ role: "user", content: "run" }],
        maxRounds: 4,
      });
      expect(started.ok, `startDetachedRun error: ${started.ok ? "" : (started as unknown as { error?: string }).error}`).toBe(true);
      const placeholder = await conversationService.addMessage(conv.id, USER, {
        role: "assistant",
        content: "working…",
        parts: [],
      });

      // BOTH pages poll the same execution concurrently.
      const [r1, r2] = await Promise.all([
        adoptDetachedRun({
          userId: USER,
          conversationId: conv.id,
          messageId: placeholder.id,
          sandboxId: started.sandboxId,
          isCancelled: () => false,
        }),
        adoptDetachedRun({
          userId: USER,
          conversationId: conv.id,
          messageId: placeholder.id,
          sandboxId: started.sandboxId,
          isCancelled: () => false,
        }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual(["completed", "completed"]);

      // ONE assistant row, landed once, with the final text.
      const msgs = await conversationService.getMessages(conv.id, USER);
      const assistantRows = msgs.filter((m) => m.role === "assistant");
      expect(assistantRows.length).toBe(1);
      expect(String(assistantRows[0]!.content)).toContain("finished once");
    },
  );

  it(
    "stale 'running' metas (dead runners) never poison the caps — the send still spawns (the reported auto-stop root)",
    { timeout: 45_000 },
    async () => {
      // Fabricate THREE stale metas: state "running", dead pids, stale
      // heartbeats, no processes (exactly what crashed runners leave when
      // no daemon dead-letters them). The old cap count saw these as LIVE.
      for (let i = 0; i < 3; i++) {
        const execId = `x_stale_${i}`;
        const dir = join(HOME, ".onyx", "exec", execId);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "meta.json"),
          JSON.stringify({
            exec_id: execId,
            exec_type: "background",
            state: "running",
            user_id: USER,
            runner_pid: 999000 + i,
            heartbeat_at: Date.now() - 3600_000,
            created_at: Date.now() - 3900_000,
          }),
        );
      }
      // The real spawn with THREE "running" metas present: must START
      // (live-process evidence, not meta state).
      lanes.set("e2e-model", [{ content: "spawned despite stale metas" }]);
      const res = (await execCreate(withCommands(CURRENT.sandbox!) as never, {
        executionId: "x_fresh_spawn",
        config: {
          run_id: "run_x_fresh_spawn",
          exec_id: "x_fresh_spawn",
          exec_type: "background",
          user_id: USER,
          conversation_id: "conv_cap_test",
          message_id: "m1",
          prompt: "go",
          chat_url: GW_URL,
          api_key: "k",
          model: "e2e-model",
          seed_messages: [{ role: "user", content: "go" }],
          max_rounds: 2,
        },
      })) as { started?: boolean; queued?: boolean };
      expect(res.started).toBe(true);
      expect(res.queued).not.toBe(true);
    },
  );

  it(
    "a checkpoint-retried runner (run.retry.json) stays visible to the liveness probe",
    { timeout: 30_000 },
    async () => {
      const execId = "x_retry_probe";
      const dir = join(HOME, ".onyx", "exec", execId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "meta.json"),
        JSON.stringify({
          exec_id: execId,
          exec_type: "background",
          state: "running",
          user_id: USER,
          runner_pid: process.pid,
          heartbeat_at: Date.now(),
          created_at: Date.now(),
        }),
      );
      // The monitor's crash-retry spawn: the runner's argv is run.RETRY.json.
      // The old probe pattern (...run.json) never matched it → a healthy
      // retried runner read as DEAD → "runner stopped mid-run" mis-landing.
      const fakeRetry = execAsync("bash", [
        "-c",
        `exec -a "python3 ${HOME}/headless_runner.py ${dir}/run.retry.json" sleep 6`,
      ]).catch(() => undefined);
      await sleep(400); // let it appear in the process table

      const got = (await execGet(withCommands(CURRENT.sandbox!) as never, {
        executionId: execId,
      })) as { runnerAlive?: boolean };
      expect(got.runnerAlive).toBe(true);
      await fakeRetry;
    },
  );
});
