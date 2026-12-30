/**
 * VPS RUNNER TESTS (Multi-Runner PRD §12 Tests + §16 acceptance).
 *
 * 1. Unit: the pure helpers (host masking, terminal states, mode guard).
 * 2. Unit: the runner store's mode switching + job pointers.
 * 3. INTEGRATION: the REAL daemon + agent-worker assets, extracted to
 *    disk, booted against a mock OpenAI-compatible gateway — the full job
 *    lifecycle: create → SSE stream (every event type the frontend mapper
 *    consumes) → cursor replay → persistent workspace → cancel. This is
 *    the same proof style as the E2B stress harness, for the VPS lane.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import http from "http";
import fs from "fs";
import path from "path";
import { tmpdir } from "os";

import {
  isRunnerMode,
  isVpsJobTerminal,
  maskHost,
} from "@/lib/runner/types";
import { useRunnerStore } from "@/stores/runner-store";
import { RUNNER_DAEMON_JS, RUNNER_WORKER_JS } from "@/lib/vps/runner-assets";

/* ── 1. pure helpers ──────────────────────────────────────────────────── */

describe("runner types", () => {
  it("masks IPv4 hosts to two octets", () => {
    expect(maskHost("203.0.113.10")).toBe("203.0.*.*");
  });
  it("masks a domain's leftmost label", () => {
    expect(maskHost("worker.example.com")).toBe("worker***.example.com");
  });
  it("leaves IPv6 and bare hosts alone", () => {
    expect(maskHost("::1")).toBe("::1");
    expect(maskHost("localhost")).toBe("localhost");
  });
  it("knows the terminal job statuses", () => {
    expect(isVpsJobTerminal("completed")).toBe(true);
    expect(isVpsJobTerminal("failed")).toBe(true);
    expect(isVpsJobTerminal("cancelled")).toBe(true);
    expect(isVpsJobTerminal("running")).toBe(false);
    expect(isVpsJobTerminal("recovering")).toBe(false);
    expect(isVpsJobTerminal("queued")).toBe(false);
  });
  it("guards the runner mode", () => {
    expect(isRunnerMode("browser")).toBe(true);
    expect(isRunnerMode("vps")).toBe(true);
    expect(isRunnerMode("cloud")).toBe(false);
    expect(isRunnerMode(null)).toBe(false);
  });
});

describe("runner store", () => {
  it("defaults to the browser runner (PRD §16.1)", () => {
    expect(useRunnerStore.getState().mode).toBe("browser");
  });
  it("switches modes and tracks job pointers without touching them on switch", () => {
    useRunnerStore.getState().setMode("vps");
    useRunnerStore.getState().setJob("conv1", "vps_job1");
    useRunnerStore.getState().setMode("browser");
    // Switching NEVER drops live job pointers (PRD §11 — existing jobs
    // continue independently).
    expect(useRunnerStore.getState().jobs.conv1?.jobId).toBe("vps_job1");
    expect(useRunnerStore.getState().mode).toBe("browser");
    useRunnerStore.getState().clearJob("conv1");
    useRunnerStore.getState().setMode("browser");
  });
});

/* ── 2. embedded assets sanity ─────────────────────────────────────────── */

