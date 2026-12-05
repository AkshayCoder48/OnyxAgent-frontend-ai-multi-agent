// @vitest-environment node
// NOTE: NODE, not jsdom — under jsdom the E2B SDK's files.write body
// serialization produces 0-byte uploads (verified live: meta.json,
// run.json, runner.log all empty). The product runtime is Node (Next.js
// server) and writes fine there; this test must mirror that.
/**
 * THE LIVE E2E — against a REAL E2B sandbox (env-gated, skipped by default).
 *
 *   E2B_LIVE=1 E2B_API_KEY=<key> bun run vitest run \
 *     src/lib/agent/detached-refresh.live.e2e.test.ts
 *
 * Everything the local detached-refresh.e2e.test.ts proves against a local
 * fake HOME, this file proves against REAL E2B: the real detached spawn
 * (setsid Popen survives commands.run), the real pgrep liveness probes, the
 * real pause→resume semantics (lifecycle onTimeout:"pause" + autoResume —
 * the app's exact configuration), the real runner writing its durable exec
 * record — and the adoption/landing machinery (real controllers + real
 * adoptDetachedRun + fake-indexeddb Dexie) on top.
 *
 * The mock LLM gateway runs INSIDE the sandbox (stdlib http.server on
 * 127.0.0.1:8931) so the whole stack is self-contained in the sandbox —
 * no external LLM needed.
 */
import "fake-indexeddb/auto";
import { afterAll, describe, expect, it, vi } from "vitest";

const KEY = process.env.E2B_API_KEY ?? "";
const LIVE = process.env.E2B_LIVE === "1" && KEY.length > 0;

// ── The mock seams — the client delegates to the REAL controllers with the
// REAL sandbox, mirroring the route's resolveExistingSandbox reconnect: a
// call that fails on a paused/dead sandbox reconnects BY ID (autoResume
// resumes a paused one in place) and retries once. ─────────────────────────
const CURRENT: { id: string; sb: unknown } = { id: "", sb: null };

vi.mock("@/lib/e2b/client", () => ({
  getE2BClient: () => ({
    async execCreate(executionId: string, config: Record<string, unknown>) {
      const { execCreate } = await import("@/lib/e2b/exec-controller");
      return await execCreate(CURRENT.sb as never, { executionId, config });
    },
    async execGet(executionId: string, opts?: { includeHistory?: boolean }) {
      const { execGet } = await import("@/lib/e2b/exec-controller");
      return await withReconnect((sb) =>
        execGet(sb as never, { executionId, includeHistory: opts?.includeHistory }),
      );
    },
    async execEvents(executionId: string, after = -1) {
      const { execEvents } = await import("@/lib/e2b/exec-controller");
      return await withReconnect((sb) => execEvents(sb as never, { executionId, after }));
    },
    async execCancel(executionId: string) {
      const { execCancel } = await import("@/lib/e2b/exec-controller");
      return await withReconnect((sb) => execCancel(sb as never, { executionId }));
    },
  }),
}));
vi.mock("@/lib/e2b/env-key", () => ({
  getEffectiveE2BKey: async () => "live_e2b_key",
}));

async function withReconnect<T>(fn: (sb: unknown) => Promise<T>): Promise<T> {
  try {
    return await fn(CURRENT.sb);
  } catch {
    // Mirror resolveExistingSandbox: reconnect by id — autoResume resumes a
    // paused sandbox in place — then retry the call once.
    const { Sandbox } = await import("@e2b/code-interpreter");
    const resumed = await Sandbox.connect(CURRENT.id, { apiKey: KEY });
    CURRENT.sb = resumed;
    return await fn(resumed);
  }
}

import { Sandbox } from "@e2b/code-interpreter";
import { conversationService } from "@/lib/services";
import { adoptDetachedRun, startDetachedRun } from "@/lib/agent/detached-run";
import { execGet } from "@/lib/e2b/exec-controller";

const USER = "user_live_e2e";
const GW_PORT = 8931;
const GW_URL = `http://127.0.0.1:${GW_PORT}/v1/chat/completions`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The in-sandbox mock LLM gateway (stdlib only). Reply entries:
 *  {delay?, content?, tool_calls?} popped one per request in order. */
