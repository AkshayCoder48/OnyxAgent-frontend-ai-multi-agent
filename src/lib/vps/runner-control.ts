/**
 * RUNNER CONTROL — SSH-level runner lifecycle actions (Multi-Runner PRD
 * §10 "Runner controls": Restart / Stop / Start / Verify).
 *
 * Stopping the runner NEVER deletes persistent job records or workspace
 * data (PRD §10) — the jobs stay on disk and are recovered/landed when the
 * runner starts again. Server-only.
 */

import type { VpsSshConfig } from "@/lib/runner/types";
import { ensureConnection, closeConnection } from "./connection-registry";
import { sshExec } from "./ssh-manager";
import { daemonHealthViaTunnel } from "./provisioner";

async function withClient<T>(
  config: VpsSshConfig,
  fn: (client: import("ssh2").Client) => Promise<T>,
): Promise<T> {
  const { client } = await ensureConnection(config);
  return fn(client);
}

/** Best-effort: is a system or user systemd unit managing the runner? */
async function unitMode(client: import("ssh2").Client): Promise<"system" | "user" | "none"> {
  const r = await sshExec(
    client,
    "systemctl is-enabled onyx-runner >/dev/null 2>&1 && echo system; systemctl --user is-enabled onyx-runner >/dev/null 2>&1 && echo user; true",
    15_000,
  );
  const out = r.stdout.trim();
  if (out.includes("system")) return "system";
  if (out.includes("user")) return "user";
  return "none";
}

function absNodeCmd(client: import("ssh2").Client): Promise<{ node: string }> {
  return sshExec(client, "command -v node || echo ~/.onyx-runner/node/bin/node", 5_000).then(
    (r) => ({ node: r.stdout.trim().split("\n")[0] || "node" }),
  );
}

export async function restartRunner(config: VpsSshConfig): Promise<{ ok: boolean; detail: string }> {
  const res = await withClient(config, async (client) => {
    const mode = await unitMode(client);
    let out: string;
    if (mode === "system") {
      out = (await sshExec(client, "systemctl restart onyx-runner && sleep 1 && systemctl is-active onyx-runner", 30_000)).stdout;
    } else if (mode === "user") {
      const uid = (await sshExec(client, "id -u", 5_000)).stdout.trim();
      out = (
        await sshExec(
          client,
          `export XDG_RUNTIME_DIR=/run/user/${uid}; systemctl --user restart onyx-runner && sleep 1 && systemctl --user is-active onyx-runner`,
          30_000,
        )
      ).stdout;
    } else {
      await sshExec(
        client,
        "rm -f ~/.onyx-runner/supervisor.stop; pkill -f 'onyx-runner/daemon.js' 2>/dev/null; pkill -f 'onyx-runner/supervisor.js' 2>/dev/null; sleep 1",
        15_000,
      );
      const { node } = await absNodeCmd(client);
      out = (
        await sshExec(
          client,
          `cd ~/.onyx-runner && nohup sh -c '. ./runner.env && exec ${node} supervisor.js' >> supervisor.log 2>&1 < /dev/null & echo started`,
          10_000,
        )
      ).stdout;
    }
    const healthy = await waitHealthy(config, client);
    return { ok: healthy, detail: healthy ? "Runner restarted and healthy" : "Restarted but the health check did not pass yet" };
  });
  return res;
}

export async function stopRunner(config: VpsSshConfig): Promise<{ ok: boolean; detail: string }> {
  const res = await withClient(config, async (client) => {
    const mode = await unitMode(client);
    if (mode === "system") {
      await sshExec(client, "systemctl stop onyx-runner", 30_000);
    } else if (mode === "user") {
      const uid = (await sshExec(client, "id -u", 5_000)).stdout.trim();
      await sshExec(
        client,
        `export XDG_RUNTIME_DIR=/run/user/${uid}; systemctl --user stop onyx-runner`,
        30_000,
      );
    } else {
      // supervisor.stop makes the nohup supervisor stay down instead of
      // immediately respawning the daemon (PRD §10: stopping must stick).
      await sshExec(
        client,
        "touch ~/.onyx-runner/supervisor.stop; pkill -f 'onyx-runner/daemon.js' 2>/dev/null; true",
        15_000,
      );
    }
    closeConnection(`${config.host}|${config.port}|${config.username}|${config.authMethod}`);
    return { ok: true, detail: "Runner stopped — jobs and workspace data are preserved" };
  });
  return res;
}

export async function startRunner(config: VpsSshConfig): Promise<{ ok: boolean; detail: string }> {
  const res = await withClient(config, async (client) => {
    const mode = await unitMode(client);
    if (mode === "system") {
      await sshExec(client, "systemctl start onyx-runner", 30_000);
    } else if (mode === "user") {
      const uid = (await sshExec(client, "id -u", 5_000)).stdout.trim();
      await sshExec(
        client,
        `export XDG_RUNTIME_DIR=/run/user/${uid}; systemctl --user start onyx-runner`,
        30_000,
      );
    } else {
      await sshExec(client, "rm -f ~/.onyx-runner/supervisor.stop", 5_000);
      const { node } = await absNodeCmd(client);
      await sshExec(
        client,
        `cd ~/.onyx-runner && nohup sh -c '. ./runner.env && exec ${node} supervisor.js' >> supervisor.log 2>&1 < /dev/null & echo started`,
        10_000,
      );
    }
    const healthy = await waitHealthy(config, client);
    return {
      ok: healthy,
      detail: healthy ? "Runner started and healthy" : "Started but the health check did not pass yet",
    };
  });
  return res;
}

async function waitHealthy(
  config: VpsSshConfig,
  client: import("ssh2").Client,
): Promise<boolean> {
  for (let i = 0; i < 8; i++) {
    try {
      const h = await daemonHealthViaTunnel(config, client);
      if (h) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

export async function verifyRunner(
  config: VpsSshConfig,
): Promise<{ ok: boolean; detail: string }> {
  const res = await withClient(config, async (client) => {
    const h = await daemonHealthViaTunnel(config, client);
    return h
      ? { ok: true, detail: `Runner v${h.version} healthy (${Math.round(h.uptimeSeconds)}s up)` }
      : { ok: false, detail: "The runner daemon is not answering" };
  });
  return res;
}