describe("embedded runner assets", () => {
  it("ship a daemon with the full REST surface", () => {
    for (const route of ["/health", "/stats", "/jobs", "/events", "/stream", "/cancel"]) {
      expect(RUNNER_DAEMON_JS).toContain(route);
    }
    // auth is enforced (Node lowercases incoming headers)
    expect(RUNNER_DAEMON_JS).toContain("authorization");
    expect(RUNNER_DAEMON_JS).toContain("Bearer");
    expect(RUNNER_DAEMON_JS).toContain("127.0.0.1");
    // crash recovery + orphan sweep exist
    expect(RUNNER_DAEMON_JS).toContain("recoveryScan");
    expect(RUNNER_DAEMON_JS).toContain("sweep");
  });
  it("ship a worker with the E2B event vocabulary", () => {
    for (const ev of [
      "run.started",
      "round.started",
      "response.delta",
      "reasoning.delta",
      "tool.preemit",
      "tool.delta",
      "tool.started",
      "tool.result",
      "todo_event",
      "run.completed",
      "run.failed",
    ]) {
      expect(RUNNER_WORKER_JS).toContain('"' + ev + '"');
    }
    // checkpointing for crash recovery (PRD §9)
    expect(RUNNER_WORKER_JS).toContain("context.jsonl");
    // ONYX.md loading (PRD §8)
    expect(RUNNER_WORKER_JS).toContain("ONYX.md");
  });
});

/* ── 3. the REAL daemon + worker integration ──────────────────────────── */

const ROOT = path.join(tmpdir(), "onyx-runner-vitest-" + Date.now());
const PORT = 41811;
const GW_PORT = 41812;
const TOKEN = "test-token-abc";
let daemon: ChildProcess | null = null;
let gateway: http.Server | null = null;

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

