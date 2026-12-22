"use client";

// CLOUD TOOLBOX (Autonomous Cloud Agent PRD Parts 4–6) — "the AI should
// never have to worry about which tool, framework, or infrastructure
// utility it needs."
//
// ONE direct tool (not an umbrella — infrastructure must be findable)
// with four actions:
//
//   · check        — inventory the sandbox: OS, runtimes + versions, the
//                    BROWSER ENGINE (chromium is PREINSTALLED — the engine
//                    never needs downloading; automation FRAMEWORKS like
//                    Playwright/Puppeteer are the AI's to install on top),
//                    network/tunnel/media/db utilities present vs missing.
//   · ensure_tools — install missing utilities on demand from curated
//                    recipes (cloudflared, localtunnel, httpie, jq, yq,
//                    ffmpeg, imagemagick, ripgrep, fd, tmux, htop, socat,
//                    netcat, dnsutils, unzip, db clients, gh, …). Idempotent:
//                    already-present tools are reported as such.
//   · ensure_browser— verify the browser engine + its OS libraries; a
//                    fast-path install when the sandbox image somehow lacks
//                    them. Returns the executable path + the exact
//                    executablePath/env wiring for Playwright & Puppeteer
//                    (frameworks themselves stay AI-installed, per PRD §6).
//   · tunnel       — expose a local port publicly (cloudflared quick tunnel
//                    by default, localtunnel fallback) and return the URL.
//
// Everything executes in the user's E2B sandbox through the same command
// transport run_terminal uses. Installs are best-effort with honest
// per-tool results — no fake success (PRD §12.1).
//
// FALLBACK LADDER (PRD §5.2): tunnel tries cloudflared → localtunnel; a
// failed install reports the real error plus the recipe it tried.

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";

const NO_KEY_ERROR =
  "No E2B sandbox is available. Configure a key in Settings → Config → E2B Sandbox, then retry.";

// ---------------------------------------------------------------------------
// Recipes — idempotent, user-level (no root needed except apt, which the
// E2B image permits; every recipe verifies itself with `command -v`).
// ---------------------------------------------------------------------------

export interface ToolRecipe {
  /** canonical name (the `tools` argument value). */
  name: string;
  /** what the tool is for (surfaced by `check`). */
  purpose: string;
  /** quick presence probe. */
  probe: string;
  /** idempotent install command (empty = probe-only informational entry). */
  install?: string;
  /** true when the install needs root apt (skipped gracefully when apt fails). */
  apt?: boolean;
}