const GW_PY = `import json, time
from http.server import BaseHTTPRequestHandler, HTTPServer

QUEUE = [
    {"delay": 6, "content": None, "tool_calls": [{"id": "call_f1", "type": "function",
        "function": {"name": "create_file",
        "arguments": "{\\"path\\": \\"live_app/main.py\\", \\"content\\": \\"print('live')\\"}"}}]},
    {"delay": 0, "content": "LIVE DONE — the real E2B final answer"},
]

class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(n)
        if self.path.endswith("/check"):
            data = b'{"ok": true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        i = getattr(self.server, "i", 0)
        self.server.i = i + 1
        r = QUEUE[min(i, len(QUEUE) - 1)]
        if r.get("delay"):
            time.sleep(r["delay"])
        msg = {"role": "assistant", "content": r.get("content")}
        if r.get("tool_calls"):
            msg["tool_calls"] = r["tool_calls"]
            msg["content"] = None
        out = {"choices": [{"message": msg,
                "finish_reason": "tool_calls" if r.get("tool_calls") else "stop"}]}
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *a):
        pass

HTTPServer(("127.0.0.1", ${GW_PORT}), H).serve_forever()
`;

let sandbox: InstanceType<typeof Sandbox> | null = null;

/** Full forensic dump of the exec dir + processes in the real sandbox. */
async function dumpExec(execId: string, label: string): Promise<void> {
  const sb = (CURRENT.sb ?? sandbox) as InstanceType<typeof Sandbox> | null;
  if (!sb) return;
  const run = async (c: string) => {
    try {
      const r = await sb.commands.run(c, { timeoutMs: 15_000 });
      return String(r.stdout ?? "");
    } catch (e) {
      return `<<error: ${(e as Error).message}>>`;
    }
  };
  const read = async (p: string) => {
    try {
      return await sb.files.read(p, { format: "text" });
    } catch {
      return "<<missing>>";
    }
  };
  console.log(
    `[LIVE DUMP ${label}] exec ls:\n`,
    await run("ls -la /home/user/.onyx/exec/ 2>&1 | head -20"),
  );
  console.log(
    `[LIVE DUMP ${label}] dir ${execId}:\n`,
    await run(`ls -la /home/user/.onyx/exec/${execId}/ 2>&1`),
  );
  console.log(`[LIVE DUMP ${label}] meta.json:\n`, (await read(`/home/user/.onyx/exec/${execId}/meta.json`)).slice(0, 800));
  console.log(`[LIVE DUMP ${label}] result.json:\n`, (await read(`/home/user/.onyx/exec/${execId}/result.json`)).slice(0, 800));
  console.log(`[LIVE DUMP ${label}] runner.log tail:\n`, (await read(`/home/user/.onyx/exec/${execId}/runner.log`)).slice(-1500));
  console.log(`[LIVE DUMP ${label}] pgrep:\n`, await run("pgrep -af headless_runner 2>&1; true"));
  console.log(`[LIVE DUMP ${label}] mock_llm.log tail:\n`, (await read("/home/user/mock_llm.log")).slice(-500));
}

afterAll(async () => {
  if (sandbox) {
    await sandbox.kill().catch(() => undefined);
  }
});

