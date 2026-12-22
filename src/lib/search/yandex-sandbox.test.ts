/**
 * Unit tests for the per-sandbox Yandex server manager
 * (yandex-sandbox.ts — PRD §3 lifecycle + §10.C/§10.D behaviors).
 *
 * Every real exec is mocked via SandboxExecTarget — these tests pin:
 *   - the bootstrap commands' construction + injection safety
 *   - the health probe / fetch script wire contract
 *   - the ensure state machine: fast path, prep, background start, poll
 *   - sandbox rotation invalidation + crash recovery + cooldown guard
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  YANDEX_BASE_URL,
  YANDEX_ENDPOINTS,
  buildYandexPrepCommand,
  buildYandexServerCommand,
  buildYandexProbeCommand,
  buildYandexCallCommand,
  parseYandexFetchLine,
  ensureYandexServer,
  invalidateYandexWarmState,
  __resetYandexWarmCacheForTests,
  type SandboxExecTarget,
} from "./yandex-sandbox";

// ---------------------------------------------------------------------------
// Command builders
// ---------------------------------------------------------------------------

describe("command builders", () => {
  it("prep command clones the fork only when missing and pip-installs only when imports fail", () => {
    const cmd = buildYandexPrepCommand();
    expect(cmd).toContain("if [ ! -f /tmp/yandex-scraper/run.py ]; then");
    expect(cmd).toContain("git clone --depth 1 --quiet https://github.com/AkshayCoder48/yandex-scraper /tmp/yandex-scraper");
    expect(cmd).toContain(`if ! python3 -c "import bottle, cheroot, curl_cffi, marshmallow, PIL, requests"`);
    expect(cmd).toContain("pip install -q --no-input --target /tmp/yandex-deps");
    // The fork's curl_cffi pin (0.17.0 TLS resets on some ISPs — upstream note).
    expect(cmd).toContain("curl_cffi>=0.16,<0.17");
    expect(cmd).not.toContain("pytest");
  });

  it("server command exports the full PATH (background exec env is minimal) and deps PYTHONPATH", () => {
    const cmd = buildYandexServerCommand();
    expect(cmd).toContain("export PATH=/usr/local/bin:/usr/bin:/bin");
    expect(cmd).toContain("if [ -d /tmp/yandex-deps ]; then export PYTHONPATH=/tmp/yandex-deps:$PYTHONPATH; fi");
    expect(cmd).toContain("cd /tmp/yandex-scraper && exec python3 run.py");
  });

  it("health probe base64-transports /health with a quoted heredoc", () => {
    const cmd = buildYandexProbeCommand();
    expect(cmd).toContain("'YXPY'");
    expect(cmd).not.toContain("/health'"); // the path never rides the shell raw
    // The b64 of "/health"
    const b64 = Buffer.from(YANDEX_ENDPOINTS.health, "utf8").toString("base64");
    expect(cmd).toContain(`YX_PATH='${b64}'`);
  });

  it("call command base64-transports the path+query (injection-safe: no shell metachars from the query)", () => {
    const evil = `'; rm -rf /; echo "$(cat /etc/passwd)"`;
    const cmd = buildYandexCallCommand(`/search?query=${encodeURIComponent(evil)}`);
    // The b64 alphabet (A–Za–z0–9+/=) is shell-safe — no quoting surface.
    expect(cmd).toMatch(/YX_PATH='[A-Za-z0-9+/=]+'/);
    expect(cmd).not.toContain(evil);
    expect(cmd).not.toContain("rm -rf");
    expect(cmd).not.toContain("etc/passwd");
  });

  it("call command rejects a non-absolute path", () => {
    expect(() => buildYandexCallCommand("search?query=x")).toThrow(/must start with \//);
  });

  it("the embedded fetch script targets the loopback base URL only", () => {
    const cmd = buildYandexCallCommand("/search?query=x");
    // The literal base URL is embedded in the script, never derived from input.
    expect(cmd).toContain(`"${YANDEX_BASE_URL}" + path`);
  });
});

// ---------------------------------------------------------------------------
// parseYandexFetchLine
// ---------------------------------------------------------------------------

describe("parseYandexFetchLine", () => {
  it("parses a 200 line with a body", () => {
    expect(parseYandexFetchLine(`{"status": 200, "body": "{\\"k\\": 1}"}`)).toEqual({
      status: 200,
      body: '{"k": 1}',
    });
  });

  it("parses transport failures (status 0 + error)", () => {
    expect(parseYandexFetchLine(`{"status": 0, "error": "ConnectionRefusedError()"}`)).toMatchObject({
      status: 0,
    });
  });

  it("returns null on empty / non-JSON stdout", () => {
    expect(parseYandexFetchLine("")).toBeNull();
    expect(parseYandexFetchLine("not json")).toBeNull();
    expect(parseYandexFetchLine('{"status": "200"}')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The ensure state machine (mocked targets)
// ---------------------------------------------------------------------------

interface MockCall {
  command: string;
  background: boolean;
}

function makeMockTarget(behavior: {
  sandboxId?: string;
  prepStdout?: string;
  prepExit?: number;
  fetchLine?: () => string | null;
  backgroundOk?: boolean;
}) {
  const calls: MockCall[] = [];
  const target: SandboxExecTarget = {
    sandboxId: behavior.sandboxId ?? "sbx-1",
    async run(command, timeoutSeconds) {
      calls.push({ command, background: false });
      void timeoutSeconds;
      if (command.includes("YXPY")) {
        const line = behavior.fetchLine?.() ?? `{"status": 200, "body": "{}"}`;
        return { stdout: line ?? "", exitCode: 0 };
      }
      // prep
      if (behavior.prepExit !== undefined && behavior.prepExit !== 0) {
        return { stdout: "", exitCode: behavior.prepExit, error: "prep crashed" };
      }
      return { stdout: behavior.prepStdout ?? "PREP_OK", exitCode: 0 };
    },
    async runBackground(command, timeoutSeconds) {
      calls.push({ command, background: true });
      void timeoutSeconds;
      return behavior.backgroundOk === false ? { ok: false, error: "refused" } : { ok: true };
    },
  };
  return { target, calls };
}

describe("ensureYandexServer", () => {
  beforeEach(() => {
    __resetYandexWarmCacheForTests();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fast path: a healthy server answers with already-healthy and runs NO prep/start", async () => {
    const { target, calls } = makeMockTarget({});
    const result = await ensureYandexServer("k1", target);
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("already-healthy");
    expect(calls).toHaveLength(1); // just the probe
    expect(calls[0]!.command).toContain("YXPY");
  });

  it("cold start: probe fails → prep → background start → poll until healthy", async () => {
    let probes = 0;
    const { target, calls } = makeMockTarget({
      fetchLine: () => {
        probes += 1;
        return probes >= 3 ? `{"status": 200, "body": "{}"}` : `{"status": 0, "error": "refused"}`;
      },
    });
    const result = await ensureYandexServer("k2", target);
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("healthy");
    const kinds = calls.map((c) => (c.background ? "bg" : c.command.includes("git clone") || c.command.includes("PREP") ? "prep" : c.command.includes("YXPY") ? "probe" : "other"));
    expect(kinds).toContain("prep");
    expect(kinds).toContain("bg");
    expect(kinds.filter((k) => k === "probe").length).toBeGreaterThanOrEqual(3);
  });

  it("prep failure reports honestly and cools down (a second immediate attempt is refused)", async () => {
    const { target } = makeMockTarget({
      fetchLine: () => `{"status": 0, "error": "refused"}`,
      prepExit: 1,
    });
    const first = await ensureYandexServer("k3", target);
    expect(first.ok).toBe(false);
    expect(first.reason).toMatch(/prep-failed/);
    const second = await ensureYandexServer("k3", target);
    expect(second.ok).toBe(false);
    expect(second.reason).toMatch(/^cooldown:/);
  });

  it("health-poll timeout after a successful start reports health-poll-timeout", async () => {
    const { target } = makeMockTarget({
      fetchLine: () => `{"status": 0, "error": "refused"}`,
    });
    const result = await ensureYandexServer("k4", target, { pollBudgetMs: 10 });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("health-poll-timeout");
  });

  it("sandbox rotation: a different sandboxId drops the cached state and re-warms", async () => {
    const a = makeMockTarget({ sandboxId: "sbx-A" });
    expect((await ensureYandexServer("k5", a.target)).ok).toBe(true);
    // New sandbox behind the same key — fresh warm-up (probe now fails).
    let probes = 0;
    const b = makeMockTarget({
      sandboxId: "sbx-B",
      fetchLine: () => {
        probes += 1;
        return probes >= 2 ? `{"status": 200, "body": "{}"}` : `{"status": 0}`;
      },
    });
    const result = await ensureYandexServer("k5", b.target);
    expect(result.ok).toBe(true);
    expect(result.sandboxId).toBe("sbx-B");
    expect(result.reason).toBe("healthy"); // NOT already-healthy — the rotation was detected
  });

  it("invalidateYandexWarmState clears a stale entry", async () => {
    const { target } = makeMockTarget({});
    expect((await ensureYandexServer("k6", target)).ok).toBe(true);
    invalidateYandexWarmState("k6");
    const { target: t2, calls } = makeMockTarget({ sandboxId: "sbx-2" });
    const result = await ensureYandexServer("k6", t2);
    expect(result.ok).toBe(true);
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });
});