export const TOOL_RECIPES: readonly ToolRecipe[] = [
  // ── Networking / tunnels (PRD Part 4 "Networking") ─────────────────────
  {
    name: "cloudflared",
    purpose: "Public HTTPS tunnel to a local port (trycloudflare quick tunnels) + Cloudflare operations.",
    probe: "cloudflared --version",
    install:
      "curl -sL --max-time 90 https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /home/user/.local/bin/cloudflared && chmod +x /home/user/.local/bin/cloudflared && /home/user/.local/bin/cloudflared --version",
  },
  {
    name: "localtunnel",
    purpose: "Fallback public tunnel (npm lt) when cloudflared is unreachable.",
    probe: "lt --version",
    install: "npm install -g localtunnel 2>&1 | tail -1 && lt --version",
  },
  { name: "socat", purpose: "Bidirectional byte stream relay (port forwarding, pipes).", probe: "socat -V | head -1", install: "sudo apt-get install -y socat 2>/dev/null || apt-get install -y socat", apt: true },
  { name: "netcat", purpose: "TCP/UDP swiss army knife (port checks, simple servers).", probe: "which nc || which netcat", install: "sudo apt-get install -y netcat-openbsd 2>/dev/null || apt-get install -y netcat-openbsd", apt: true },
  { name: "dnsutils", purpose: "DNS lookups (dig, nslookup).", probe: "dig -v", install: "sudo apt-get install -y dnsutils 2>/dev/null || apt-get install -y dnsutils", apt: true },
  { name: "httpie", purpose: "Human-friendly HTTP client (http command).", probe: "http --version", install: "pip install --quiet httpie 2>&1 | tail -1; http --version" },
  { name: "openssh-server", purpose: "SSH server inside the sandbox (sshd for debugging).", probe: "which sshd || ls /usr/sbin/sshd", install: "sudo apt-get install -y openssh-server 2>/dev/null || apt-get install -y openssh-server", apt: true },

  // ── Development (PRD Part 4 "Development") ─────────────────────────────
  { name: "gh", purpose: "GitHub CLI (repos, releases, gists from the terminal).", probe: "gh --version | head -1", install: "curl -fsSL --max-time 60 https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg 2>/dev/null; echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main' | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null; sudo apt-get update -qq && sudo apt-get install -y gh", apt: true },
  { name: "jq", purpose: "JSON processor for the shell.", probe: "jq --version", install: "sudo apt-get install -y jq 2>/dev/null || apt-get install -y jq", apt: true },
  { name: "yq", purpose: "YAML/TOML/XML processor.", probe: "yq --version", install: "pip install --quiet yq 2>&1 | tail -1; yq --version" },
  { name: "ripgrep", purpose: "Fast recursive content search (rg).", probe: "rg --version | head -1", install: "sudo apt-get install -y ripgrep 2>/dev/null || apt-get install -y ripgrep", apt: true },
  { name: "fd-find", purpose: "Fast file finder (fd).", probe: "fd --version || fdfind --version", install: "sudo apt-get install -y fd-find 2>/dev/null || apt-get install -y fd-find", apt: true },
  { name: "tmux", purpose: "Terminal multiplexer (persistent sessions).", probe: "tmux -V", install: "sudo apt-get install -y tmux 2>/dev/null || apt-get install -y tmux", apt: true },
  { name: "htop", purpose: "Interactive process/resource monitor.", probe: "htop --version | head -1", install: "sudo apt-get install -y htop 2>/dev/null || apt-get install -y htop", apt: true },
  { name: "build-essential", purpose: "gcc/g++/make toolchain (native module builds).", probe: "gcc --version | head -1", install: "sudo apt-get install -y build-essential 2>/dev/null || apt-get install -y build-essential", apt: true },
  { name: "cmake", purpose: "Cross-platform build system.", probe: "cmake --version | head -1", install: "sudo apt-get install -y cmake 2>/dev/null || apt-get install -y cmake", apt: true },

  // ── Media (PRD Part 4 "Media") ────────────────────────────────────────
  { name: "ffmpeg", purpose: "Audio/video conversion, extraction, processing.", probe: "ffmpeg -version | head -1", install: "sudo apt-get install -y ffmpeg 2>/dev/null || apt-get install -y ffmpeg", apt: true },
  { name: "imagemagick", purpose: "Image conversion/manipulation (convert/magick).", probe: "convert -version | head -1 || magick -version | head -1", install: "sudo apt-get install -y imagemagick 2>/dev/null || apt-get install -y imagemagick", apt: true },

  // ── Database clients (PRD Part 4 — "install only what the project needs") ──
  { name: "sqlite3", purpose: "SQLite client (file-backed DB, zero setup).", probe: "sqlite3 --version", install: "sudo apt-get install -y sqlite3 2>/dev/null || apt-get install -y sqlite3", apt: true },
  { name: "postgresql-client", purpose: "psql client for Postgres servers.", probe: "psql --version", install: "sudo apt-get install -y postgresql-client 2>/dev/null || apt-get install -y postgresql-client", apt: true },
  { name: "redis-tools", purpose: "redis-cli client for Redis servers.", probe: "redis-cli --version", install: "sudo apt-get install -y redis-tools 2>/dev/null || apt-get install -y redis-tools", apt: true },
  { name: "mongodb-mongosh", purpose: "mongosh client for MongoDB servers.", probe: "mongosh --version", install: "curl -sL --max-time 120 https://downloads.mongodb.com/compass/mongosh-2.3.8-linux-x64.tgz | tar xz -C /home/user/.local/bin --strip-components=2 --wildcards '*/bin/mongosh' && mongosh --version" },
  { name: "mysql-client", purpose: "mysql client for MySQL/MariaDB servers.", probe: "mysql --version", install: "sudo apt-get install -y default-mysql-client 2>/dev/null || apt-get install -y default-mysql-client", apt: true },
];

const RECIPE_MAP = new Map(TOOL_RECIPES.map((r) => [r.name, r]));

