/**
 * VPS PROVISIONER — the connect workflow (Multi-Runner PRD §3/§4).
 *
 * verifyAndProvision() runs the FULL ladder and reports every step:
 *   SSH auth + host identity → OS compatibility → resources → Node.js
 *   runtime → runner deployment → process supervision → health →
 *   background execution.
 *
 * A "successful connection" is ONLY ever reported when the runner is
 * installed, started and HEALTHY — never when just SSH auth passed (PRD §3:
 * "Never display a successful connection status when only SSH
 * authentication has succeeded").
 *
 * Everything is idempotent: re-connecting an already-provisioned VPS
 * verifies versions, redeploys only when the shipped runner version
 * changed, and restarts cleanly.
 *
 * The user never has to install anything manually; a missing Node.js is
 * installed into ~/.onyx-runner/node (official tarball — no root, no
 * distro packages, works on x64 + arm64).
 *
 * Server-only (runtime = "nodejs").
 */

import crypto from "crypto";
import type {
  VpsConnectResult,
  VpsConnectionInfo,
  VpsSshConfig,
  VpsStoredConfig,
  VpsVerifyStep,
} from "@/lib/runner/types";
import { maskHost } from "@/lib/runner/types";
import {
  connectSsh,
  sshExec,
  sshWriteFile,
  openSshTunnel,
  connectionIdFor,
} from "./ssh-manager";
import {
  RUNNER_DAEMON_JS,
  RUNNER_WORKER_JS,
  RUNNER_SUPERVISOR_JS,
  RUNNER_ASSETS_VERSION,
  runnerEnvFile,
  runnerSystemdUnit,
} from "./runner-assets";

const NODE_FALLBACK_VERSION = "20.18.1";
const MIN_FREE_RAM_MB = 400;
const MIN_FREE_DISK_MB = 1024;

/** The full stored config the CLIENT persists after a successful connect
 *  (vault-encrypted there — the server never stores it). */
export function buildStoredConfig(
  config: VpsSshConfig,
  info: VpsConnectionInfo,
): VpsStoredConfig {
  return { ...config, hostFingerprint: info.hostFingerprint, info, savedAt: Date.now() };
}