describe.skipIf(!LIVE)("live E2B — the REAL chain (real sandbox, real runner)", () => {
  it(
    "refresh + real E2B pause→resume: the run survives a mid-run pause, and the reopened page lands it exactly once",
    { timeout: 300_000 },
    async () => {
      // A REAL sandbox with the app's exact lifecycle configuration.
      sandbox = await Sandbox.create({
        apiKey: KEY,
        timeoutMs: 30 * 60 * 1000,
        metadata: { source: "onyx-live-e2e-test" },
        lifecycle: { onTimeout: "pause", autoResume: true },
      });
      CURRENT.id = sandbox.sandboxId;
      CURRENT.sb = sandbox;

      // Deploy + start the in-sandbox mock gateway (the real detached spawn
      // machinery — the same Popen setsid trick the runner itself uses).
      await sandbox.files.write("/home/user/mock_llm.py", GW_PY);
      const { buildDetachedSpawnCommand } = await import("@/lib/e2b/detached-spawn");
      await sandbox.commands.run(
        buildDetachedSpawnCommand({
          cwd: "/home/user",
          argv: ["python3", "/home/user/mock_llm.py"],
          logPath: "/home/user/mock_llm.log",
        }),
        { timeoutMs: 20_000 },
      );
      // Health check via python urllib (curl may be absent in the template).
      const up = await sandbox.commands.run(
        "sleep 1; python3 -c " +
          JSON.stringify(
            "import urllib.request; print(urllib.request.urlopen(urllib.request.Request(" +
              JSON.stringify("http://127.0.0.1:" + GW_PORT + "/check") +
              ", data=b'{}', method='POST'), timeout=5).status)",
          ),
        { timeoutMs: 20_000 },
      );
      expect(String(up.stdout ?? "").trim()).toBe("200");

      // ── DISPATCH: the real controller deploy + spawn inside real E2B. ──
      const conv = await conversationService.create(USER, "Live E2E");
      const started = await startDetachedRun({
        userId: USER,
        conversationId: conv.id,
        prompt: "build it live",
        systemPrompt: "",
        chatUrl: GW_URL,
        apiKey: "k",
        model: "live-model",
        fallbackModels: [],
        temperature: null,
        history: [{ role: "user", content: "build it live" }],
        maxRounds: 4,
      });
      expect(started.ok, `live start failed: ${(started as { error?: string }).error}`).toBe(true);

      const placeholder = await conversationService.addMessage(conv.id, USER, {
        role: "assistant",
        content: "Onyx is working…",
        parts: [],
      });

      // ── MID-RUN liveness in REAL E2B: the pgrep probe must see the
      // runner process (the probe blindness regression, live).
      await sleep(2500);
      const row = await import("@/lib/agent/detached-run").then((m) =>
        m.getDetachedRunForConversation(USER, conv.id),
      );
      expect(row?.exec_id).toBeTruthy();
      const mid = (await execGet(sandbox, { executionId: row!.exec_id! })) as {
        runnerAlive?: boolean;
        meta?: { state?: string };
      };
      console.log("[LIVE] mid-run probe:", JSON.stringify(mid).slice(0, 400));
      if (mid.meta?.state !== "running" && mid.meta?.state !== "starting") {
        await dumpExec(String(row!.exec_id!), "mid-probe");
      }
      expect(mid.runnerAlive).toBe(true);
      expect(["starting", "running"]).toContain(String(mid.meta?.state));

      // ── THE REAL PAUSE: freeze the sandbox mid-run (exactly what E2B's
      // onTimeout:"pause" does to a sandbox nobody reconnects to).
      await sandbox.pause();
      await sleep(6000); // frozen — the runner, the gateway, everything

      // ── THE REOPEN: Sandbox.connect auto-resumes in place (the route's
      // resolveExistingSandbox path). The frozen HTTP call continues.
      const resumed = await Sandbox.connect(CURRENT.id, { apiKey: KEY });
      CURRENT.sb = resumed;
      expect(resumed.sandboxId).toBe(CURRENT.id);

      // ── THE ADOPTION from the "reopened page" — the same execution (no
      // re-dispatch), polled to terminal, landed exactly once.
      const result = await adoptDetachedRun({
        userId: USER,
        conversationId: conv.id,
        messageId: placeholder.id,
        sandboxId: CURRENT.id,
        isCancelled: () => false,
      });
      expect(result.status).toBe("completed");
      expect(result.cancelled).toBe(false);

      const msgs = await conversationService.getMessages(conv.id, USER);
      const assistantRows = msgs.filter((m) => m.role === "assistant");
      expect(assistantRows.length).toBe(1);
      expect(assistantRows[0]!.id).toBe(placeholder.id);
      expect(String(assistantRows[0]!.content)).toContain("LIVE DONE");

      // The sandbox's own durable record: completed + the tool did run.
      const resultFile = JSON.parse(
        await resumed.files.read(`/home/user/.onyx/exec/${row!.exec_id}/result.json`, {
          format: "text",
        }),
      ) as { state?: string };
      expect(resultFile.state).toBe("completed");
      const toolFile = await resumed.files
        .read("/home/user/live_app/main.py", { format: "text" })
        .catch(() => null);
      expect(String(toolFile ?? "")).toContain("print");
    },
  );
});