beforeAll(async () => {
  fs.mkdirSync(path.join(ROOT, "jobs"), { recursive: true });
  fs.mkdirSync(path.join(ROOT, "workspaces"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "daemon.js"), RUNNER_DAEMON_JS.replace("__VERSION__", "test"));
  fs.writeFileSync(path.join(ROOT, "agent-worker.js"), RUNNER_WORKER_JS);

  // Mock OpenAI-compatible gateway: round 1 = a tool call; round 2 = final
  // text (streamed in two deltas — proves real incremental SSE parsing).
  let round = 0;
  gateway = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      round += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (o: unknown) => res.write("data: " + JSON.stringify(o) + "\n\n");
      if (round === 1) {
        send({ choices: [{ delta: { reasoning_content: "planning " } }] });
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_test1",
                    function: { name: "write_file", arguments: '{"path":"out.txt","con' },
                  },
                ],
              },
            },
          ],
        });
        send({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'tent":"vps says hi"}' } }],
              },
            },
          ],
        });
        send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      } else {
        send({ choices: [{ delta: { content: "Task " } }] });
        send({ choices: [{ delta: { content: "finished." } }] });
        send({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { promptTokens: 11, completionTokens: 7 },
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => gateway?.listen(GW_PORT, "127.0.0.1", r));

  daemon = spawn(process.execPath, [path.join(ROOT, "daemon.js")], {
    env: {
      ...process.env,
      ONYX_RUNNER_HOME: ROOT,
      ONYX_RUNNER_PORT: String(PORT),
      ONYX_RUNNER_TOKEN: TOKEN,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  // wait for the daemon to accept connections
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
}, 60_000);

afterAll(() => {
  daemon?.kill("SIGKILL");
  gateway?.close();
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

const H = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

describe("VPS runner daemon (integration)", () => {
  it("rejects unauthenticated requests", async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`);
    expect(r.status).toBe(401);
  });

  it("creates a job, streams every event type, and completes it (PRD §7/§15)", async () => {
    const create = await fetch(`http://127.0.0.1:${PORT}/jobs`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({
        jobId: "job_it1",
        chatId: "chatIT",
        conversationId: "convIT",
        prompt: "write the file",
        systemPrompt: "You are Onyx on a VPS.",
        chatUrl: `http://127.0.0.1:${GW_PORT}/v1/chat/completions`,
        apiKey: "",
        model: "mock",
        history: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
        maxRounds: 5,
      }),
    });
    const created = (await create.json()) as { ok: boolean; jobId: string };
    expect(created.ok).toBe(true);
    expect(created.jobId).toBe("job_it1");

    // SSE: replay from 0 → live tail → done marker.
    const events: Array<{ i: number; type: string }> = [];
    const res = await fetch(`http://127.0.0.1:${PORT}/jobs/job_it1/stream?after=0`, {
      headers: H,
    });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const blocks = buf.split("\n\n");
      buf = blocks.pop() || "";
      for (const b of blocks) {
        for (const line of b.split("\n")) {
          if (line.startsWith("data: ")) {
            events.push(JSON.parse(line.slice(6)));
          }
        }
      }
    }
    const types = events.map((e) => e.type);
    for (const expected of [
      "run.started",
      "round.started",
      "reasoning.delta",
      "tool.preemit",
      "tool.delta",
      "tool.started",
      "tool.result",
      "response.delta",
      "run.completed",
      "done",
    ]) {
      expect(types).toContain(expected);
    }

    // The job reached completed.
    const job = (await (
      await fetch(`http://127.0.0.1:${PORT}/jobs/job_it1`, { headers: H })
    ).json()) as { job: { status: string; result?: { content: string }; rounds: number; toolCount: number } };
    expect(job.job.status).toBe("completed");
    expect(job.job.result?.content).toBe("Task finished.");
    expect(job.job.rounds).toBe(2);
    expect(job.job.toolCount).toBe(1);
  }, 60_000);

  it("replays ONLY the missed tail after a cursor (PRD §14 — event replay)", async () => {
    const all = (await (
      await fetch(`http://127.0.0.1:${PORT}/jobs/job_it1/events?after=0`, { headers: H })
    ).json()) as { events: Array<{ i: number }>; lastSeq: number };
    expect(all.events.length).toBeGreaterThan(5);
    const lastSeq = all.lastSeq;
    const tail = (await (
      await fetch(`http://127.0.0.1:${PORT}/jobs/job_it1/events?after=${lastSeq - 2}`, { headers: H })
    ).json()) as { events: Array<{ i: number }> };
    expect(tail.events.every((e) => e.i > lastSeq - 2)).toBe(true);
    expect(tail.events.length).toBe(2);
  });

  it("executed the tool in the persistent per-chat workspace (PRD §17)", () => {
    const f = path.join(ROOT, "workspaces", "chatIT", "out.txt");
    expect(fs.existsSync(f)).toBe(true);
    expect(fs.readFileSync(f, "utf8")).toBe("vps says hi");
  });

  it("cancels a hanging job (PRD §6 — Cancelled status)", async () => {
    // A gateway that never answers keeps the worker in round 1.
    const hang = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // silence — no events
    });
    await new Promise<void>((r) => hang.listen(41813, "127.0.0.1", r));
    try {
      await fetch(`http://127.0.0.1:${PORT}/jobs`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          jobId: "job_hang1",
          chatId: "chatIT2",
          conversationId: "convIT2",
          prompt: "hang",
          systemPrompt: "",
          chatUrl: "http://127.0.0.1:41813/v1/chat/completions",
          apiKey: "",
          model: "m",
          maxRounds: 2,
        }),
      });
      await sleep(1200);
      const cancel = await fetch(`http://127.0.0.1:${PORT}/jobs/job_hang1/cancel`, {
        method: "POST",
        headers: H,
      });
      const body = (await cancel.json()) as { ok: boolean; status: string };
      expect(body.status).toBe("cancelled");
      // Persistent job records + workspace survive cancellation (PRD §10).
      expect(fs.existsSync(path.join(ROOT, "jobs", "job_hang1", "job.json"))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, "workspaces", "chatIT2"))).toBe(true);
    } finally {
      hang.close();
    }
  }, 60_000);

  it("serves resource stats for the dashboard (PRD §23)", async () => {
    const stats = (await (
      await fetch(`http://127.0.0.1:${PORT}/stats`, { headers: H })
    ).json()) as { resources: { cores: number; memTotalMb: number } };
    expect(stats.resources.cores).toBeGreaterThan(0);
    expect(stats.resources.memTotalMb).toBeGreaterThanOrEqual(0);
  });
});