/** The presence probes the `check` action runs in ONE batch. */
const CHECK_PROBES = [
  ...TOOL_RECIPES.map((r) => r.probe),
  // Runtimes + versions (always interesting).
  "node --version 2>/dev/null || echo missing",
  "npm --version 2>/dev/null || echo missing",
  "python3 --version 2>/dev/null || echo missing",
  "pip3 --version 2>/dev/null || echo missing",
  "git --version 2>/dev/null || echo missing",
  "go version 2>/dev/null || echo missing",
  "cargo --version 2>/dev/null || echo missing",
  "php --version 2>/dev/null | head -1 || echo missing",
  "java -version 2>&1 | head -1 || echo missing",
  // Browser engine probes (PREINSTALLED per PRD §6).
  "chromium --version 2>/dev/null || chromium-browser --version 2>/dev/null || google-chrome --version 2>/dev/null || echo missing",
  "ls /usr/bin/chromium* /usr/local/bin/chromium* /opt/google/chrome/chrome 2>/dev/null | head -5 || true",
  // System.
  "cat /etc/os-release 2>/dev/null | head -2",
  "nproc && free -m | head -2",
].map((c) => `echo "---PROBE---"; (${c}) 2>&1 | head -3`);

const BROWSER_GUIDE =
  "Browser engine wiring: Playwright → const { chromium } = require('playwright'); chromium.launch({ executablePath: '<path>', args: ['--no-sandbox'] }) or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=<path>; Puppeteer → puppeteer.launch({ executablePath: '<path>', args: ['--no-sandbox'] }). Chromium headless-shell already includes headless support. Install the FRAMEWORK yourself when needed (npm i playwright / puppeteer) — the ENGINE is preinstalled, the framework is yours to choose (PRD §6).";

// ---------------------------------------------------------------------------
// Shell helper over the same transport run_terminal uses.
// ---------------------------------------------------------------------------

interface ShResult {
  stdout: string;
  stderr: string;
  exit: number;
}

async function sh(
  client: NonNullable<Awaited<ReturnType<typeof chatSandboxForCtx>>>["client"],
  command: string,
  timeoutSec = 60,
): Promise<ShResult> {
  let stdout = "";
  let stderr = "";
  let exit = 0;
  for await (const chunk of client.runCommandStream(command, {
    cwd: "/home/user",
    timeout: timeoutSec,
  })) {
    if (chunk.type === "stdout" && chunk.data) stdout += chunk.data;
    else if (chunk.type === "stderr" && chunk.data) stderr += chunk.data;
    else if (chunk.type === "result") exit = chunk.exit_code ?? 0;
  }
  return { stdout: stdout.slice(0, 32_000), stderr: stderr.slice(0, 8_000), exit };
}

function firstLine(s: string): string {
  return (s || "").split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
}

// ---------------------------------------------------------------------------
// The tool.
// ---------------------------------------------------------------------------

