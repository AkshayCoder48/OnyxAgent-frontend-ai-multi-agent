// @vitest-environment jsdom
/**
 * E2B CLOUD RUNNER LANE — the third runner provider ("E2B as a Persistent
 * Cloud Runner" PRD) — the provider mapping, the per-lane stream bridge and
 * the dispatch wiring:
 *
 *   · runner-provider mapping: the settings mode ↔ provider ↔ server-lane
 *     conversions, and the run-config stamp as the single source of truth
 *     for a run's lane (a stamp written at dispatch survives mode switches,
 *     reloads and reattach);
 *   · openExecEventStream lane "e2b": targets the E2B-DIRECT bridge
 *     (/api/e2b/sandbox) with the REAL E2B key on the x-e2b-key header
 *     (never the CLOUDFLARE_CONNECTED workspace sentinel, never in the
 *     URL), NO worker context headers, and the IDENTICAL cursor/replay/
 *     terminal semantics as the default lane;
 *   · the default lane stays byte-identical (workspace bridge + worker
 *     headers, no x-e2b-key);
 *   · source pins: startDetachedRun stamps runner_provider + swaps the
 *     client per lane; adopt/stop/poll resolve the lane from the row's
 *     run_config; use-chat gates the e2b mode HONESTLY (a missing key
 *     fails the turn — never a silent in-browser fallback).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  executionModeToProvider,
  isE2BRunnerConfig,
  laneForProvider,
  laneFromRunConfig,
  providerToExecutionMode,
} from "@/lib/agent/runner-provider";
import { chatE2BClient, openExecEventStream } from "@/lib/agent/detached-run";

const SOURCE = readFileSync(resolve(process.cwd(), "src/lib/agent/detached-run.ts"), "utf8");
const USE_CHAT_SOURCE = readFileSync(resolve(process.cwd(), "src/hooks/use-chat.ts"), "utf8");

// ── module mocks (hoisted) ─────────────────────────────────────────────────
// The REAL E2B key lane: vault key resolution for the direct bridge.
vi.mock("@/lib/e2b/env-key", () => ({
  getEffectiveE2BKey: async () => "real_e2b_key_123",
}));
// The workspace lane: the Cloudflare sentinel (must NEVER reach the e2b
// bridge) + a worker context that must NEVER be attached on the e2b lane.
vi.mock("@/lib/workspace/env-key", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace/env-key")>();
  return {
    ...actual,
    getEffectiveE2BKey: async () => "CLOUDFLARE_CONNECTED",
    getVaultWorkerContext: async () => ({
      workerUrl: "https://worker.example",
      workerAuthSecret: "worker-secret",
    }),
  };
});
// Both runner-lane clients (only their constructors/identity matter here).
const directInstances: unknown[] = [];
vi.mock("@/lib/e2b/client", () => ({
  getE2BClient: vi.fn((...args: unknown[]) => {
    const inst = { __direct: true, args, execList: async () => ({ executions: [] }) };
    directInstances.push(inst);
    return inst;
  }),
}));
const workspaceInstances: unknown[] = [];
vi.mock("@/lib/workspace/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace/client")>();
  return {
    ...actual,
    getE2BClient: vi.fn((...args: unknown[]) => {
      const inst = { __workspace: true, args };
      workspaceInstances.push(inst);
      return inst;
    }),
  };
});

// ── runner-provider mapping (pure) ─────────────────────────────────────────

describe("runner-provider — mode/provider/lane mapping", () => {
  it("maps every settings mode to its provider and back", () => {
    expect(executionModeToProvider("existing")).toBe("cloudflare");
    expect(executionModeToProvider("oar")).toBe("oar");
    expect(executionModeToProvider("e2b")).toBe("e2b");
    expect(providerToExecutionMode("cloudflare")).toBe("existing");
    expect(providerToExecutionMode("oar")).toBe("oar");
    expect(providerToExecutionMode("e2b")).toBe("e2b");
  });

  it("maps providers onto their server lanes (OAR carries its own event source)", () => {
    expect(laneForProvider("e2b")).toBe("e2b");
    expect(laneForProvider("cloudflare")).toBe("workspace");
    expect(laneForProvider("oar")).toBe("workspace");
  });

  it("derives the lane from the run-config stamp — the per-execution truth", () => {
    expect(laneFromRunConfig({ runner_provider: "e2b" })).toBe("e2b");
    expect(laneFromRunConfig({ runner_provider: "cloudflare" })).toBe("workspace");
    // Legacy rows (written before the stamp existed) — the long-standing
    // default, never a crash.
    expect(laneFromRunConfig({ exec_id: "x_1" })).toBe("workspace");
    expect(laneFromRunConfig(null)).toBe("workspace");
    expect(laneFromRunConfig(undefined)).toBe("workspace");
    // OAR rows are identified by oar_job_id — NOT the e2b lane.
    expect(laneFromRunConfig({ oar_job_id: "job_1" })).toBe("workspace");
    // Corrupt values fall back — never break dispatch.
    expect(laneFromRunConfig({ runner_provider: 42 })).toBe("workspace");
    expect(laneFromRunConfig({ runner_provider: "e2b " })).toBe("workspace");
    expect(isE2BRunnerConfig({ runner_provider: "e2b" })).toBe(true);
    expect(isE2BRunnerConfig({ runner_provider: "cloudflare" })).toBe(false);
  });
});

// ── chatE2BClient — lane-aware client resolution ──────────────────────────

describe("chatE2BClient — lane-aware client resolution", () => {
  it("lane e2b builds the E2B-DIRECT client with the REAL key", async () => {
    const client = await chatE2BClient("u1", "c1", "e2b");
    expect(client).toBeInstanceOf(Object);
    expect(directInstances.length).toBeGreaterThanOrEqual(1);
    const last = directInstances.at(-1) as { __direct: boolean; args: unknown[] };
    expect(last.__direct).toBe(true);
    // (realKey, conversationId, "shared")
    expect(last.args[0]).toBe("real_e2b_key_123");
    expect(last.args[1]).toBe("c1");
    expect(last.args[2]).toBe("shared");
  });

  it("the default lane keeps the workspace client", async () => {
    const client = await chatE2BClient("u1", "c1");
    expect(client).toBeInstanceOf(Object);
    const last = workspaceInstances.at(-1) as { __workspace: boolean; args: unknown[] };
    expect(last.__workspace).toBe(true);
    // The workspace lane passes the Cloudflare sentinel — its bridge
    // resolves the Worker context from it.
    expect(last.args[0]).toBe("CLOUDFLARE_CONNECTED");
  });
});

// ── openExecEventStream — the e2b-lane SSE bridge ─────────────────────────

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= frames.length) {
        controller.close();
        return;
      }
      controller.enqueue(enc.encode(frames[i]));
      i++;
    },
  });
}

describe("openExecEventStream — lane \"e2b\" (the E2B-direct bridge)", () => {
  type Call = { url: string; headers: Record<string, string> };
  let calls: Call[];
  let replies: Array<BodyInit | null>;

  beforeEach(() => {
    calls = [];
    replies = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
        const body = replies.shift() ?? null;
        return new Response(body, { status: body ? 200 : 500 });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("targets /api/e2b/sandbox with the REAL key on the x-e2b-key header — never the sentinel, never in the URL, no worker headers", async () => {
    const events: Array<{ i?: number; type?: string }> = [];
    replies.push(
      sseStream([
        "id: 1\nevent: agent\ndata: " + JSON.stringify({ i: 1, type: "run.started", data: {} }) + "\n\n",
        "event: done\ndata: " + JSON.stringify({ status: "completed" }) + "\n\n",
      ]),
    );
    const close = openExecEventStream(
      { userId: "u", conversationId: "c1" },
      "run_1",
      "x_1",
      (ev) => events.push(ev as { i?: number; type?: string }),
      { lane: "e2b" },
    );
    await new Promise((r) => setTimeout(r, 120));
    close();
    expect(events.map((e) => e.i)).toEqual([1]);
    expect(calls.length).toBe(1);
    const url = calls[0]!.url;
    expect(url.startsWith("/api/e2b/sandbox?")).toBe(true);
    expect(url).toContain("exec=x_1");
    expect(url).toContain("stream=1");
    // The REAL E2B key — never the Cloudflare sentinel.
    expect(calls[0]?.headers["x-e2b-key"]).toBe("real_e2b_key_123");
    // No key material in the URL (server access logs).
    expect(url).not.toContain("real_e2b_key_123");
    expect(url).not.toContain("CLOUDFLARE_CONNECTED");
    // No Worker context applies on the direct bridge.
    expect(calls[0]?.headers["x-onyx-worker-url"]).toBeUndefined();
    expect(calls[0]?.headers["x-onyx-worker-secret"]).toBeUndefined();
  });

  it("replays strictly after the cursor on a noSandbox reopen (identical replay semantics)", async () => {
    vi.useFakeTimers();
    try {
      const events: number[] = [];
      replies.push(
        sseStream([
          "id: 4\nevent: agent\ndata: " + JSON.stringify({ i: 4, type: "response.delta", data: {} }) + "\n\n",
          "event: done\ndata: " + JSON.stringify({ noSandbox: true }) + "\n\n",
        ]),
      );
      replies.push(
        sseStream(["event: done\ndata: " + JSON.stringify({ status: "completed" }) + "\n\n"]),
      );
      const close = openExecEventStream(
        { userId: "u", conversationId: "c1" },
        "run_1",
        "x_1",
        (ev) => events.push((ev as { i: number }).i),
        { lane: "e2b" },
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(events).toEqual([4]);
      expect(calls.length).toBe(1);
      await vi.advanceTimersByTimeAsync(1600);
      expect(calls.length).toBe(2);
      expect(calls[1]?.url.startsWith("/api/e2b/sandbox?")).toBe(true);
      expect(calls[1]?.url).toContain("after=4");
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls.length).toBe(2); // terminal — no further reopens
      close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the default lane is unchanged: /api/sandbox + worker headers + no x-e2b-key", async () => {
    replies.push(
      sseStream(["event: done\ndata: " + JSON.stringify({ status: "completed" }) + "\n\n"]),
    );
    const close = openExecEventStream(
      { userId: "u", conversationId: "c1" },
      "run_1",
      "x_1",
      () => undefined,
    );
    await new Promise((r) => setTimeout(r, 120));
    close();
    expect(calls.length).toBe(1);
    expect(calls[0]?.url.startsWith("/api/sandbox?")).toBe(true);
    expect(calls[0]?.headers["x-onyx-worker-url"]).toBe("https://worker.example");
    expect(calls[0]?.headers["x-onyx-worker-secret"]).toBe("worker-secret");
    expect(calls[0]?.headers["x-e2b-key"]).toBeUndefined();
  });
});

// ── source pins — the dispatch wiring ──────────────────────────────────────

describe("source pins — the E2B runner wiring", () => {
  it("startDetachedRun stamps the runner provider and swaps the client per lane", () => {
    // The stamp (written at dispatch — read back by adopt/stop/reattach).
    expect(SOURCE).toContain('runner_provider: input.runner ?? "cloudflare"');
    // The honest per-lane key gate.
    expect(SOURCE).toContain(
      'passedKey === CLOUDFLARE_CONNECTED_SENTINEL',
    );
    expect(SOURCE).toContain("E2B Cloud Runner needs an E2B API key");
    // The direct client swap.
    expect(SOURCE).toContain(
      "getDirectE2BClient(laneKey, input.conversationId, \"shared\")",
    );
  });

  it("the run config carries the stamp (one config contract, three lanes)", () => {
    expect(SOURCE).toContain("runner_provider?: string;");
  });

  it("adopt/stop/poll resolve the lane from the row's run_config stamp", () => {
    expect(SOURCE).toContain("const lane = laneFromRunConfig(row.run_config);");
    expect(SOURCE).toContain(
      "const lane = laneFromRunConfig(currentRow?.run_config);",
    );
    expect(SOURCE).toContain("laneFromRunConfig(row?.run_config)");
    expect(SOURCE).toContain("onEventForward,\n            { lane },");
  });

  it("use-chat: the e2b mode fails HONESTLY with no key — never a silent in-browser fallback", () => {
    expect(USE_CHAT_SOURCE).toContain('execMode === "e2b"');
    expect(USE_CHAT_SOURCE).toContain(
      "E2B Cloud Runner is selected but no E2B API key is available",
    );
    // The runner-selected detached gate (no workspace key still dispatches
    // to the selected runner's own gate).
    expect(USE_CHAT_SOURCE).toContain('selectedMode === "oar" || selectedMode === "e2b"');
    // The dispatch stamp.
    expect(USE_CHAT_SOURCE).toContain(
      'runner: execMode === "e2b" ? "e2b" : "cloudflare"',
    );
  });

  it("settings: the execution mode union includes the e2b lane", () => {
    const oarTypes = readFileSync(
      resolve(process.cwd(), "src/lib/oar/oar-types.ts"),
      "utf8",
    );
    expect(oarTypes).toContain('export type ExecutionMode = "existing" | "oar" | "e2b";');
    const services = readFileSync(
      resolve(process.cwd(), "src/lib/services/index.ts"),
      "utf8",
    );
    expect(services).toContain('Promise<"existing" | "oar" | "e2b">');
  });

  it("PERSISTENCE FIX: getExecutionMode reads the RAW row's extra bag (the projected get() never carried execution_mode — a saved runner selection silently reverted to \"existing\" on every fresh read)", () => {
    const services = readFileSync(
      resolve(process.cwd(), "src/lib/services/index.ts"),
      "utf8",
    );
    expect(services).toContain(
      'const row = await db.user_settings.where("user_id").equals(userId).first();',
    );
    // The guard: only the two real overrides survive — corrupt/legacy
    // values normalize to the default lane.
    expect(services).toContain('return mode === "oar" || mode === "e2b" ? mode : "existing";');
  });

  it("AUTH-RESOLVED GATING: both runner cards gate their settings reads on authResolved (the transient \"local-user\" row is empty — reading it painted \"No E2B key\" for configured users)", () => {
    const card = readFileSync(
      resolve(process.cwd(), "src/components/settings/e2b-runner-section.tsx"),
      "utf8",
    );
    expect(card).toContain("useAuthStore((s) => s.authResolved)");
    expect(card).toContain("authResolved && user ? user.id : null");
    const oar = readFileSync(
      resolve(process.cwd(), "src/components/settings/oar-runtime-section.tsx"),
      "utf8",
    );
    expect(oar).toContain("useAuthStore((s) => s.authResolved)");
    expect(oar).toContain("authResolved && user ? user.id : null");
  });
});
