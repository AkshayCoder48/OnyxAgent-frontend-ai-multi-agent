/**
 * E2B implementation of SandboxPort — uses the SAME @e2b SDK and the SAME
 * runner source (src/lib/e2b/headless-agent.ts) as the existing execution
 * mode. OAR creates or reconnects to a sandbox per session (E2B sandboxes
 * persist ~24h and are resumable by id), deploys the version-stamped
 * runner, and speaks the runner's file protocol.
 */
import { execDir, initialMeta, buildDetachedSpawnCommand, type SandboxPort, type SandboxProvider } from "./sandbox-bridge.js";
import type { RunnerLogEvent } from "../protocol.js";
import {
  HEADLESS_RUNNER_PY,
  HEADLESS_RUNNER_VERSION,
  RUNNER_PATH,
  RUNNER_VERSION_PATH,
} from "../../../src/lib/e2b/headless-agent.js";

import { Sandbox } from "@e2b/code-interpreter";

async function readJson(sandbox: Sandbox, path: string): Promise<Record<string, unknown> | null> {
  try {
    const text = await sandbox.files.read(path, { format: "text" });
    if (!text.trim()) return null;
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function makePort(sandbox: Sandbox): SandboxPort {
  return {
    sandboxId: sandbox.sandboxId,
    async deployRunner() {
      let current: string | null = null;
      try {
        current = await sandbox.files.read(RUNNER_VERSION_PATH, { format: "text" });
      } catch {
        /* not deployed yet */
      }
      if (current && current.trim() === String(HEADLESS_RUNNER_VERSION)) return;
      await sandbox.files.write(RUNNER_PATH, HEADLESS_RUNNER_PY);
      await sandbox.files.write(RUNNER_VERSION_PATH, String(HEADLESS_RUNNER_VERSION));
    },
    async launchExecution(execId, config) {
      const dir = execDir(execId);
      await sandbox.files.makeDir(dir).catch(() => {});
      await Promise.all([
        sandbox.files.write(`${dir}/meta.json`, JSON.stringify(initialMeta(execId, sandbox.sandboxId, String(config.user_id ?? ""), String(config.conversation_id ?? ""), false))),
        sandbox.files.write(`${dir}/run.json`, JSON.stringify(config)),
      ]);
      const spawnCmd = buildDetachedSpawnCommand({
        cwd: "/home/user",
        argv: ["python3", RUNNER_PATH, `${dir}/run.json`],
        logPath: `${dir}/runner.log`,
      });
      const result = await sandbox.commands.run(
        `chmod 600 ${dir}/run.json && ${spawnCmd} && echo started`,
        { cwd: "/home/user", timeoutMs: 15_000 },
      );
      const started = (result.stdout ?? "").includes("started") && (result.exitCode ?? 0) === 0;
      return { started };
    },
    async readEvents(execId, after) {
      const dir = execDir(execId);
      const text = await sandbox.files.read(`${dir}/events.jsonl`, { format: "text" }).catch(() => "");
      const out: RunnerLogEvent[] = [];
      if (!text) return out;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let parsed: RunnerLogEvent;
        try {
          parsed = JSON.parse(line) as RunnerLogEvent;
        } catch {
          break; // torn trailing line
        }
        if (typeof parsed.i !== "number" || parsed.i <= after) continue;
        out.push(parsed);
      }
      return out;
    },
    async readMeta(execId) {
      return readJson(sandbox, `${execDir(execId)}/meta.json`);
    },
    async readResult(execId) {
      return readJson(sandbox, `${execDir(execId)}/result.json`);
    },
    async readHistory(execId) {
      const raw = await readJson(sandbox, `${execDir(execId)}/history.json`);
      if (!raw) return null;
      const hist = (raw as { history?: unknown[] }).history ?? (raw as unknown as unknown[]);
      return Array.isArray(hist) ? (hist as unknown[]) : null;
    },
    async isRunnerAlive(execId) {
      const dir = execDir(execId);
      try {
        const probe = await sandbox.commands.run(
          `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
          { timeoutMs: 15_000 },
        );
        return (probe.stdout ?? "").trim() === "1";
      } catch {
        return null; // probe failed — fail open, never classify as dead
      }
    },
    async cancelExecution(execId, opts) {
      const dir = execDir(execId);
      await sandbox.files.write(`${dir}/cancel`, String(Date.now())).catch(() => {});
      let runnerAlive = false;
      try {
        const probe = await sandbox.commands.run(
          `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
          { timeoutMs: 15_000 },
        );
        runnerAlive = (probe.stdout ?? "").trim() === "1";
      } catch {
        runnerAlive = false;
      }
      const meta = ((await readJson(sandbox, `${dir}/meta.json`)) ?? {}) as Record<string, unknown>;
      const terminal = ["completed", "failed", "cancelled", "cancel_requested"].includes(
        String(meta.state ?? ""),
      );
      if (!terminal) {
        const nextState = opts?.force === true || !runnerAlive ? "cancelled" : "cancel_requested";
        await sandbox.files.write(
          `${dir}/meta.json`,
          JSON.stringify({
            ...meta,
            cancel_requested: true,
            cancel_requested_at: meta.cancel_requested_at ?? Date.now(),
            state: nextState,
            stage: nextState === "cancel_requested" ? "Cancelling safely..." : "cancelled",
            updated_at: Date.now(),
          }),
        );
      }
      if (opts?.force === true) {
        await sandbox.commands
          .run(`pkill -f "headless_runner.py ${dir}/run.json" 2>/dev/null; true`, { timeoutMs: 15_000 })
          .catch(() => {});
      }
      return { cooperative: runnerAlive && opts?.force !== true };
    },
    async pauseSandbox() {
      // The installed @e2b SDK may not expose VM pause (the app itself
      // relies on E2B's onTimeout:"pause" lifecycle). Feature-check and
      // surface an honest error rather than guessing.
      const s = sandbox as unknown as { pause?: () => Promise<void> };
      if (typeof s.pause !== "function") {
        throw new Error("this E2B SDK version does not support explicit sandbox pause");
      }
      await s.pause();
    },
    async resumeSandbox() {
      const s = sandbox as unknown as { resume?: () => Promise<void> };
      if (typeof s.resume !== "function") {
        throw new Error("this E2B SDK version does not support explicit sandbox resume");
      }
      await s.resume();
    },
    close() {
      // Nothing to do — sandboxes persist server-side; close() exists for
      // future providers that hold connections.
    },
  };
}

export class E2bSandboxProvider implements SandboxProvider {
  async acquire(opts: { e2bApiKey: string; templateId?: string | null; sandboxId?: string | null }): Promise<SandboxPort> {
    const sandbox = opts.sandboxId
      ? await Sandbox.connect(opts.sandboxId, { apiKey: opts.e2bApiKey })
      : await Sandbox.create({
          apiKey: opts.e2bApiKey,
          ...(opts.templateId ? { template: opts.templateId } : {}),
        });
    return makePort(sandbox);
  }
}