registerTool(
  "cloud_toolbox",
  `Cloud environment toolbox — ONE tool, ONE \`action\` parameter. The sandbox is a full Linux dev environment; use this so you never have to GUESS what's installed or hand-roll installs:
- "check" — inventory the environment: OS, runtimes + versions (node/python/git/go/rust/php/java), BROWSER ENGINE (preinstalled chromium — frameworks like Playwright/Puppeteer are installed by you on top), and which network/media/db utilities are present or missing.
- "ensure_tools" (tools: string[]) — install missing utilities from curated recipes, idempotently: cloudflared, localtunnel, socat, netcat, dnsutils, httpie, openssh-server, gh, jq, yq, ripgrep, fd-find, tmux, htop, build-essential, cmake, ffmpeg, imagemagick, sqlite3, postgresql-client, redis-tools, mongodb-mongosh, mysql-client. Honest per-tool results; already-installed tools are reported as present.
- "ensure_browser" — verify the preinstalled browser engine (+ OS libs), fast-path install if the image somehow lacks it, and return the executable path + exact Playwright/Puppeteer wiring. The ENGINE is preinstalled; the FRAMEWORK is yours to install (npm i playwright / puppeteer) — never re-download an engine.
- "tunnel" (port, host?) — expose a local port PUBLICLY and return the https URL (cloudflared quick tunnel; localtunnel fallback; auto-installs the tunnel tool when missing). Use it to let the user open a running app from anywhere.`,
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["check", "ensure_tools", "ensure_browser", "tunnel"],
        description: "Which toolbox operation to perform.",
      },
      tools: {
        type: "array",
        items: { type: "string" },
        description: 'For "ensure_tools": the utility names to ensure (from the recipe list — unknown names return the full catalog).',
      },
      port: { type: "number", description: 'For "tunnel": the local port to expose.' },
      host: { type: "string", description: 'For "tunnel": the local host the port lives on (default 127.0.0.1).' },
    },
    required: ["action"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const action = String(args.action ?? "");
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) return { error: NO_KEY_ERROR, exit_code: -1 };
    const client = sbx.client;

    // ── action: check ─────────────────────────────────────────────────────
    if (action === "check") {
      const r = await sh(client, CHECK_PROBES.join("\n"), 90);
      const sections = r.stdout.split("---PROBE---").map((s) => s.trim()).filter(Boolean);
      const probeResults = sections.map((s) => firstLine(s));
      // Map probes back to names: recipes first, then the fixed extras.
      const extrasStart = TOOL_RECIPES.length;
      const extras = ["node", "npm", "python3", "pip3", "git", "go", "cargo", "php", "java"];
      const browserProbe = probeResults[extrasStart + extras.length] ?? "";
      const sysOs = (sections[extrasStart + extras.length + 1] ?? "").split("\n")[0] ?? "";
      const present: Record<string, string> = {};
      const missing: string[] = [];
      TOOL_RECIPES.forEach((rec, i) => {
        const line = probeResults[i] ?? "";
        if (!line || /^missing|^not found|^$/i.test(line)) missing.push(rec.name);
        else present[rec.name] = line;
      });
      const runtimes: Record<string, string> = {};
      extras.forEach((name, i) => {
        const line = probeResults[extrasStart + i] ?? "";
        runtimes[name] = !line || /missing/i.test(line) ? "missing" : line;
      });
      const browserMissing = !browserProbe || /missing/i.test(browserProbe);
      return {
        success: true,
        environment: {
          os: sysOs || (firstLine(r.stderr) || "linux (unknown release)"),
          cpu_ram: (probeResults[extrasStart + extras.length + 2] ?? "").replace(/\n/g, " · ") || "n/a",
        },
        runtimes,
        browser_engine: browserMissing
          ? { present: false, note: "Not detected by probe — run action 'ensure_browser' to fix before browser work." }
          : { present: true, version: browserProbe, note: "PREINSTALLED engine. Frameworks (Playwright/Puppeteer/browser-use) are installed by you on demand: npm i playwright / npm i puppeteer." },
        utilities: { present, missing },
        tip: missing.length > 0 ? `Missing: ${missing.join(", ")} — install with action 'ensure_tools'.` : "All catalog utilities present.",
      };
    }

    // ── action: ensure_tools ──────────────────────────────────────────────
    if (action === "ensure_tools") {
      const requested = Array.isArray(args.tools) ? args.tools.map(String) : [];
      if (requested.length === 0) {
        return {
          error: "Pass tools: [...] — the utilities to ensure.",
          catalog: TOOL_RECIPES.map((r) => `${r.name} — ${r.purpose}`),
        };
      }
      const unknown = requested.filter((t) => !RECIPE_MAP.has(t));
      const results: Array<{ tool: string; status: "present" | "installed" | "failed"; detail?: string }> = [];
      for (const name of requested) {
        const rec = RECIPE_MAP.get(name);
        if (!rec) continue; // reported via `unknown` below
        const probe = await sh(client, rec.probe, 20);
        if (probe.exit === 0 && probe.stdout.trim()) {
          results.push({ tool: name, status: "present", detail: firstLine(probe.stdout) });
          continue;
        }
        if (!rec.install) {
          results.push({ tool: name, status: "failed", detail: "No recipe — install manually." });
          continue;
        }
        const inst = await sh(client, rec.install, rec.apt ? 240 : 180);
        const verify = await sh(client, rec.probe, 20);
        if (verify.exit === 0 && verify.stdout.trim()) {
          results.push({ tool: name, status: "installed", detail: firstLine(verify.stdout) });
        } else {
          results.push({
            tool: name,
            status: "failed",
            detail: firstLine(inst.stderr) || firstLine(inst.stdout) || `exit ${inst.exit}`,
          });
        }
      }
      return {
        success: results.every((r) => r.status !== "failed"),
        results,
        ...(unknown.length > 0
          ? { unknown_tools: unknown, hint: "Known names are in the catalog returned when tools is empty." }
          : {}),
      };
    }

    // ── action: ensure_browser ─────────────────────────────────────────────
    if (action === "ensure_browser") {
      // 1. Engine present?
      const probe = await sh(
        client,
        "for c in chromium chromium-browser google-chrome google-chrome-stable headless_shell; do command -v $c 2>/dev/null && $c --version 2>/dev/null | head -1 && break; done; ls /usr/bin/chromium /usr/local/bin/chromium 2>/dev/null | head -1",
        30,
      );
      let enginePath = firstLine(probe.stdout);
      if (enginePath) {
        const version = (probe.stdout.split("\n").map((l) => l.trim()).filter((l) => /[0-9]+\./.test(l) && !l.startsWith("/"))[0]) ?? "";
        return {
          success: true,
          engine: { present: true, path: enginePath, version },
          guide: BROWSER_GUIDE.replace("<path>", enginePath),
          note: "Engine ready — install only the FRAMEWORK you want (npm i playwright / puppeteer).",
        };
      }
      // 2. Fast-path install (chromium + the OS libs Playwright documents).
      const install = await sh(
        client,
        "(sudo apt-get update -qq 2>/dev/null || apt-get update -qq) && (sudo apt-get install -y chromium 2>/dev/null || apt-get install -y chromium || sudo apt-get install -y chromium-browser) && for c in chromium chromium-browser; do command -v $c 2>/dev/null && break; done",
        300,
      );
      enginePath = install.stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/"))[0] ?? "";
      if (enginePath) {
        return {
          success: true,
          engine: { present: true, path: enginePath, installed_now: true },
          guide: BROWSER_GUIDE.replace("<path>", enginePath),
        };
      }
      return {
        success: false,
        error: "Browser engine not present and the fast-path install failed.",
        detail: firstLine(install.stderr) || firstLine(install.stdout) || `exit ${install.exit}`,
        fallback:
          "Use npx playwright install --with-deps chromium (downloads a full engine — slower but self-contained), or read /home/user/skills/cloak-browser/SKILL.md for the stealth-browser path.",
      };
    }

    // ── action: tunnel ────────────────────────────────────────────────────
    if (action === "tunnel") {
      const port = Math.floor(Number(args.port ?? 0));
      if (!port || port < 1 || port > 65535) return { error: "Pass port: the local port to expose (e.g. 3000)." };
      const host = String(args.host ?? "127.0.0.1");
      // Ensure cloudflared (probe → install if needed).
      const probe = await sh(client, "command -v cloudflared && cloudflared --version", 20);
      if (probe.exit !== 0) {
        const ensure = await sh(client, RECIPE_MAP.get("cloudflared")!.install!, 180);
        const reprobe = await sh(client, "command -v cloudflared", 20);
        if (reprobe.exit !== 0) {
          // FALLBACK (PRD §5.2): localtunnel.
          const ltEnsure = await sh(client, RECIPE_MAP.get("localtunnel")!.install!, 180);
          const ltOk = await sh(client, "command -v lt", 20);
          if (ltOk.exit === 0) {
            const bg = await client.bgExec(`lt --port ${port}`, { cwd: "/home/user" });
            await new Promise((r) => setTimeout(r, 6000));
            const log = await sh(client, `tail -n 20 ${JSON.stringify(bg.logPath)}`, 20);
            const url = /https?:\/\/[a-z0-9-]+\.loca\.lt/i.exec(log.stdout)?.[0];
            if (url) return { success: true, url, provider: "localtunnel", log_path: bg.logPath };
          }
          return {
            success: false,
            error: "No tunnel utility could be installed (cloudflared + localtunnel both failed).",
            detail: firstLine(ensure.stderr) || firstLine(ltEnsure.stderr) || "network egress may be blocked",
          };
        }
      }
      // Launch the quick tunnel in the background and scrape the URL.
      const bg = await client.bgExec(
        `cloudflared tunnel --no-autoupdate --url http://${host}:${port}`,
        { cwd: "/home/user" },
      );
      let url: string | undefined;
      for (let i = 0; i < 6 && !url; i++) {
        await new Promise((r) => setTimeout(r, 2500));
        const log = await sh(client, `tail -n 30 ${JSON.stringify(bg.logPath)}`, 20);
        url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(log.stdout)?.[0];
      }
      if (!url) {
        return {
          success: false,
          error: "The tunnel started but no URL appeared in its log yet.",
          log_path: bg.logPath,
          fix: `Poll again in a few seconds with run_terminal: tail -n 30 ${bg.logPath}`,
        };
      }
      return {
        success: true,
        url,
        provider: "cloudflared",
        target: `${host}:${port}`,
        log_path: bg.logPath,
        note: "The public URL stays live while the sandbox runs. Verify it from an independent request before claiming it works.",
      };
    }

    return { error: `Unknown action '${action}' — use check | ensure_tools | ensure_browser | tunnel.` };
  },
  false,
  "exec",
);