function q(s: string): string {
  // Single-quote for remote shells; escape embedded quotes.
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export async function verifyAndProvision(
  config: VpsSshConfig,
  pinnedFingerprint?: string,
): Promise<VpsConnectResult> {
  const steps: VpsVerifyStep[] = [];
  const step = (id: string, label: string): VpsVerifyStep => {
    const s: VpsVerifyStep = { id, label, state: "running" };
    steps.push(s);
    return s;
  };
  const pass = (s: VpsVerifyStep, detail?: string) => {
    s.state = "passed";
    if (detail) s.detail = detail;
  };
  const fail = (result: VpsConnectResult, s: VpsVerifyStep, detail: string, code: string) => {
    s.state = "failed";
    s.detail = detail;
    result.ok = false;
    result.error = detail;
    result.errorCode = code;
    // Everything after the failure is skipped.
    for (const later of steps) if (later.state === "pending") later.state = "skipped";
    return result;
  };
  const pending = (id: string, label: string) => {
    const s: VpsVerifyStep = { id, label, state: "pending" };
    steps.push(s);
    return s;
  };

  const result: VpsConnectResult = { ok: false, steps };

  // 1 ─ SSH authentication + host identity ---------------------------------
  const sSsh = step("ssh", "SSH authentication & host identity");
  let client: import("ssh2").Client;
  let fingerprint = "";
  try {
    const conn = await connectSsh(config, { pinnedFingerprint });
    client = conn.client;
    fingerprint = conn.fingerprint;
    pass(sSsh, "Authenticated — host key " + fingerprint.slice(0, 20) + "…");
  } catch (err) {
    const e = err as Error & { code?: string };
    return fail(result, sSsh, e.message || "SSH connection failed", e.code || "ssh_failed");
  }

  try {
    // 2 ─ OS compatibility ---------------------------------------------------
    const sOs = step("os", "Operating system compatibility");
    const uname = await sshExec(client, "uname -s && uname -m", 15_000);
    const [kernelRaw, archRawRaw] = uname.stdout.trim().split("\n");
    const kernel = kernelRaw ?? "";
    const archRaw = archRawRaw ?? "";
    const arch = archRaw === "x86_64" ? "x64" : archRaw === "aarch64" ? "arm64" : archRaw;
    if (kernel !== "Linux") {
      return fail(
        result,
        sOs,
        `Unsupported operating system: ${kernel} — the VPS runner requires Linux.`,
        "unsupported_os",
      );
    }
    const distroRes = await sshExec(
      client,
      "grep -E '^(PRETTY_NAME)=' /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d '\"'",
      10_000,
    );
    const distro = distroRes.stdout.trim() || "Linux";
    pass(sOs, `${distro} (${archRaw})`);

    // 3 ─ Resources -----------------------------------------------------------
    const sRes = step("resources", "System resources");
    const free = await sshExec(
      client,
      "free -m 2>/dev/null | awk '/^Mem:/{print $7}'; df -Pm ~ 2>/dev/null | awk 'NR==2{print $4}'; nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo",
      15_000,
    );
    const lines = free.stdout.trim().split("\n");
    const ramAvail = parseInt(lines[0] || "0", 10) || 0;
    const diskAvail = parseInt(lines[1] || "0", 10) || 0;
    const cores = parseInt(lines[2] || "1", 10) || 1;
    if (ramAvail > 0 && ramAvail < MIN_FREE_RAM_MB) {
      return fail(
        result,
        sRes,
        `Insufficient memory: ${ramAvail} MB available — at least ${MIN_FREE_RAM_MB} MB is required.`,
        "resources",
      );
    }
    if (diskAvail > 0 && diskAvail < MIN_FREE_DISK_MB) {
      return fail(
        result,
        sRes,
        `Insufficient disk: ${diskAvail} MB available — at least 1 GB is required.`,
        "resources",
      );
    }
    pass(sRes, `${cores} CPU · ${ramAvail || "?"} MB RAM free · ${diskAvail || "?"} MB disk free`);

    // 4 ─ Node.js runtime -----------------------------------------------------
    const sNode = step("runtime", "Node.js runtime");
    let nodeBin = "";
    const nodeCheck = await sshExec(client, "node -v 2>/dev/null", 10_000);
    let sysNodeMajor = 0;
    const m = /^v(\d+)/.exec(nodeCheck.stdout.trim());
    if (nodeCheck.code === 0 && m && m[1]) sysNodeMajor = parseInt(m[1], 10);
    if (sysNodeMajor >= 18) {
      nodeBin = "node";
      pass(sNode, `Node.js ${nodeCheck.stdout.trim()} (system)`);
    } else {
      // Self-contained install into ~/.onyx-runner/node (no root needed).
      const dl =
        arch === "x64" || arch === "arm64"
          ? `https://nodejs.org/dist/v${NODE_FALLBACK_VERSION}/node-v${NODE_FALLBACK_VERSION}-linux-${arch}.tar.xz`
          : "";
      if (!dl) {
        return fail(
          result,
          sNode,
          `Unsupported CPU architecture (${arch}) — install Node.js 18+ manually and retry.`,
          "unsupported_arch",
        );
      }
      const downloader = await sshExec(
        client,
        "command -v curl >/dev/null && echo curl || (command -v wget >/dev/null && echo wget || echo none)",
        10_000,
      );
      if (downloader.stdout.trim() === "none") {
        return fail(
          result,
          sNode,
          "Missing dependencies: neither curl nor wget is installed on the VPS. Install one and retry.",
          "missing_deps",
        );
      }
      sNode.state = "running";
      sNode.detail = "Installing Node.js (self-contained, no root)…";
      const installedDir = ".onyx-runner/node";
      const fetchCmd =
        downloader.stdout.trim() === "curl"
          ? `curl -fsSL ${q(dl)} -o /tmp/onyx-node.tar.xz`
          : `wget -q ${q(dl)} -O /tmp/onyx-node.tar.xz`;
      const install = await sshExec(
        client,
        `set -e
${fetchCmd}
rm -rf ${q(installedDir)} /tmp/onyx-node
mkdir -p /tmp/onyx-node
tar -xJf /tmp/onyx-node.tar.xz -C /tmp/onyx-node --strip-components=1
mkdir -p ~/.onyx-runner
mv /tmp/onyx-node ${q(installedDir)}
rm -f /tmp/onyx-node.tar.xz
~/.onyx-runner/node/bin/node -v`,
        300_000,
      );
      if (install.code !== 0 || !install.stdout.includes("v")) {
        return fail(
          result,
          sNode,
          "Node.js installation failed — the VPS could not download it from nodejs.org. Install Node.js 18+ manually and retry.",
          "install_failed",
        );
      }
      nodeBin = "~/.onyx-runner/node/bin/node";
      pass(sNode, "Node.js " + install.stdout.trim() + " (bundled in ~/.onyx-runner)");
    }

    // 5 ─ Runner deployment ----------------------------------------------------
    const sInstall = step("install", "Runner installation");
    const remoteVersion = await sshExec(
      client,
      `grep -o 'VERSION = "[^"]*"' ~/.onyx-runner/daemon.js 2>/dev/null | head -1 | cut -d'"' -f2`,
      10_000,
    );
    const installedVersion = remoteVersion.stdout.trim();
    const needsDeploy = installedVersion !== RUNNER_ASSETS_VERSION;
    if (needsDeploy) {
      const deployDir = await sshExec(client, "mkdir -p ~/.onyx-runner/jobs ~/.onyx-runner/workspaces && echo ok", 10_000);
      if (deployDir.code !== 0 || !deployDir.stdout.includes("ok")) {
        return fail(
          result,
          sInstall,
          "Failed to create ~/.onyx-runner on the VPS — check the account's permissions.",
          "insufficient_permissions",
        );
      }
      await sshWriteFile(client, "~/.onyx-runner/daemon.js", RUNNER_DAEMON_JS, 0o600);
      await sshWriteFile(client, "~/.onyx-runner/agent-worker.js", RUNNER_WORKER_JS, 0o600);
      await sshWriteFile(client, "~/.onyx-runner/supervisor.js", RUNNER_SUPERVISOR_JS, 0o600);
    }
    // (Re)generate runner.env when needed: new install or missing file.
    const envExists = await sshExec(client, "test -s ~/.onyx-runner/runner.env && echo yes || echo no", 10_000);
    if (envExists.stdout.trim() !== "yes") {
      const port = 41000 + Math.floor(Math.random() * 999);
      const token = crypto.randomBytes(24).toString("hex");
      const home = (
        await sshExec(client, "echo $HOME", 5_000)
      ).stdout.trim();
      const env = runnerEnvFile({ port, token, home: home || "/root", maxJobs: 3 });
      await sshWriteFile(client, "~/.onyx-runner/runner.env", env, 0o600);
    } else {
      await sshExec(client, "chmod 600 ~/.onyx-runner/runner.env", 5_000);
    }
    pass(
      sInstall,
      needsDeploy
        ? `Runner v${RUNNER_ASSETS_VERSION} deployed`
        : `Runner v${RUNNER_ASSETS_VERSION} up to date`,
    );

    // 6 ─ Process supervision + start ------------------------------------------
    const sSup = step("supervision", "Process supervision");
    const supervision = await setupSupervision(client, nodeBin, !!needsDeploy);
    if (!supervision.ok) {
      return fail(result, sSup, supervision.error || "Failed to start the runner", "install_failed");
    }
    pass(sSup, supervision.detail);

    // 7 ─ Health check (through the tunnel — proves the full path) --------------
    const sHealth = step("health", "Runner health check");
    let health: { version: string; uptimeSeconds: number; supervised: boolean } | null = null;
    for (let attempt = 0; attempt < 5 && !health; attempt++) {
      try {
        health = await daemonHealthViaTunnel(config, client);
      } catch {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (!health) {
      return fail(
        result,
        sHealth,
        "The runner was deployed but did not become healthy — check ~/.onyx-runner/supervisor.log on the VPS.",
        "health_failed",
      );
    }
    pass(sHealth, `Runner v${health.version} healthy (supervised: ${health.supervised ? "yes" : "fallback"})`);

    // 8 ─ Background execution --------------------------------------------------
    const sBg = step("background", "Background execution");
    if (health.supervised) {
      pass(sBg, "Available — jobs survive tab closure, refreshes and reboots");
    } else {
      pass(
        sBg,
        "Available (supervisor fallback) — jobs survive tab closure; reboot auto-start could not be configured without systemd",
      );
    }

    const home = (await sshExec(client, "echo $HOME", 5_000)).stdout.trim() || "/root";
    void home;
    const connection: VpsConnectionInfo = {
      connectionId: connectionIdFor(config),
      name: config.name?.trim() || `${config.username}@${maskHost(config.host)}`,
      hostMasked: maskHost(config.host),
      port: config.port || 22,
      username: config.username,
      hostFingerprint: fingerprint,
      os: distro,
      arch,
      runnerStatus: "connected",
      runnerVersion: health.version,
      lastHealthCheck: Date.now(),
      connectedAt: Date.now(),
    };
    result.ok = true;
    result.connection = connection;
    return result;
  } finally {
    // The provisioning connection is short-lived; long-lived access goes
    // through the connection registry's own client.
    try {
      client.end();
    } catch {
      /* already gone */
    }
  }
}

/* ── supervision ladder ──────────────────────────────────────────────────
 * 1. systemd system unit (root, or passwordless sudo)
 * 2. systemd --user unit + lingering
 * 3. nohup supervisor + cron @reboot (the always-works fallback)
 * Returns { ok, detail, supervised } — supervised=true means systemd
 * restarts the runner after crashes AND reboots.                                  */

async function setupSupervision(
  client: import("ssh2").Client,
  nodeBin: string,
  redeployed: boolean,
): Promise<{ ok: boolean; detail?: string; error?: string; supervised?: boolean }> {
  const whoami = (await sshExec(client, "id -u", 5_000)).stdout.trim();
  const isRoot = whoami === "0";
  const home = (await sshExec(client, "echo $HOME", 5_000)).stdout.trim() || "/root";
  const user = (await sshExec(client, "whoami", 5_000)).stdout.trim() || "root";
  const absNode = nodeBin.startsWith("~")
    ? home + nodeBin.slice(1)
    : nodeBin;

  // Stop any existing runner so the new one takes over cleanly.
  await sshExec(
    client,
    "(systemctl stop onyx-runner 2>/dev/null; systemctl --user stop onyx-runner 2>/dev/null; pkill -f 'onyx-runner/supervisor.js' 2>/dev/null; pkill -f 'onyx-runner/daemon.js' 2>/dev/null; true)",
    15_000,
  );
  await sshExec(client, "rm -f ~/.onyx-runner/supervisor.stop; sleep 0.5; true", 5_000);

  const unitBody = runnerSystemdUnit({
    user,
    nodeBin: absNode,
    home,
    supervisedFlag: true,
  });

  // 1 — system systemd -------------------------------------------------------
  const hasSystemctl = (
    await sshExec(client, "command -v systemctl >/dev/null && echo yes || echo no", 5_000)
  ).stdout.trim();
  if (hasSystemctl === "yes") {
    if (isRoot) {
      await sshWriteFile(client, "/etc/systemd/system/onyx-runner.service", unitBody, 0o644);
      const r = await sshExec(
        client,
        "systemctl daemon-reload && systemctl enable --now onyx-runner 2>&1 && sleep 1 && systemctl is-active onyx-runner",
        30_000,
      );
      if (r.code === 0 && r.stdout.includes("active")) {
        return { ok: true, supervised: true, detail: "systemd service enabled (restarts on crash, starts on boot)" };
      }
    } else {
      const sudo = await sshExec(client, "sudo -n true 2>/dev/null && echo yes || echo no", 5_000);
      if (sudo.stdout.trim() === "yes") {
        await sshWriteFile(client, "/tmp/onyx-runner.service", unitBody, 0o644);
        const r = await sshExec(
          client,
          "sudo -n mv /tmp/onyx-runner.service /etc/systemd/system/onyx-runner.service && sudo -n systemctl daemon-reload && sudo -n systemctl enable --now onyx-runner && sleep 1 && sudo -n systemctl is-active onyx-runner",
          30_000,
        );
        if (r.code === 0 && r.stdout.includes("active")) {
          return { ok: true, supervised: true, detail: "systemd service enabled with sudo (restarts on crash, starts on boot)" };
        }
      }
    }
    // 2 — user systemd ---------------------------------------------------------
    const uid = (await sshExec(client, "id -u", 5_000)).stdout.trim();
    const r2 = await sshExec(
      client,
      `set -e
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/onyx-runner.service <<'ONYXUNIT'
${unitBody}
ONYXUNIT
export XDG_RUNTIME_DIR=/run/user/${uid}
systemctl --user daemon-reload
systemctl --user enable onyx-runner 2>&1
loginctl enable-linger ${user} 2>/dev/null || sudo -n loginctl enable-linger ${user} 2>/dev/null || true
systemctl --user restart onyx-runner
sleep 1
systemctl --user is-active onyx-runner`,
      30_000,
    );
    if (r2.code === 0 && r2.stdout.includes("active")) {
      return { ok: true, supervised: true, detail: "user systemd service enabled + lingering" };
    }
  }

  // 3 — nohup supervisor + cron @reboot ----------------------------------------
  await sshExec(client, "rm -f ~/.onyx-runner/supervisor.stop", 5_000);
  const start = await sshExec(
    client,
    `cd ~/.onyx-runner && nohup sh -c '. ./runner.env && exec ${absNode} supervisor.js' >> ~/.onyx-runner/supervisor.log 2>&1 < /dev/null & echo started`,
    10_000,
  );
  if (!start.stdout.includes("started")) {
    return {
      ok: false,
      error: "Failed to start the runner supervisor — see ~/.onyx-runner/supervisor.log on the VPS.",
    };
  }
  // cron @reboot (best-effort autostart after reboot)
  const cronCheck = await sshExec(client, "command -v crontab >/dev/null && echo yes || echo no", 5_000);
  let bootNote = "cron @reboot could not be set";
  if (cronCheck.stdout.trim() === "yes") {
    const cronLine = `@reboot cd ${home}/.onyx-runner && . ./runner.env && nohup ${absNode} supervisor.js >> supervisor.log 2>&1 < /dev/null # onyx-runner`;
    const cronRes = await sshExec(
      client,
      `(crontab -l 2>/dev/null | grep -v 'onyx-runner'; echo ${q(cronLine)}) | crontab - && echo cron-ok`,
      15_000,
    );
    if (cronRes.stdout.includes("cron-ok")) bootNote = "cron @reboot set for boot auto-start";
  }
  return {
    ok: true,
    supervised: false,
    detail: `supervisor started via nohup (crash restart built-in; ${bootNote})`,
  };
}

/** Health-check the daemon THROUGH an SSH tunnel — proves the exact path
 * the backend will use for job dispatch and streaming. */
export async function daemonHealthViaTunnel(
  config: VpsSshConfig,
  client: import("ssh2").Client,
): Promise<{ version: string; uptimeSeconds: number; supervised: boolean } | null> {
  const env = await sshExec(client, "cat ~/.onyx-runner/runner.env 2>/dev/null", 10_000);
  const portM = /^ONYX_RUNNER_PORT=(\d+)$/m.exec(env.stdout);
  const tokenM = /^ONYX_RUNNER_TOKEN=(.+)$/m.exec(env.stdout);
  const portVal = portM?.[1];
  const tokenVal = tokenM?.[1]?.trim();
  if (!portVal || !tokenVal) return null;
  const port = parseInt(portVal, 10);
  const token = tokenVal;
  const tunnel = await openSshTunnel(client, port);
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`http://127.0.0.1:${tunnel.localPort}/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: ctrl.signal,
        cache: "no-store",
      });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        version: string;
        uptimeSeconds: number;
        supervised: boolean;
      };
      return body;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    tunnel.close();
  }
}
