// @vitest-environment jsdom
/**
 * The OAR run lane — sandbox-slot binding (the single-authoritative-sandbox
 * rule), submission contract (bearer + idempotency + the app's sandbox id
 * handed over), the mirror row marker, and honest failure diagnostics.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Dexie mock: the mirror row lands in detached_runs; user_settings
// resolves empty so key resolution falls to the legacy localStorage slot.
// (The row map rides on globalThis — vi.mock factories are hoisted above
// every local declaration.) ────────────────────────────────────────────────
vi.mock("@/lib/db", () => {
  const storedRows = new Map<string, Record<string, unknown>>();
  (globalThis as Record<string, unknown>).__oarTestRows = storedRows;
  return {
    getDB: () => ({
      detached_runs: {
        put: async (row: Record<string, unknown>) => {
          storedRows.set(String(row.id), row);
        },
        get: async (id: string) => storedRows.get(id) ?? null,
        update: async (id: string, patch: Record<string, unknown>) => {
          const row = storedRows.get(id);
          if (row) storedRows.set(id, { ...row, ...patch });
        },
      },
    }),
    db: {
      user_settings: {
        where: () => ({
          equals: () => ({
            first: async () => undefined,
            add: async () => {},
          }),
        }),
      },
      detached_runs: {
        put: async (row: Record<string, unknown>) => {
          storedRows.set(String(row.id), row);
        },
      },
    },
  };
});

const rows = () =>
  (globalThis as unknown as { __oarTestRows: Map<string, Record<string, unknown>> }).__oarTestRows;

import { readSharedSandboxSlot, bindSharedSandboxSlot, startOarRun } from "@/lib/oar/oar-run";

const CONN = { serverUrl: "http://192.168.1.5:8787", token: "tok-1" };

function happyFetchMock(): ReturnType<typeof vi.fn> {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/oar/jobs")) {
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer tok-1");
      return new Response(
        JSON.stringify({
          job: {
            jobId: "job_abc",
            sessionId: "sess_1",
            userId: "user_1",
            conversationId: "conv_1",
            parentJobId: null,
            isSubagent: false,
            status: "RUNNING",
            sandboxId: "sbx_from_oar",
            execId: "x_oartest",
            error: null,
            lastEventSequence: 0,
            createdAt: Date.now(),
            startedAt: Date.now(),
            completedAt: null,
          },
          existing: false,
          viewerToken: null,
          lastSequence: 0,
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  });
}

beforeEach(() => {
  rows().clear();
  window.localStorage.clear();
  // The E2B key resolution reads the legacy localStorage slot.
  window.localStorage.setItem("e2b_api_key", "e2b_key_1");
  Object.defineProperty(window, "location", {
    value: { protocol: "http:", origin: "http://localhost:3000" },
    writable: true,
  });
});

describe("shared sandbox slot binding (single authoritative sandbox, PRD §8)", () => {
  it("reads and writes the app's shared slot", () => {
    expect(readSharedSandboxSlot("e2b_key_1")).toBeNull();
    bindSharedSandboxSlot("e2b_key_1", "sbx_1");
    expect(readSharedSandboxSlot("e2b_key_1")).toBe("sbx_1");
    // the client constructor reads exactly this key
    expect(window.localStorage.getItem("e2b-sandbox-id:e2b_key_1")).toBe("sbx_1");
  });

  it("re-binding the same id is a no-op", () => {
    bindSharedSandboxSlot("e2b_key_1", "sbx_1");
    bindSharedSandboxSlot("e2b_key_1", "sbx_1");
    expect(readSharedSandboxSlot("e2b_key_1")).toBe("sbx_1");
  });
});

describe("startOarRun", () => {
  it("submits with bearer auth + the idempotency key + the app's sandbox id", async () => {
    bindSharedSandboxSlot("e2b_key_1", "sbx_app_shared");
    const fetchMock = happyFetchMock();
    vi.stubGlobal("fetch", fetchMock as never);

    const res = await startOarRun({
      userId: "user_1",
      conversationId: "conv_1",
      prompt: "hello",
      systemPrompt: "You are Onyx.",
      chatUrl: "https://provider.example/v1/chat/completions",
      apiKey: "sk-x",
      model: "m-1",
      history: [],
      oar: CONN,
    });
    expect(res.ok).toBe(true);
    expect(res.jobId).toBe("job_abc");
    expect(res.sandboxId).toBe("sbx_from_oar");

    // The submitted body: same config contract + the app's shared sandbox
    // handed to the runtime (never a second sandbox).
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://192.168.1.5:8787/oar/jobs");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.idempotencyKey).toBe(res.runId);
    const runConfig = body.runConfig as Record<string, unknown>;
    expect(runConfig.e2b_sandbox_id).toBe("sbx_app_shared");
    expect(runConfig.chat_url).toBe("https://provider.example/v1/chat/completions");
    expect(runConfig.prompt).toBe("hello");

    // The mirror row: the EXISTING detached_runs table, OAR-marked.
    const row = rows().get(res.runId);
    expect(row).toBeTruthy();
    expect((row!.run_config as Record<string, unknown>).oar_job_id).toBe("job_abc");
    expect(row!.status).toBe("running");
    expect(row!.exec_id).toBe(res.execId);
  });

  it("reports unreachable servers with an actionable message (no silent fallback)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }) as never,
    );
    const res = await startOarRun({
      userId: "user_1",
      conversationId: "conv_1",
      prompt: "hello",
      systemPrompt: "",
      chatUrl: "https://p.example/v1",
      apiKey: "k",
      model: "m",
      history: [],
      oar: CONN,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not reachable/i);
    expect(rows().size).toBe(0);
  });

  it("requires the E2B key (bridged tools + adoption need sandbox access)", async () => {
    window.localStorage.removeItem("e2b_api_key");
    const fetchMock = happyFetchMock();
    vi.stubGlobal("fetch", fetchMock as never);
    const res = await startOarRun({
      userId: "user_1",
      conversationId: "conv_1",
      prompt: "hello",
      systemPrompt: "",
      chatUrl: "u",
      apiKey: "k",
      model: "m",
      history: [],
      oar: CONN,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/E2B API key/);
    // The OAR endpoint was never contacted — existing-mode fallback is a
    // user decision, never a silent one (PRD §16).
    const calledOar = fetchMock.mock.calls.some(
      (c) => String((c as unknown[])[0]).includes("/oar/"),
    );
    expect(calledOar).toBe(false);
  });
});
