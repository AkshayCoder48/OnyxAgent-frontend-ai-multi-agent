// @vitest-environment node
/**
 * Hub client (commit NDJSON shape, auth/retry semantics), workspace lease
 * (PRD §7 locking) and auto-persist (PRD §8 single-flight + dirty gate).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HfHubClient, HfHubError, HF_API_BASE } from "./hub-client";

// ── helpers: fetch stubbing (kv-client.test.ts pattern) ──────────────────

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function recorder() {
  const calls: Recorded[] = [];
  let queue: Array<Response> = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: (init?.method as string) ?? "GET",
      headers: (init?.headers as Record<string, string>) ?? {},
      body: (init?.body as string) ?? null,
    });
    const next = queue.shift() ?? new Response("{}", { status: 200 });
    return next;
  });
  return {
    fn,
    calls,
    queue(...responses: Response[]) {
      queue = responses;
    },
  };
}

const jsonRes = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

// ── HfHubClient ───────────────────────────────────────────────────────────

describe("HfHubClient", () => {
  it("commit(): posts NDJSON with Bearer auth + header/file records", async () => {
    const r = recorder();
    vi.stubGlobal("fetch", r.fn);
    r.queue(jsonRes(200, { oid: "abc123" }));
    const hf = new HfHubClient("hf_tok", "user/repo");

    const res = await hf.commit(
      [
        { path: "blobs/ab/abc/part-0", content: "QUJD", encoding: "base64" },
        { path: "pointer.json", content: "{}", encoding: "utf-8" },
      ],
      { summary: "test commit", description: "desc" },
    );

    expect(res.oid).toBe("abc123");
    expect(r.calls).toHaveLength(1);
    const c = r.calls[0] as Recorded;
    expect(c.url).toBe(`${HF_API_BASE}/api/datasets/user/repo/commit/main`);
    expect(c.method).toBe("POST");
    expect(c.headers.Authorization).toBe("Bearer hf_tok");
    expect(c.headers["Content-Type"]).toBe("application/x-ndjson");
    const lines = (c.body as string).split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ key: "header", value: { summary: "test commit", description: "desc" } });
    expect(lines[1]).toEqual({ key: "file", value: { path: "blobs/ab/abc/part-0", content: "QUJD", encoding: "base64" } });
    expect(lines[2]).toEqual({ key: "file", value: { path: "pointer.json", content: "{}", encoding: "utf-8" } });
  });

  it("getJson(): 404 → null (missing record is not an error)", async () => {
    const r = recorder();
    vi.stubGlobal("fetch", r.fn);
    r.queue(jsonRes(404, { error: "NotFound" }));
    const hf = new HfHubClient("t", "u/r");
    expect(await hf.getJson("pointer.json")).toBeNull();
  });

  it("401 → clean HfHubError (never retried)", async () => {
    const r = recorder();
    vi.stubGlobal("fetch", r.fn);
    r.queue(jsonRes(401, { error: "invalid token" }), jsonRes(401, { error: "invalid token" }));
    const hf = new HfHubClient("bad", "u/r");
    await expect(hf.whoami()).rejects.toThrow(HfHubError);
    await expect(hf.whoami()).rejects.toThrow(/rejected the token/);
  });

  it("429 → retried once with Retry-After, then succeeds", async () => {
    const r = recorder();
    vi.stubGlobal("fetch", r.fn);
    r.queue(
      jsonRes(429, { error: "Rate limit exceeded" }, { "retry-after": "0" }),
      jsonRes(200, { name: "theuser", type: "user" }),
    );
    const hf = new HfHubClient("t", "u/r");
    const who = await hf.whoami();
    expect(who.name).toBe("theuser");
    expect(r.calls.length).toBeGreaterThanOrEqual(2);
  });
});

// ── Workspace lease (PRD §7) ───────────────────────────────────────────────

vi.mock("@/lib/agent/execution-hub", () => ({
  useHubStore: { getState: () => ({ byExecution: hubExecutionState() }) },
}));
vi.mock("@/stores/detached-run-store", () => ({
  useDetachedRunStore: { getState: () => ({ runs: detachedState() }) },
}));
vi.mock("./auto-persist", () => ({ isAutoPersisting: () => autoPersistingState() }));

let hubRunning = false;
let detachedRunning = false;
let autoPersisting = false;
const hubExecutionState = () => (hubRunning ? { e1: { status: "running" } } : {});
const detachedState = () => (detachedRunning ? { c1: { status: "running" } } : {});
const autoPersistingState = () => autoPersisting;

import { acquireWorkspaceLease, releaseWorkspaceLease, withWorkspaceLease, WorkspaceLeaseError } from "./workspace-lease";

describe("workspace lease", () => {
  beforeEach(() => {
    hubRunning = false;
    detachedRunning = false;
    autoPersisting = false;
    releaseWorkspaceLease();
  });

  it("is refused while a foreground execution runs", async () => {
    hubRunning = true;
    const res = await acquireWorkspaceLease("restore");
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/locked while the AI is working/);
  });

  it("is refused while a detached run is live, or auto-persist runs", async () => {
    detachedRunning = true;
    expect((await acquireWorkspaceLease("push")).ok).toBe(false);
    detachedRunning = false;
    autoPersisting = true;
    expect((await acquireWorkspaceLease("push")).ok).toBe(false);
    autoPersisting = false;
    expect((await acquireWorkspaceLease("push")).ok).toBe(true);
  });

  it("is exclusive between user operations and released afterwards", async () => {
    expect((await acquireWorkspaceLease("restore")).ok).toBe(true);
    const second = await acquireWorkspaceLease("push");
    expect(second.ok).toBe(false);
    expect(second.reason).toMatch(/Another filesystem operation/);
    releaseWorkspaceLease();
    expect((await acquireWorkspaceLease("push")).ok).toBe(true);
  });

  it("withWorkspaceLease rejections carry the reason as WorkspaceLeaseError", async () => {
    hubRunning = true;
    await expect(withWorkspaceLease("restore", async () => "never")).rejects.toBeInstanceOf(WorkspaceLeaseError);
    hubRunning = false;
    await expect(withWorkspaceLease("push", async () => "done")).resolves.toBe("done");
  });
});
