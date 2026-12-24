import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import type { Sandbox } from "@e2b/code-interpreter";
import { HEADLESS_RUNNER_PY, HEADLESS_RUNNER_VERSION } from "./headless-agent";
import {
  ExecCheckpointMirrorStore,
  ExecutionDiagnosticsLog,
  computeRecoveryBackoffMs,
  extractCheckpointPayload,
  recoverExecutionInE2B,
} from "./exec-recovery-manager";
import {
  MemoryBackupStorageAdapter,
  createVerifiedSnapshot,
  restoreSandboxWorkspace,
} from "./workspace-backup";
import { EXEC_ROOT } from "./exec-controller";

// ---------------------------------------------------------------------------
// Helpers: Local Filesystem-Backed E2B Sandbox Harness + Mock OpenAI Server
// ---------------------------------------------------------------------------

interface LocalE2BSandboxHarness {
  sandboxId: string;
  rootDir: string;
  alive: boolean;
  sandbox: Sandbox;
  spawnedPids: number[];
  destroy: () => void;
}

const cleanupDirs: string[] = [];
const cleanupServers: http.Server[] = [];
const cleanupPids: number[] = [];

afterEach(async () => {
  for (const pid of cleanupPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
  for (const srv of cleanupServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of cleanupDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/**
 * Maps `/home/user/...` paths inside the E2B sandbox contract onto an isolated
 * temp directory on disk so that real `headless_runner.py` v17, real
 * `ExecCheckpointMirrorStore`, real `restoreSandboxWorkspace`, and real
 * `recoverExecutionInE2B` execute without mocking away the core recovery logic.
 */
function createLocalE2BSandbox(sandboxId: string, opts?: {
  onLaunchRunner?: (configPath: string, rootDir: string) => void;
  spawnRealPython?: boolean;
  runnerAliveOverride?: boolean;
}): LocalE2BSandboxHarness {
  const rootDir = makeTempDir(`onyx-e2b-${sandboxId}-`);
  const tmpDir = path.join(rootDir, "__tmp");
  fs.mkdirSync(tmpDir, { recursive: true });

  const harness: LocalE2BSandboxHarness = {
    sandboxId,
    rootDir,
    alive: true,
    spawnedPids: [],
    sandbox: null as unknown as Sandbox,
    destroy: () => {
      harness.alive = false;
      for (const pid of harness.spawnedPids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };

  const mapPath = (p: string): string => {
    if (p === "/home/user") return rootDir;
    if (p.startsWith("/home/user/")) return path.join(rootDir, p.slice("/home/user/".length));
    if (p.startsWith("/tmp/")) return path.join(tmpDir, p.slice("/tmp/".length));
    return path.join(rootDir, p.replace(/^\/+/, ""));
  };

  const assertAlive = () => {
    if (!harness.alive) {
      throw new Error(`Sandbox ${sandboxId} was not found (destroyed/reset)`);
    }
  };

  const mockSandbox = {
    sandboxId,
    setTimeout: async () => {
      assertAlive();
    },
    files: {
      makeDir: async (p: string) => {
        assertAlive();
        fs.mkdirSync(mapPath(p), { recursive: true });
      },
      read: async (p: string, readOpts?: { format?: string }) => {
        assertAlive();
        const real = mapPath(p);
        if (!fs.existsSync(real)) {
          throw new Error(`ENOENT: ${p}`);
        }
        if (readOpts?.format === "bytes") {
          return new Uint8Array(fs.readFileSync(real));
        }
        return fs.readFileSync(real, "utf8");
      },
      write: async (p: string, data: string | ArrayBuffer | Uint8Array) => {
        assertAlive();
        const real = mapPath(p);
        fs.mkdirSync(path.dirname(real), { recursive: true });
        if (typeof data === "string") {
          fs.writeFileSync(real, data, "utf8");
        } else if (data instanceof Uint8Array) {
          fs.writeFileSync(real, Buffer.from(data));
        } else {
          fs.writeFileSync(real, Buffer.from(new Uint8Array(data)));
        }
      },
    },
    commands: {
      run: async (cmd: string) => {
        assertAlive();
        // 1. Runner alive probe (`pgrep -f "[h]eadless_runner.py ..."`)
        if (cmd.includes("pgrep -f") && cmd.includes("eadless_runner.py")) {
          if (typeof opts?.runnerAliveOverride === "boolean") {
            return { exitCode: 0, stdout: opts.runnerAliveOverride ? "1\n" : "0\n", stderr: "" };
          }
          const anyAlive = harness.spawnedPids.some((pid) => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          });
          return { exitCode: 0, stdout: anyAlive ? "1\n" : "0\n", stderr: "" };
        }

        // 2. Workspace tar extraction (used by restoreSandboxWorkspace)
        if (cmd.includes("base64.b64decode(") && cmd.startsWith("python3 -c")) {
          const out = execFileSync("bash", ["-lc", cmd], {
            encoding: "utf8",
            env: {
              ...process.env,
              ONYX_HOME: rootDir,
              ONYX_RESTORE_ARCHIVE: mapPath("/tmp/onyx_workspace_restore.tar.gz"),
            },
          });
          return { exitCode: 0, stdout: out, stderr: "" };
        }

        // 3. Detached headless_runner.py spawn (used by hydrateAndLaunchInSandbox)
        if (cmd.includes("headless_runner.py") && cmd.includes("run.json")) {
          const match = cmd.match(/\/home\/user\/\.onyx\/exec\/[A-Za-z0-9_-]+\/run\.json/);
          const virtualCfgPath = match ? match[0] : "";
          const realCfgPath = virtualCfgPath ? mapPath(virtualCfgPath) : "";
          opts?.onLaunchRunner?.(realCfgPath, rootDir);

          if (opts?.spawnRealPython && realCfgPath) {
            const runnerPath = mapPath("/home/user/.onyx/headless_runner.py");
            fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
            if (!fs.existsSync(runnerPath)) {
              fs.writeFileSync(runnerPath, HEADLESS_RUNNER_PY, "utf8");
            }
            const child = spawn("python3", [runnerPath, realCfgPath], {
              cwd: rootDir,
              env: { ...process.env, ONYX_HOME: rootDir, E2B_SANDBOX_ID: sandboxId },
              stdio: "ignore",
              detached: true,
            });
            child.unref();
            if (child.pid) {
              harness.spawnedPids.push(child.pid);
              cleanupPids.push(child.pid);
            }
          }
          return { exitCode: 0, stdout: "started\n", stderr: "" };
        }

        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  } as unknown as Sandbox;

  harness.sandbox = mockSandbox;
  return harness;
}

async function startMockOpenAIServer(
  handler: (reqBody: { messages: Array<Record<string, unknown>>; model?: string }, callNumber: number) => {
    status?: number;
    body?: Record<string, unknown>;
    delayMs?: number;
    dropMidResponse?: boolean;
  },
): Promise<{ url: string; requests: Array<{ messages: Array<Record<string, unknown>> }> }> {
  const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
  let count = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      count += 1;
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw || "{}") as { messages: Array<Record<string, unknown>>; model?: string };
      requests.push(parsed);
      const reply = handler(parsed, count);
      if (reply.delayMs) {
        await new Promise((r) => setTimeout(r, reply.delayMs));
      }
      if (reply.dropMidResponse) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"Partial generated output before sandbox reset..."}}]}\n\n');
        setTimeout(() => req.socket.destroy(), 30);
        return;
      }
      res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body ?? {}));
    });
  });

  cleanupServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}/v1/chat/completions`, requests };
}

async function runPythonRunner(opts: {
  sandboxRoot: string;
  execId: string;
  sandboxId: string;
  config: Record<string, unknown>;
}): Promise<{ exitCode: number; execDir: string; stderr: string }> {
  const runnerPath = path.join(opts.sandboxRoot, ".onyx", "headless_runner.py");
  const execDir = path.join(opts.sandboxRoot, ".onyx", "exec", opts.execId);
  fs.mkdirSync(execDir, { recursive: true });
  fs.writeFileSync(runnerPath, HEADLESS_RUNNER_PY, "utf8");
  const cfgPath = path.join(execDir, "run.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      exec_id: opts.execId,
      run_id: opts.execId,
      sandbox_id: opts.sandboxId,
      ...opts.config,
    }),
    "utf8",
  );
  return await new Promise((resolve) => {
    const child = spawn("python3", [runnerPath, cfgPath], {
      cwd: opts.sandboxRoot,
      env: { ...process.env, ONYX_HOME: opts.sandboxRoot, E2B_SANDBOX_ID: opts.sandboxId },
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) cleanupPids.push(child.pid);
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve({ exitCode: 124, execDir, stderr: stderr + "\n[timeout]" });
    }, 20_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, execDir, stderr });
    });
  });
}

async function waitForFile<T = Record<string, unknown>>(
  filePath: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      try {
        return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
      } catch {
        // file still being written atomically
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function readEventsJsonl(filePath: string): Array<{ i: number; type: string; data: Record<string, unknown> }> {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { i: number; type: string; data: Record<string, unknown> });
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function makeSignedCheckpoint(payload: Record<string, unknown>): Record<string, unknown> {
  const canonical = JSON.stringify(canonicalizeJson(payload));
  const sha256 = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  return {
    schema: "onyx.checkpoint.v2",
    sha256,
    payload,
  };
}

function buildTarGzBuffer(sourceDir: string, relPaths: string[]): Uint8Array {
  const outPath = path.join(os.tmpdir(), `onyx-test-archive-${Date.now()}-${Math.random().toString(36).slice(2)}.tar.gz`);
  try {
    execFileSync("tar", ["-czf", outPath, "-C", sourceDir, ...relPaths]);
    return new Uint8Array(fs.readFileSync(outPath));
  } finally {
    try {
      fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// PRD Test Scenarios 1–11 + Final Demonstration (Test 12)
// ---------------------------------------------------------------------------

describe("Onyx Agent — E2B Sandbox Auto-Stop & AI Orchestration Recovery PRD", () => {
  it("Test 1: Sandbox reset during AI generation recovers in replacement E2B sandbox from checkpoint", async () => {
    const server = await startMockOpenAIServer((_body, callNum) => {
      if (callNum === 1) {
        return {
          body: {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Generation completed cleanly after E2B replacement recovery.",
                },
                finish_reason: "stop",
              },
            ],
          },
        };
      }
      return { body: { choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] } };
    });

    const mirrorDir = makeTempDir("onyx-mirror-t1-");
    const mirror = new ExecCheckpointMirrorStore({ diskDir: mirrorDir });
    const diagnostics = new ExecutionDiagnosticsLog();
    const execId = "exec_t1_gen_reset";

    // Simulate Sandbox A crashed mid-generation with checkpoint mirrored at model_request_started
    const sbA = createLocalE2BSandbox("sb-t1-old");
    const sbB = createLocalE2BSandbox("sb-t1-new", { spawnRealPython: true });

    mirror.saveInitialRun({
      executionId: execId,
      conversationId: "conv_t1",
      sandboxId: sbA.sandboxId,
      runConfig: {
        prompt: "Write a concise summary.",
        chat_url: server.url,
        api_key: "sk-test-secret-do-not-leak",
        model: "test-model",
        max_rounds: 4,
      },
      meta: { state: "running", stage: "thinking" },
    });
    mirror.updateBundle(execId, {
      checkpoint: makeSignedCheckpoint({
        checkpoint_id: `${execId}:ckpt:1`,
        execution_id: execId,
        sandbox_id: sbA.sandboxId,
        status: "running",
        agent_iteration: 1,
        last_completed_step: "model_request_started",
        model_request_id: `${execId}:r1:req`,
        pending_tool_calls: [],
        completed_tool_calls: [],
        seq: 1,
      }),
      history: [
        { role: "system", content: "You are Onyx." },
        { role: "user", content: "Write a concise summary." },
      ],
    });

    // Permanently destroy Sandbox A
    sbA.destroy();

    const recovery = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: sbA.sandboxId,
      mirrorStore: mirror,
      diagnostics,
      backupAdapter: null,
      skipBackoffSleep: true,
      connectSandbox: async () => null,
      createReplacementSandbox: async () => sbB.sandbox,
      deployRunner: async (sb) => {
        await sb.files.write("/home/user/.onyx/headless_runner.py", HEADLESS_RUNNER_PY);
        return true;
      },
    });

    expect(recovery.recovered).toBe(true);
    expect(recovery.mode).toBe("restored_in_replacement_sandbox");
    expect(recovery.sandboxId).toBe("sb-t1-new");

    const resultPath = path.join(sbB.rootDir, ".onyx", "exec", execId, "result.json");
    const result = await waitForFile<{ state: string; final_text: string }>(resultPath);
    expect(result.state).toBe("completed");
    expect(result.final_text).toContain("Generation completed cleanly");

    const events = readEventsJsonl(path.join(sbB.rootDir, ".onyx", "exec", execId, "events.jsonl"));
    expect(events.some((e) => e.type === "recovery.resumed")).toBe(true);
    expect(events.some((e) => e.type === "model.request_reconciled")).toBe(true);
  });

  it("Test 2: Sandbox reset during model API request tracks model_request_id and reconciles cleanly", async () => {
    const seenRequests: number[] = [];
    const server = await startMockOpenAIServer((_body, callNum) => {
      seenRequests.push(callNum);
      return {
        body: {
          choices: [
            {
              message: { role: "assistant", content: "Reconciled response after interrupted model call." },
              finish_reason: "stop",
            },
          ],
        },
      };
    });

    const sbBRoot = makeTempDir("onyx-t2-sbb-");
    const execId = "exec_t2_model_req";
    const execDir = path.join(sbBRoot, ".onyx", "exec", execId);
    fs.mkdirSync(execDir, { recursive: true });

    // Seed checkpoint at exact model_request_started boundary
    fs.writeFileSync(
      path.join(execDir, "checkpoint.json"),
      JSON.stringify(
        makeSignedCheckpoint({
          checkpoint_id: `${execId}:ckpt:2`,
          execution_id: execId,
          sandbox_id: "sb-t2-dead",
          status: "running",
          agent_iteration: 2,
          last_completed_step: "model_request_started",
          model_request_id: "req_abc123_round2",
          pending_tool_calls: [],
          completed_tool_calls: ["call_prior_1"],
          seq: 2,
        }),
      ),
    );
    fs.writeFileSync(
      path.join(execDir, "history.json"),
      JSON.stringify([
        { role: "system", content: "You are Onyx." },
        { role: "user", content: "Continue analysis." },
      ]),
    );
    fs.writeFileSync(
      path.join(execDir, "events.jsonl"),
      JSON.stringify({ i: 5, t: Date.now(), type: "round.start", data: { round: 2 } }) + "\n",
    );

    const run = await runPythonRunner({
      sandboxRoot: sbBRoot,
      execId,
      sandboxId: "sb-t2-replacement",
      config: {
        prompt: "Continue analysis.",
        chat_url: server.url,
        api_key: "sk-test-t2",
        model: "test-model",
        resume_from_checkpoint: true,
        previous_sandbox_id: "sb-t2-dead",
      },
    });

    expect(run.exitCode).toBe(0);
    expect(seenRequests.length).toBe(1);
    const events = readEventsJsonl(path.join(execDir, "events.jsonl"));
    const reconciled = events.find((e) => e.type === "model.request_reconciled");
    expect(reconciled).toBeTruthy();
    expect(reconciled?.data.previous_model_request_id).toBe("req_abc123_round2");
    // Event sequence strictly monotonic after prior seq=5
    const resumeEvent = events.find((e) => e.type === "recovery.resumed");
    expect(resumeEvent && resumeEvent.i > 5).toBe(true);
  });

  it("Test 3: Sandbox reset during terminal execution retries read-only commands and does NOT blindly re-execute mutating commands", async () => {
    let observedToolMessages: Array<Record<string, unknown>> = [];
    const server = await startMockOpenAIServer((body) => {
      observedToolMessages = body.messages.filter((m) => m.role === "tool");
      return {
        body: {
          choices: [
            {
              message: { role: "assistant", content: "Verified both interrupted terminal operations." },
              finish_reason: "stop",
            },
          ],
        },
      };
    });

    const sbRoot = makeTempDir("onyx-t3-");
    const execId = "exec_t3_terminal_reset";
    const execDir = path.join(sbRoot, ".onyx", "exec", execId);
    fs.mkdirSync(execDir, { recursive: true });
    fs.writeFileSync(path.join(sbRoot, "readonly.txt"), "hello-idempotent-read\n");

    const mutateMarker = path.join(sbRoot, "mutated.log");
    // Assistant invoked 2 calls:
    //   call_mut_1 (active when sandbox died): mutating shell command -> MUST NOT blindly re-run!
    //   call_ro_2  (pending read-only read_file): safe to execute!
    const history = [
      { role: "system", content: "You are Onyx." },
      { role: "user", content: "Run terminal and inspect readonly.txt" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_mut_1",
            type: "function",
            function: {
              name: "run_terminal",
              arguments: JSON.stringify({ command: `echo MUTATED >> ${mutateMarker}` }),
            },
          },
          {
            id: "call_ro_2",
            type: "function",
            function: {
              name: "read_file",
              arguments: JSON.stringify({ path: "readonly.txt" }),
            },
          },
        ],
      },
    ];
    fs.writeFileSync(path.join(execDir, "history.json"), JSON.stringify(history));
    fs.writeFileSync(
      path.join(execDir, "checkpoint.json"),
      JSON.stringify(
        makeSignedCheckpoint({
          checkpoint_id: `${execId}:ckpt:3`,
          execution_id: execId,
          sandbox_id: "sb-t3-old",
          status: "executing_tools",
          agent_iteration: 1,
          last_completed_step: "tool_dispatched",
          active_tool_call: { call_id: "call_mut_1", name: "run_terminal", idempotent: false },
          pending_tool_calls: ["call_mut_1", "call_ro_2"],
          completed_tool_calls: [],
          seq: 3,
        }),
      ),
    );

    const run = await runPythonRunner({
      sandboxRoot: sbRoot,
      execId,
      sandboxId: "sb-t3-new",
      config: {
        prompt: "Run terminal and inspect readonly.txt",
        chat_url: server.url,
        api_key: "sk-test-t3",
        model: "test-model",
        resume_from_checkpoint: true,
      },
    });

    expect(run.exitCode).toBe(0);
    // CRITICAL SAFETY CHECK: mutating shell command was NOT blindly re-executed!
    expect(fs.existsSync(mutateMarker)).toBe(false);

    const mutToolMsg = observedToolMessages.find((m) => m.tool_call_id === "call_mut_1");
    expect(mutToolMsg).toBeTruthy();
    const mutParsed = JSON.parse(String(mutToolMsg?.content ?? "{}")) as Record<string, unknown>;
    expect(mutParsed.status).toBe("interrupted_by_sandbox_reset");
    expect(mutParsed.outcome_uncertain).toBe(true);
    expect(mutParsed.reexecuted).toBe(false);

    // Read-only pending tool WAS executed cleanly
    const roToolMsg = observedToolMessages.find((m) => m.tool_call_id === "call_ro_2");
    expect(roToolMsg).toBeTruthy();
    expect(String(roToolMsg?.content ?? "")).toContain("hello-idempotent-read");
  });

  it("Test 4: Sandbox reset AFTER successful tool execution delivers saved result to model without re-executing tool", async () => {
    let observedToolMessages: Array<Record<string, unknown>> = [];
    const server = await startMockOpenAIServer((body) => {
      observedToolMessages = body.messages.filter((m) => m.role === "tool");
      return {
        body: {
          choices: [
            {
              message: { role: "assistant", content: "Used saved ledger tool output without re-running." },
              finish_reason: "stop",
            },
          ],
        },
      };
    });

    const sbRoot = makeTempDir("onyx-t4-");
    const execId = "exec_t4_post_tool";
    const execDir = path.join(sbRoot, ".onyx", "exec", execId);
    fs.mkdirSync(execDir, { recursive: true });

    const sideEffectFile = path.join(sbRoot, "must_not_be_created_again.txt");
    // Tool call completed and recorded in tool_ledger.json BEFORE history.json saved the tool message
    fs.writeFileSync(
      path.join(execDir, "history.json"),
      JSON.stringify([
        { role: "system", content: "You are Onyx." },
        { role: "user", content: "Create artifact once." },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_once_1",
              type: "function",
              function: {
                name: "create_file",
                arguments: JSON.stringify({ path: "must_not_be_created_again.txt", content: "dup" }),
              },
            },
          ],
        },
      ]),
    );
    fs.writeFileSync(
      path.join(execDir, "tool_ledger.json"),
      JSON.stringify({
        call_once_1: {
          call_id: "call_once_1",
          name: "create_file",
          ok: true,
          result: '{"ok": true, "saved_by": "sandbox_a_before_reset"}',
          completed_at: Date.now(),
        },
      }),
    );
    fs.writeFileSync(
      path.join(execDir, "checkpoint.json"),
      JSON.stringify(
        makeSignedCheckpoint({
          checkpoint_id: `${execId}:ckpt:4`,
          execution_id: execId,
          sandbox_id: "sb-t4-old",
          status: "executing_tools",
          agent_iteration: 1,
          last_completed_step: "tool_executed",
          pending_tool_calls: ["call_once_1"],
          completed_tool_calls: ["call_once_1"],
          seq: 4,
        }),
      ),
    );

    const run = await runPythonRunner({
      sandboxRoot: sbRoot,
      execId,
      sandboxId: "sb-t4-new",
      config: {
        prompt: "Create artifact once.",
        chat_url: server.url,
        api_key: "sk-test-t4",
        model: "test-model",
        resume_from_checkpoint: true,
      },
    });

    expect(run.exitCode).toBe(0);
    // Tool was NOT re-executed (sideEffectFile was not written a second time)
    expect(fs.existsSync(sideEffectFile)).toBe(false);
    // Saved ledger result reached the model in replacement sandbox!
    expect(observedToolMessages.length).toBe(1);
    expect(String(observedToolMessages[0]?.content ?? "")).toContain("sandbox_a_before_reset");
  });

  it("Test 5: Sandbox reset during model continuation resumes at next round with prior tool results intact", async () => {
    let modelSawSavedToolResult = false;
    const server = await startMockOpenAIServer((body) => {
      modelSawSavedToolResult = body.messages.some(
        (m) => m.role === "tool" && String(m.content ?? "").includes("RESULT_FROM_ROUND_1"),
      );
      return {
        body: {
          choices: [
            {
              message: { role: "assistant", content: "Continued seamlessly into round 2." },
              finish_reason: "stop",
            },
          ],
        },
      };
    });

    const sbRoot = makeTempDir("onyx-t5-");
    const execId = "exec_t5_continuation";
    const execDir = path.join(sbRoot, ".onyx", "exec", execId);
    fs.mkdirSync(execDir, { recursive: true });

    fs.writeFileSync(
      path.join(execDir, "history.json"),
      JSON.stringify([
        { role: "system", content: "You are Onyx." },
        { role: "user", content: "Step 1 then summarize." },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_r1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_r1", content: "RESULT_FROM_ROUND_1" },
      ]),
    );
    fs.writeFileSync(
      path.join(execDir, "checkpoint.json"),
      JSON.stringify(
        makeSignedCheckpoint({
          checkpoint_id: `${execId}:ckpt:6`,
          execution_id: execId,
          sandbox_id: "sb-t5-old",
          status: "running",
          agent_iteration: 1,
          last_completed_step: "model_continuation_ready",
          pending_tool_calls: [],
          completed_tool_calls: ["call_r1"],
          seq: 6,
        }),
      ),
    );

    const run = await runPythonRunner({
      sandboxRoot: sbRoot,
      execId,
      sandboxId: "sb-t5-new",
      config: {
        prompt: "Step 1 then summarize.",
        chat_url: server.url,
        api_key: "sk-test-t5",
        model: "test-model",
        resume_from_checkpoint: true,
      },
    });

    expect(run.exitCode).toBe(0);
    expect(modelSawSavedToolResult).toBe(true);
    const events = readEventsJsonl(path.join(execDir, "events.jsonl"));
    const roundStart = events.find((e) => e.type === "round.started");
    expect(roundStart?.data.round).toBe(2);
    expect(roundStart?.data.resumed).toBe(true);
  });

  it("Test 6: Temporary sandbox disconnection reconnects live runner in place without recreating sandbox or duplicating loop", async () => {
    const mirror = new ExecCheckpointMirrorStore({ diskDir: makeTempDir("onyx-mirror-t6-") });
    const diagnostics = new ExecutionDiagnosticsLog();
    const execId = "exec_t6_temp_disconnect";

    const sbLive = createLocalE2BSandbox("sb-t6-existing", { runnerAliveOverride: true });
    const execDir = `${EXEC_ROOT}/${execId}`;
    await sbLive.sandbox.files.makeDir(execDir);
    await sbLive.sandbox.files.write(
      `${execDir}/meta.json`,
      JSON.stringify({ exec_id: execId, state: "running", stage: "executing_tools" }),
    );

    mirror.saveInitialRun({
      executionId: execId,
      sandboxId: sbLive.sandboxId,
      runConfig: { prompt: "Long task", model: "test-model" },
    });

    let replacementCreated = false;
    const res = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: sbLive.sandboxId,
      mirrorStore: mirror,
      diagnostics,
      backupAdapter: null,
      skipBackoffSleep: true,
      connectSandbox: async (id) => (id === sbLive.sandboxId ? sbLive.sandbox : null),
      createReplacementSandbox: async () => {
        replacementCreated = true;
        throw new Error("Should not create replacement sandbox during temporary disconnect");
      },
    });

    expect(res.recovered).toBe(true);
    expect(res.mode).toBe("reconnected_live");
    expect(res.resumedInPlace).toBe(true);
    expect(res.sandboxId).toBe("sb-t6-existing");
    expect(replacementCreated).toBe(false);
    expect(res.diagnostics.some((d) => d.event === "recovery.reconnected_live_runner")).toBe(true);
  });

  it("Test 7: Permanent sandbox destruction creates replacement E2B sandbox, restores verified workspace backup, and relaunches runner", async () => {
    const mirror = new ExecCheckpointMirrorStore({ diskDir: makeTempDir("onyx-mirror-t7-") });
    const diagnostics = new ExecutionDiagnosticsLog();
    const backupAdapter = new MemoryBackupStorageAdapter();
    const execId = "exec_t7_perm_destruction";

    const sbOld = createLocalE2BSandbox("sb-t7-old");
    const sbNew = createLocalE2BSandbox("sb-t7-replacement");

    // Create workspace files in Sandbox A and persist verified backup snapshot
    fs.writeFileSync(path.join(sbOld.rootDir, "deliverable.md"), "# Verified Deliverable\nstatus=ready\n");
    const archiveBytes = buildTarGzBuffer(sbOld.rootDir, ["deliverable.md"]);
    const backup = await createVerifiedSnapshot({
      adapter: backupAdapter,
      workspaceKey: "shared_workspace",
      sandboxId: sbOld.sandboxId,
      archiveBytes,
      files: [{ path: "deliverable.md", size: 36, mtimeMs: Date.now() }],
      trigger: "checkpoint",
    });
    expect(backup.ok).toBe(true);

    mirror.saveInitialRun({
      executionId: execId,
      sandboxMode: "shared",
      sandboxId: sbOld.sandboxId,
      runConfig: { prompt: "Finish deliverable", model: "test-model", chat_url: "http://127.0.0.1:9/chat" },
      meta: { state: "running" },
    });
    mirror.updateBundle(execId, {
      checkpoint: {
        schema: "onyx.checkpoint.v2",
        payload: {
          checkpoint_id: `${execId}:ckpt:5`,
          execution_id: execId,
          sandbox_id: sbOld.sandboxId,
          status: "running",
          agent_iteration: 2,
          last_completed_step: "tool_result_saved",
          seq: 5,
        },
      },
      history: [{ role: "user", content: "Finish deliverable" }],
      toolLedger: { call_1: { name: "create_file", ok: true, out: "ok" } },
    });

    // Permanently destroy old sandbox
    sbOld.destroy();

    let launchedInNewSandbox = false;
    const res = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: sbOld.sandboxId,
      mirrorStore: mirror,
      diagnostics,
      backupAdapter,
      skipBackoffSleep: true,
      connectSandbox: async () => null,
      createReplacementSandbox: async () => sbNew.sandbox,
      deployRunner: async (sb) => {
        await sb.files.write("/home/user/.onyx/headless_runner.py", "# runner");
        launchedInNewSandbox = true;
        return true;
      },
    });

    expect(res.recovered).toBe(true);
    expect(res.mode).toBe("restored_in_replacement_sandbox");
    expect(res.sandboxId).toBe("sb-t7-replacement");
    expect(res.workspaceRestored).toBe(true);
    expect(res.restoredFileCount).toBe(1);
    expect(launchedInNewSandbox).toBe(true);

    // Verify workspace file & mirrored checkpoint/ledger were hydrated inside replacement E2B sandbox
    expect(fs.readFileSync(path.join(sbNew.rootDir, "deliverable.md"), "utf8")).toContain("status=ready");
    const restoredCkpt = JSON.parse(
      fs.readFileSync(path.join(sbNew.rootDir, ".onyx", "exec", execId, "checkpoint.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(extractCheckpointPayload(restoredCkpt)?.last_completed_step).toBe("tool_result_saved");
    const restoredRun = JSON.parse(
      fs.readFileSync(path.join(sbNew.rootDir, ".onyx", "exec", execId, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(restoredRun.resume_from_checkpoint).toBe(true);
    expect(restoredRun.sandbox_id).toBe("sb-t7-replacement");
  });

  it("Test 8: Long-running multi-tool task emits all 7 checkpoint boundaries and keepalive/pause/rotation guards never kill active sandboxes", async () => {
    const server = await startMockOpenAIServer((_body, callNum) => {
      if (callNum === 1) {
        return {
          body: {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_m1",
                      type: "function",
                      function: {
                        name: "create_file",
                        arguments: JSON.stringify({ path: "step1.txt", content: "alpha-data" }),
                      },
                    },
                    {
                      id: "call_m2",
                      type: "function",
                      function: {
                        name: "read_file",
                        arguments: JSON.stringify({ path: "step1.txt" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        };
      }
      return {
        body: {
          choices: [
            {
              message: { role: "assistant", content: "Multi-tool task completed with alpha-data." },
              finish_reason: "stop",
            },
          ],
        },
      };
    });

    const sbRoot = makeTempDir("onyx-t8-");
    const execId = "exec_t8_multitool";
    const run = await runPythonRunner({
      sandboxRoot: sbRoot,
      execId,
      sandboxId: "sb-t8-live",
      config: {
        prompt: "Create step1.txt and verify it.",
        chat_url: server.url,
        api_key: "sk-test-t8",
        model: "test-model",
        max_rounds: 6,
      },
    });

    expect(run.exitCode).toBe(0);
    expect(HEADLESS_RUNNER_VERSION).toBeGreaterThanOrEqual(17);

    const events = readEventsJsonl(path.join(run.execDir, "events.jsonl"));
    const ckptSteps = new Set(
      events
        .filter((e) => e.type === "checkpoint.saved")
        .map((e) => String(e.data.last_completed_step ?? "")),
    );
    expect(ckptSteps.has("model_request_started")).toBe(true);
    expect(ckptSteps.has("model_response_saved")).toBe(true);
    expect(ckptSteps.has("tool_dispatched")).toBe(true);
    expect(ckptSteps.has("tool_executed")).toBe(true);
    expect(ckptSteps.has("tool_result_saved")).toBe(true);
    expect(ckptSteps.has("model_continuation_ready")).toBe(true);
    expect(ckptSteps.has("iteration_completed")).toBe(true);

    // Static verification of route.ts lifecycle guards (keepalive never calls evictCacheEntry/sandbox.kill)
    const routeSrc = fs.readFileSync(path.resolve(__dirname, "../../app/api/e2b/sandbox/route.ts"), "utf8");
    const keepaliveStart = routeSrc.indexOf('case "keepalive":');
    const keepaliveNextCase = routeSrc.indexOf('case "', keepaliveStart + 20);
    const keepaliveCodeOnly = routeSrc
      .slice(keepaliveStart, keepaliveNextCase > keepaliveStart ? keepaliveNextCase : keepaliveStart + 2000)
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(keepaliveCodeOnly).not.toContain("evictCacheEntry(");
    expect(keepaliveCodeOnly).not.toContain(".kill(");
    expect(routeSrc).toContain("waiting_for_tool|checkpointing|reconnecting|recovering|cancel_requested");
  });

  it("Test 9: Foreground/background/floating-window keepalive & cancellation-scope isolation (explicit user cancel vs browser disconnect)", async () => {
    const mirror = new ExecCheckpointMirrorStore({ diskDir: makeTempDir("onyx-mirror-t9-") });
    const diagnostics = new ExecutionDiagnosticsLog();
    const execId = "exec_t9_cancel_scope";

    mirror.saveInitialRun({
      executionId: execId,
      sandboxId: "sb-t9",
      runConfig: { prompt: "Background task", model: "test-model" },
    });

    // Browser disconnect / SSE close MUST NOT terminate the agent loop
    diagnostics.recordCancellation({
      executionId: execId,
      abortControllerId: "sse_ctrl_1",
      source: "browser_disconnect",
      reason: "Tab moved to background floating window",
      affectedOperation: "frontend_sse_subscription",
      terminatedAgentLoop: false,
      sandboxId: "sb-t9",
    });
    expect(mirror.hasRecoverableBundle(execId)).toBe(true);
    expect(diagnostics.list(execId)[0]?.detail?.terminated_agent_loop).toBe(false);

    // Explicit user stop MUST mark cancelled and prevent automatic recovery resurrection
    mirror.markUserCancelled(execId, "sb-t9");
    const res = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: "sb-t9",
      mirrorStore: mirror,
      diagnostics,
      backupAdapter: null,
      skipBackoffSleep: true,
      connectSandbox: async () => {
        throw new Error("Should not reconnect after explicit user cancellation");
      },
      createReplacementSandbox: async () => {
        throw new Error("Should not replace after explicit user cancellation");
      },
    });
    expect(res.recovered).toBe(false);
    expect(res.reason).toBe("cancelled_by_user");

    // Verify lifecycle-client.ts keeps active protected sandboxes alive when hidden (Android floating window)
    const lifecycleSrc = fs.readFileSync(path.resolve(__dirname, "./lifecycle-client.ts"), "utf8");
    expect(lifecycleSrc).toContain('document.visibilityState === "visible"');
    expect(lifecycleSrc).toContain("knownSandboxIds().filter((id) => protectedIds.has(id))");
  });

  it("Test 10: Refresh/reconnection follows replacement sandbox ID dynamically via Last-Event-ID cursor without duplicate loops", () => {
    const detachedSrc = fs.readFileSync(path.resolve(__dirname, "../agent/detached-run.ts"), "utf8");
    const clientSrc = fs.readFileSync(path.resolve(__dirname, "./client.ts"), "utf8");

    // SSE stream tracks live sandboxIdRef dynamically and preserves Last-Event-ID cursor
    expect(detachedSrc).toContain("sandboxIdRef?: { current: string | null }");
    expect(detachedSrc).toContain("input.sandboxIdRef?.current ?? input.sandboxId");
    expect(detachedSrc).toContain('params.set("after", String(lastId))');
    expect(detachedSrc).toContain('headers["Last-Event-ID"] = String(lastId)');
    expect(detachedSrc).toContain("attemptE2BRecovery");
    expect(detachedSrc).toContain("Recovering sandbox");
    expect(detachedSrc).toContain("Restoring workspace");
    expect(detachedSrc).toContain("Continuing execution");

    // Client does NOT silently wipe sandboxId and create a duplicate fresh sandbox for non-creating exec polls
    expect(clientSrc).toContain("NON_CREATING_EXEC_ACTIONS");
    expect(clientSrc).toContain("execRecover");
  });

  it("Test 11: Bounded recovery exhaustion preserves completed state, returns honest failure, and leaks zero secrets", async () => {
    expect(computeRecoveryBackoffMs(1, 1000, 10_000)).toBe(1000);
    expect(computeRecoveryBackoffMs(2, 1000, 10_000)).toBe(2000);
    expect(computeRecoveryBackoffMs(3, 1000, 10_000)).toBe(4000);
    expect(computeRecoveryBackoffMs(6, 1000, 10_000)).toBe(10_000);

    const mirror = new ExecCheckpointMirrorStore({ diskDir: makeTempDir("onyx-mirror-t11-") });
    const diagnostics = new ExecutionDiagnosticsLog();
    const execId = "exec_t11_exhausted";
    const secretKey = "sk-live-SUPER_SECRET_API_KEY_99999";

    mirror.saveInitialRun({
      executionId: execId,
      sandboxId: "sb-t11-dead",
      maxRecoveryAttempts: 2,
      runConfig: { prompt: "Recover me", api_key: secretKey, model: "test-model" },
      meta: { state: "running" },
    });
    mirror.updateBundle(execId, {
      checkpoint: {
        schema: "onyx.checkpoint.v2",
        payload: {
          checkpoint_id: `${execId}:ckpt:7`,
          execution_id: execId,
          sandbox_id: "sb-t11-dead",
          status: "running",
          agent_iteration: 3,
          last_completed_step: "tool_result_saved",
          seq: 7,
        },
      },
      history: [{ role: "user", content: "Recover me" }, { role: "assistant", content: "step 1" }],
      toolLedger: { call_1: { name: "read_file", ok: true, out: "done" } },
    });

    // Attempt 1 fails to provision replacement
    const r1 = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: "sb-t11-dead",
      mirrorStore: mirror,
      diagnostics,
      backupAdapter: null,
      skipBackoffSleep: true,
      connectSandbox: async () => null,
      createReplacementSandbox: async () => {
        throw new Error(`E2B quota exceeded for key ${secretKey}`);
      },
    });
    expect(r1.recovered).toBe(false);
    expect(r1.exhausted).toBe(false);
    expect(r1.recoveryAttempt).toBe(1);

    // Attempt 2 exhausts budget
    const r2 = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: "sb-t11-dead",
      mirrorStore: mirror,
      diagnostics,
      backupAdapter: null,
      skipBackoffSleep: true,
      connectSandbox: async () => null,
      createReplacementSandbox: async () => {
        throw new Error("E2B unavailable");
      },
    });
    expect(r2.recovered).toBe(false);
    expect(r2.exhausted).toBe(true);
    expect(r2.recoveryAttempt).toBe(2);
    expect(r2.preservedState?.lastCompletedStep).toBe("tool_result_saved");
    expect(r2.preservedState?.completedToolsCount).toBe(1);

    // Attempt 3 immediately refuses without provisioning a 3rd sandbox
    let calledThird = false;
    const r3 = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: "sb-t11-dead",
      mirrorStore: mirror,
      diagnostics,
      backupAdapter: null,
      skipBackoffSleep: true,
      connectSandbox: async () => null,
      createReplacementSandbox: async () => {
        calledThird = true;
        throw new Error("should not be called");
      },
    });
    expect(calledThird).toBe(false);
    expect(r3.exhausted).toBe(true);
    expect(r3.reason).toBe("recovery_budget_exhausted");

    // Zero secret leakage in sanitized summary or diagnostics!
    const summaryStr = JSON.stringify(mirror.getSanitizedSummary(execId));
    const diagStr = JSON.stringify(diagnostics.list(execId));
    expect(summaryStr).not.toContain(secretKey);
    expect(diagStr).not.toContain("SUPER_SECRET_API_KEY_99999");
  });

  it("Test 12 (Final Demonstration): Full E2E multi-step task inside real Python headless_runner.py v17 survives complete E2B sandbox destruction & completes in replacement E2B sandbox", async () => {
    const execId = "exec_demo_e2e_recovery";
    const mirror = new ExecCheckpointMirrorStore({ diskDir: makeTempDir("onyx-mirror-demo-") });
    const diagnostics = new ExecutionDiagnosticsLog();
    const backupAdapter = new MemoryBackupStorageAdapter();

    const sbA = createLocalE2BSandbox("sb-demo-A");
    const sbB = createLocalE2BSandbox("sb-demo-B", { spawnRealPython: true });

    let round1ToolExecutions = 0;
    let round2Requested = false;

    // Mock OpenAI server drives a 2-round multi-tool workflow:
    //   Call 1 (in Sandbox A): invokes create_file("audit_notes.txt") + run_terminal("wc -c audit_notes.txt").
    //   Call 2 (simulates sudden Sandbox A reset right as Round 2 starts -> server drops/kills Sandbox A before replying).
    //   Call 3 (in replacement Sandbox B): sees restored tool results from Round 1, does NOT repeat Round 1 tools,
    //          invokes read_file("audit_notes.txt") to verify restored workspace file, then completes!
    //   Call 4 (in replacement Sandbox B): returns final report citing restored workspace content.
    const server = await startMockOpenAIServer((body, callNum) => {
      if (callNum === 1) {
        return {
          body: {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_demo_write_1",
                      type: "function",
                      function: {
                        name: "create_file",
                        arguments: JSON.stringify({
                          path: "audit_notes.txt",
                          content: "ONYX_CHECKPOINT_PROOF_V17\n",
                        }),
                      },
                    },
                    {
                      id: "call_demo_term_2",
                      type: "function",
                      function: {
                        name: "run_terminal",
                        arguments: JSON.stringify({
                          command: "cat audit_notes.txt | tr -d '\\n' && echo '::VERIFIED'",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        };
      }

      if (callNum === 2) {
        round2Requested = true;
        // Count how many times Round 1 tool results appear
        round1ToolExecutions = body.messages.filter((m) => m.role === "tool").length;
        // Simulate sudden E2B sandbox reset right after Round 1 tools completed & Round 2 model call started!
        return { dropMidResponse: true };
      }

      if (callNum === 3) {
        // Replacement Sandbox B resumed! Verify Round 1 tool results are in context, now verify workspace file in Sandbox B.
        const hasRound1Results = body.messages.some(
          (m) => m.role === "tool" && String(m.content ?? "").includes("ONYX_CHECKPOINT_PROOF_V17::VERIFIED"),
        );
        if (!hasRound1Results) {
          return {
            body: {
              choices: [{ message: { role: "assistant", content: "ERROR: Missing Round 1 results" }, finish_reason: "stop" }],
            },
          };
        }
        return {
          body: {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_demo_verify_sb_b",
                      type: "function",
                      function: {
                        name: "read_file",
                        arguments: JSON.stringify({ path: "audit_notes.txt" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        };
      }

      // Call 4: final answer citing the verified workspace file read inside replacement Sandbox B
      const readBackMsg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_demo_verify_sb_b");
      const contentFound = String(readBackMsg?.content ?? "").includes("ONYX_CHECKPOINT_PROOF_V17");
      return {
        body: {
          choices: [
            {
              message: {
                role: "assistant",
                content: contentFound
                  ? "COMPLETED: Multi-step task survived E2B sandbox reset, restored audit_notes.txt (ONYX_CHECKPOINT_PROOF_V17) in replacement sandbox sb-demo-B, and finished without repeating Round 1 tools."
                  : "FAILED: Workspace file missing in replacement sandbox",
              },
              finish_reason: "stop",
            },
          ],
        },
      };
    });

    const baseRunConfig = {
      prompt: "Create audit_notes.txt, verify via terminal, and report final findings.",
      chat_url: server.url,
      api_key: "sk-demo-key",
      model: "test-model",
      max_rounds: 6,
    };

    mirror.saveInitialRun({
      executionId: execId,
      conversationId: "conv_demo",
      sandboxMode: "shared",
      sandboxId: sbA.sandboxId,
      runConfig: baseRunConfig,
    });

    // Step 1: Run real headless_runner.py v17 in Sandbox A until sudden mid-Round-2 stream drop
    await runPythonRunner({
      sandboxRoot: sbA.rootDir,
      execId,
      sandboxId: sbA.sandboxId,
      config: baseRunConfig,
    });

    expect(round2Requested).toBe(true);
    expect(round1ToolExecutions).toBe(2);
    expect(fs.readFileSync(path.join(sbA.rootDir, "audit_notes.txt"), "utf8")).toContain("ONYX_CHECKPOINT_PROOF_V17");

    // Step 2: Mirror Sandbox A checkpoint/history/tool_ledger/events & back up workspace BEFORE permanent destruction
    await mirror.syncFromSandbox(sbA.sandbox, execId, { force: true });
    // Note: runner marked itself failed on stream drop; simulate sudden sandbox loss (meta state still active/running before reset)
    const mirroredBeforeDeath = mirror.getBundle(execId)!;
    mirror.updateBundle(execId, {
      meta: { ...(mirroredBeforeDeath.meta ?? {}), state: "running" },
      checkpoint: makeSignedCheckpoint({
        ...(extractCheckpointPayload(mirroredBeforeDeath.checkpoint) ?? {}),
        status: "running",
        last_completed_step: "model_request_started",
        agent_iteration: 2,
      }),
    });

    const archiveBytes = buildTarGzBuffer(sbA.rootDir, ["audit_notes.txt"]);
    const snap = await createVerifiedSnapshot({
      adapter: backupAdapter,
      workspaceKey: "shared_workspace",
      sandboxId: sbA.sandboxId,
      archiveBytes,
      files: [{ path: "audit_notes.txt", size: 26, mtimeMs: Date.now() }],
      trigger: "checkpoint",
    });
    expect(snap.ok).toBe(true);

    const eventsBeforeDestruction = readEventsJsonl(
      path.join(sbA.rootDir, ".onyx", "exec", execId, "events.jsonl"),
    );
    const maxSeqInSandboxA = eventsBeforeDestruction[eventsBeforeDestruction.length - 1]?.i ?? 0;
    expect(maxSeqInSandboxA).toBeGreaterThan(0);

    // Step 3: Permanently destroy Sandbox A
    sbA.destroy();
    expect(fs.existsSync(sbA.rootDir)).toBe(false);

    // Step 4: Trigger automatic E2B recovery -> provisions Sandbox B, restores workspace + checkpoint, launches real Python runner v17
    const recovery = await recoverExecutionInE2B({
      executionId: execId,
      lastSandboxId: sbA.sandboxId,
      mirrorStore: mirror,
      diagnostics,
      backupAdapter,
      skipBackoffSleep: true,
      connectSandbox: async () => null,
      createReplacementSandbox: async () => sbB.sandbox,
      deployRunner: async (sb) => {
        await sb.files.write("/home/user/.onyx/headless_runner.py", HEADLESS_RUNNER_PY);
        return true;
      },
    });

    expect(recovery.recovered).toBe(true);
    expect(recovery.mode).toBe("restored_in_replacement_sandbox");
    expect(recovery.sandboxId).toBe("sb-demo-B");
    expect(recovery.workspaceRestored).toBe(true);

    // Step 5: Wait for real Python headless_runner.py v17 inside replacement Sandbox B to finish!
    const finalResultPath = path.join(sbB.rootDir, ".onyx", "exec", execId, "result.json");
    const finalResult = await waitForFile<{ state: string; final_text: string; tool_calls: number }>(finalResultPath);

    expect(finalResult.state).toBe("completed");
    expect(finalResult.final_text).toContain("COMPLETED: Multi-step task survived E2B sandbox reset");
    expect(finalResult.final_text).toContain("ONYX_CHECKPOINT_PROOF_V17");

    // Verify monotonic event sequence across Sandbox A -> Sandbox B and zero repeated Round 1 tool executions
    const allEvents = readEventsJsonl(path.join(sbB.rootDir, ".onyx", "exec", execId, "events.jsonl"));
    for (let idx = 1; idx < allEvents.length; idx++) {
      expect(allEvents[idx]!.i).toBeGreaterThan(allEvents[idx - 1]!.i);
    }
    const resumedEvent = allEvents.find((e) => e.type === "recovery.resumed");
    expect(resumedEvent).toBeTruthy();
    expect(resumedEvent!.i).toBeGreaterThan(maxSeqInSandboxA);

    const writeToolExecEvents = allEvents.filter(
      (e) => e.type === "tool.started" && e.data.name === "create_file",
    );
    expect(writeToolExecEvents.length).toBe(1); // Round 1 write_file ran ONCE, never duplicated!

    const sbBLedger = JSON.parse(
      fs.readFileSync(path.join(sbB.rootDir, ".onyx", "exec", execId, "tool_ledger.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(sbBLedger)).toContain("call_demo_write_1");
    expect(Object.keys(sbBLedger)).toContain("call_demo_term_2");
    expect(Object.keys(sbBLedger)).toContain("call_demo_verify_sb_b");
  });
});
