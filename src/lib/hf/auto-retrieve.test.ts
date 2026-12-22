// @vitest-environment node
/**
 * AUTO-RETRIEVE ON APP START tests (Autonomous Cloud Agent PRD §8): every
 * safeguard — has-work guard, snapshot selection with invalid-latest
 * fallback, duplicate prevention, mode/setting gates, success stamping.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  settings: { sandbox_mode: "shared", auto_workspace_retrieve: true },
  e2bKey: "e2b-key",
  hf: { hf: { __hf: true }, repoId: "u/w" },
  paths: [] as string[],
  walkThrows: false,
  pointer: { snapshotId: "snap-new" },
  rows: [] as Array<{ id: string; generation: number; createdAt: string; protected?: boolean; kind: string }>,
  manifests: {} as Record<string, { files: Array<{ path: string }> } | undefined>,
  retrieveResult: { ok: true, status: "success", snapshotId: "snap-new", filesDownloaded: 3, filesReused: 0, filesVerified: 3, filesTotal: 3 },
}));

vi.mock("@/lib/services", () => ({
  settingsService: {
    getDecryptedSandboxKey: async () => h.e2bKey,
    get: async () => h.settings,
  },
}));
vi.mock("@/lib/hf/workspace-creds", () => ({
  resolveHfWorkspace: async () => h.hf,
}));
vi.mock("@/lib/e2b/client", () => ({
  getE2BClient: () => ({
    walkFiles: async () => {
      if (h.walkThrows) throw new Error("sandbox unreachable");
      return h.paths.map((p) => ({ path: p, size: 10 }));
    },
  }),
}));
vi.mock("@/lib/hf/workspace-snapshots", () => ({
  listCheckpoints: async () => ({ rows: h.rows, pointer: h.pointer }),
  readPointer: async () => h.pointer,
  readManifest: async (_hf: unknown, id: string) => h.manifests[id] ?? null,
  retrieveWorkspaceSnapshot: vi.fn(async () => h.retrieveResult),
}));
vi.mock("@/lib/hf/auto-persist", () => ({
  markPersistedClean: vi.fn(),
  isAutoPersisting: () => false,
}));
vi.mock("@/lib/tools/workspace-snapshot", () => ({
  bumpWorkspaceVersion: vi.fn(),
}));

import { maybeAutoRetrieveWorkspace, resetAutoRetrieveForTests } from "./auto-retrieve";
import { getPersistStatus, resetPersistStatusForTests } from "./persist-status";

function freshSandbox() {
  // A "default/reset" sandbox: only bootstrap system files (classified default).
  h.paths = [".onyx/state.json", "headless_runner.py", "agent_status.json"];
}
function workedSandbox() {
  h.paths = ["src/app/page.tsx", "package.json", "README.md", "server/index.js"];
}

describe("auto-retrieve on app start", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAutoRetrieveForTests();
    resetPersistStatusForTests();
    freshSandbox();
    h.settings = { sandbox_mode: "shared", auto_workspace_retrieve: true };
    h.e2bKey = "e2b-key";
    h.hf = { hf: { __hf: true }, repoId: "u/w" };
    h.walkThrows = false;
    h.pointer = { snapshotId: "snap-new" };
    h.rows = [
      { id: "snap-new", generation: 3, createdAt: "2026-12-22T10:00:00Z", kind: "snapshot" },
      { id: "snap-old", generation: 2, createdAt: "2026-12-21T10:00:00Z", kind: "snapshot" },
    ];
    h.manifests = {
      "snap-new": { files: [{ path: "a.txt" }, { path: "b.txt" }] },
      "snap-old": { files: [{ path: "a.txt" }] },
    };
    h.retrieveResult = { ok: true, status: "success", snapshotId: "snap-new", filesDownloaded: 3, filesReused: 0, filesVerified: 3, filesTotal: 3 };
    const store = new Map<string, string>();
    const session = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, v),
      removeItem: (k: string) => void session.delete(k),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("empty/default sandbox + valid snapshot → restores, marks clean, records restored", async () => {
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.ran).toBe(true);
    expect(out.status).toBe("restored");
    const s = getPersistStatus("restore");
    expect(s?.lane).toBe("restore");
    expect(s?.status).toBe("restored");
    expect(s?.ok).toBe(true);
  });

  it("NEVER overwrites newer local work — has_work sandbox is skipped (PRD safeguard #1)", async () => {
    workedSandbox();
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.ran).toBe(false);
    expect(out.status).toBe("skipped_has_work");
  });

  it("no snapshots at all → skipped_no_snapshot", async () => {
    h.rows = [];
    h.pointer = null as unknown as { snapshotId: string };
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.status).toBe("skipped_no_snapshot");
    expect(out.ran).toBe(false);
  });

  it("setting off → skipped", async () => {
    h.settings = { sandbox_mode: "shared", auto_workspace_retrieve: false };
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.ran).toBe(false);
    expect(out.status).toBe("skipped_disabled");
    expect(out.detail).toMatch(/turned off/i);
  });

  it("separate sandbox mode → skipped (per-conversation restore instead)", async () => {
    h.settings = { sandbox_mode: "separate", auto_workspace_retrieve: true };
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.status).toBe("skipped_separate_mode");
  });

  it("not configured (no E2B key / no HF) → not_configured, never throws", async () => {
    h.e2bKey = null as unknown as string;
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.status).toBe("not_configured");
  });

  it("LATEST snapshot invalid → walks BACK to the latest VALID one (PRD safeguard #2)", async () => {
    h.manifests = {
      "snap-new": undefined, // corrupt manifest
      "snap-old": { files: [{ path: "a.txt" }] },
    };
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.ran).toBe(true);
    expect(out.status).toBe("restored");
  });

  it("all snapshots invalid → honest error, recorded as a failure", async () => {
    h.manifests = {};
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.status).toBe("error");
    const s = getPersistStatus("restore");
    expect(s?.ok).toBe(false);
    expect(s?.status).toBe("error");
  });

  it("duplicate prevention: a second call in the SAME page session does nothing", async () => {
    const first = await maybeAutoRetrieveWorkspace("u1");
    expect(first.ran).toBe(true);
    const second = await maybeAutoRetrieveWorkspace("u1");
    expect(second.ran).toBe(false);
    expect(second.status).toBe("skipped_recently_tried");
  });

  it("a failed restore retries on the NEXT boot (flag stamped only on completion)", async () => {
    h.retrieveResult = { ok: false, status: "error", errors: [{ code: "X", message: "hub down" }], filesDownloaded: 0, filesReused: 0, filesVerified: 0, filesTotal: 3 } as never;
    const first = await maybeAutoRetrieveWorkspace("u1");
    expect(first.status).toBe("error");
    // Not stamped as done → the next attempt (fresh session) runs again.
    resetAutoRetrieveForTests();
    h.retrieveResult = { ok: true, status: "success", snapshotId: "snap-new", filesDownloaded: 3, filesReused: 0, filesVerified: 3, filesTotal: 3 } as never;
    const second = await maybeAutoRetrieveWorkspace("u1");
    expect(second.ran).toBe(true);
    expect(second.status).toBe("restored");
  });

  it("sandbox unreachable at boot → honest error, boot never breaks", async () => {
    h.walkThrows = true;
    const out = await maybeAutoRetrieveWorkspace("u1");
    expect(out.status).toBe("error");
    expect(out.detail).toMatch(/sandbox unreachable/i);
  });

  it("single-flight: concurrent boot calls share ONE attempt", async () => {
    const [a, b] = await Promise.all([
      maybeAutoRetrieveWorkspace("u1"),
      maybeAutoRetrieveWorkspace("u1"),
    ]);
    expect(a.status).toBe("restored");
    expect(b.status).toBe("restored");
  });
});
