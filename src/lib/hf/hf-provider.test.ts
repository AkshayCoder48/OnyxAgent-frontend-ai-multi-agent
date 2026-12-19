/**
 * HF provider state — the key-sync fix (MASTER PRD Part 11).
 *
 * The bug: Settings showed the key as configured (presence check) while
 * Checkpoints claimed it was missing — because every decryption/network
 * failure collapsed into `.catch(() => null)` = "not configured", and the
 * null was cached forever. These tests pin the classification contract:
 * a network failure is NEVER a missing key, and states are shared + fresh.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  getHfProviderState,
  invalidateHfProvider,
  peekHfProviderState,
  subscribeHfProvider,
} from "./hf-provider";

// The provider module dynamically imports services + workspace-creds —
// mock both before the module under test caches anything.
vi.mock("@/lib/services", () => ({
  settingsService: {
    get: vi.fn(async () => ({ hf_token_present: true })),
    getDecryptedHfToken: vi.fn(async () => "hf_test_token"),
  },
}));

vi.mock("./workspace-creds", () => ({
  resolveHfWorkspace: vi.fn(async () => ({
    hf: { repoId: "user/onyxagent-workspace" },
    repoId: "user/onyxagent-workspace",
  })),
  clearHfRepoCaches: vi.fn(),
}));

import { settingsService } from "@/lib/services";
import { resolveHfWorkspace } from "./workspace-creds";

const mockedGet = vi.mocked(settingsService.get);
const mockedToken = vi.mocked(settingsService.getDecryptedHfToken);
const mockedResolve = vi.mocked(resolveHfWorkspace);

describe("getHfProviderState — classification (§16.2)", () => {
  beforeEach(() => {
    invalidateHfProvider();
    vi.clearAllMocks();
    mockedGet.mockResolvedValue({ hf_token_present: true } as never);
    mockedToken.mockResolvedValue("hf_test_token");
    mockedResolve.mockResolvedValue({
      hf: {} as never,
      repoId: "user/onyxagent-workspace",
    });
  });

  it("a valid key resolves to ready", async () => {
    const state = await getHfProviderState("u1");
    expect(state.status).toBe("ready");
    expect(state.repoId).toBe("user/onyxagent-workspace");
  });

  it("no stored key → not_configured (Settings and Checkpoints agree)", async () => {
    mockedGet.mockResolvedValue({ hf_token_present: false } as never);
    const state = await getHfProviderState("u1");
    expect(state.status).toBe("not_configured");
  });

  it("a NETWORK failure is connection_error — never 'not configured'", async () => {
    mockedResolve.mockRejectedValue(new TypeError("Failed to fetch"));
    const state = await getHfProviderState("u1");
    expect(state.status).toBe("connection_error");
    expect(state.reason).toBeTruthy();
    // The key still exists — the state must not claim it's missing.
    expect(state.status).not.toBe("not_configured");
  });

  it("a 401/403 from Hugging Face is invalid (the token was rejected)", async () => {
    const err = new Error("whoami failed (401)") as Error & { status: number };
    err.status = 401;
    mockedResolve.mockRejectedValue(err);
    const state = await getHfProviderState("u1");
    expect(state.status).toBe("invalid");
  });

  it("a present token that cannot decrypt (locked vault) is invalid WITH a reason — not silently missing", async () => {
    mockedToken.mockResolvedValue(null);
    const state = await getHfProviderState("u1");
    expect(state.status).toBe("invalid");
    expect(state.reason).toMatch(/decrypt/i);
  });

  it("a 5xx / rate limit is connection_error (transient — the key exists)", async () => {
    const err = new Error("HF is down (503)") as Error & { status: number };
    err.status = 503;
    mockedResolve.mockRejectedValue(err);
    const state = await getHfProviderState("u1");
    expect(state.status).toBe("connection_error");
  });

  it("states are cached per user and invalidated together (§16.3)", async () => {
    const first = await getHfProviderState("u1");
    expect(peekHfProviderState("u1")?.status).toBe("ready");
    // Cached: no re-resolution.
    const callsAfterFirst = mockedResolve.mock.calls.length;
    await getHfProviderState("u1");
    expect(mockedResolve.mock.calls.length).toBe(callsAfterFirst);
    expect(first.status).toBe("ready");

    // A key save in Settings invalidates → the next read re-resolves.
    let notified = false;
    const unsubscribe = subscribeHfProvider(() => {
      notified = true;
    });
    invalidateHfProvider();
    expect(notified).toBe(true);
    unsubscribe();
    expect(peekHfProviderState("u1")).toBeNull();
    const after = await getHfProviderState("u1");
    expect(after.status).toBe("ready");
    expect(mockedResolve.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it("concurrent readers share one resolution (no thundering herd)", async () => {
    invalidateHfProvider();
    let release: ((v: unknown) => void) | null = null;
    mockedResolve.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }) as never,
    );
    const p1 = getHfProviderState("u1");
    const p2 = getHfProviderState("u1");
    // Let the provider's awaited settings reads settle so the mocked
    // resolver actually starts (assigning `release`).
    await new Promise((r) => setTimeout(r, 0));
    expect(release).toBeTruthy();
    release!({ hf: {}, repoId: "r" });
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1.status).toBe("ready");
    expect(s2.status).toBe("ready");
    expect(mockedResolve.mock.calls.length).toBe(1);
  });
});
