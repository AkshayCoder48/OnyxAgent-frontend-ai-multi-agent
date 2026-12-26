/**
 * BACKGROUND SANDBOX PARITY tests (2026-12-26 — "the AI and the file
 * sidebar are different filesystems" + `{ "path": "" }` reports).
 *
 * Root cause: the foreground E2B sandbox is seeded at creation with
 * /home/user/Onyx.md + the 56-skill master library (the app route), but
 * the Cloudflare Worker's background sandbox was created BARE (only the
 * KV workspace mirror) — so a background agent answered "there's no
 * onyx md" while the sidebar (reading the foreground sandbox) showed it.
 *
 * These tests pin:
 *   1. The seeding: a fresh background sandbox receives Onyx.md (the
 *      exact ONYX_MD constant, one source with the app) + the master
 *      skills library (fetched from the app's /api/skills/master-library
 *      — the historical Trigger.dev pattern) with the SAME version
 *      stamps the foreground lane uses.
 *   2. Version gating: an up-to-date sandbox re-seeds NOTHING (two
 *      bounded stamp reads, no fetch, no writes).
 *   3. Best-effort: no appUrl / a failed fetch never throws — the job
 *      still runs.
 *   4. Empty-path semantics: listing treats '' as the workspace ROOT;
 *      read/write/edit/delete/create_folder answer with the actionable
 *      PATH_REQUIRED_HINT BEFORE any sandbox is created (fail-fast).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../../cloudflare/e2b-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../cloudflare/e2b-client")>();
  return {
    ...actual,
    // The extraction command runs inside E2B — the seeding tests only
    // assert it was issued, never execute it.
    runCommand: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
  };
});

import { runCommand } from "../../../cloudflare/e2b-client";
import { seedSandboxPrerequisites } from "../../../cloudflare/sandbox-bootstrap";
import {
  executeWorkerTool,
  normalizeOptionalPath,
} from "../../../cloudflare/workspace-tools";
import { ONYX_MD, AGENT_MD_VERSION } from "@/lib/agent/onyx-md";
import { MASTER_SKILLS_VERSION } from "@/lib/agent/master-skills";

const ONYX_STAMP = "/home/user/.onyx/onyx-md-version";
const SKILLS_STAMP = "/home/user/.onyx/master-skills-version";

interface FakeSandbox {
  files: {
    read: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  commands: { run: ReturnType<typeof vi.fn> };
}

function makeSandbox(stamps: Record<string, string> = {}): FakeSandbox {
  return {
    files: {
      read: vi.fn(async (p: string) => (p in stamps ? stamps[p] : null)),
      write: vi.fn(async (p: string, content: string) => {
        stamps[p] = typeof content === "string" ? content : "<blob>";
      }),
    },
    commands: { run: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })) },
  };
}

function stubZipFetch(ok = true, version = MASTER_SKILLS_VERSION) {
  return vi.fn(async (url: unknown) => {
    if (!ok) throw new Error("network down");
    const buf = new ArrayBuffer(20_000); // over the 10 KB sanity floor
    return {
      ok: true,
      headers: { get: (h: string) => (h === "x-onyx-skills-version" ? version : null) },
      arrayBuffer: async () => buf,
    };
  });
}

describe("seedSandboxPrerequisites (background sandbox parity)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("seeds Onyx.md (the exact app constant) + the master skills library into a fresh background sandbox", async () => {
    const sandbox = makeSandbox();
    const fetchMock = stubZipFetch();
    vi.stubGlobal("fetch", fetchMock);

    const out = await seedSandboxPrerequisites(sandbox as never, {
      appUrl: "https://app.example.com",
    });

    expect(out.onyxMd).toBe(true);
    expect(out.skills).toBe(true);
    // Onyx.md = the SAME document the foreground sandbox gets.
    expect(sandbox.files.write).toHaveBeenCalledWith("/home/user/Onyx.md", ONYX_MD);
    expect(sandbox.files.write).toHaveBeenCalledWith(ONYX_STAMP, String(AGENT_MD_VERSION));
    // The skills library is fetched from the app (single source of truth)
    // and extracted with the SAME command the foreground attach uses.
    expect(fetchMock).toHaveBeenCalledWith(
      "https://app.example.com/api/skills/master-library",
      expect.anything(),
    );
    expect(sandbox.files.write).toHaveBeenCalledWith(
      "/home/user/.onyx/master-skills.zip",
      expect.any(Blob),
    );
    expect(runCommand).toHaveBeenCalledWith(
      sandbox as never,
      expect.objectContaining({
        command: expect.stringContaining("unzip -oq '/home/user/.onyx/master-skills.zip'"),
        timeoutMs: 90_000,
      }),
    );
  });

  it("re-seeds NOTHING when both version stamps are current (version-gated)", async () => {
    const sandbox = makeSandbox({
      [ONYX_STAMP]: String(AGENT_MD_VERSION),
      [SKILLS_STAMP]: MASTER_SKILLS_VERSION,
    });
    const fetchMock = stubZipFetch();
    vi.stubGlobal("fetch", fetchMock);

    const out = await seedSandboxPrerequisites(sandbox as never, {
      appUrl: "https://app.example.com",
    });

    expect(out.onyxMd).toBe(true);
    expect(out.skills).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sandbox.files.write).not.toHaveBeenCalled();
    expect(sandbox.commands.run).not.toHaveBeenCalled();
  });

  it("seeds Onyx.md but skips skills gracefully when the submission carries no appUrl", async () => {
    const sandbox = makeSandbox();
    const fetchMock = stubZipFetch();
    vi.stubGlobal("fetch", fetchMock);

    const out = await seedSandboxPrerequisites(sandbox as never, { appUrl: undefined });

    expect(out.onyxMd).toBe(true);
    expect(out.skills).toBe(false);
    expect(out.skillsError).toMatch(/appUrl/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never throws when the skills fetch fails — the job still runs", async () => {
    const sandbox = makeSandbox();
    vi.stubGlobal("fetch", stubZipFetch(false));

    const out = await seedSandboxPrerequisites(sandbox as never, {
      appUrl: "https://app.example.com",
    });

    expect(out.onyxMd).toBe(true);
    expect(out.skills).toBe(false);
    expect(out.skillsError).toBeTruthy();
  });
});

describe("empty-path semantics (the { \"path\": \"\" } report)", () => {
  it("treats empty/root-ish paths as the workspace ROOT for listing", () => {
    expect(normalizeOptionalPath("")).toBe(".");
    expect(normalizeOptionalPath(" ")).toBe(".");
    expect(normalizeOptionalPath(".")).toBe(".");
    expect(normalizeOptionalPath("/")).toBe(".");
    expect(normalizeOptionalPath("/home/user")).toBe(".");
    expect(normalizeOptionalPath("/home/user/")).toBe(".");
    // Real paths normalize as before.
    expect(normalizeOptionalPath("reports")).toBe("reports");
    expect(normalizeOptionalPath("./reports")).toBe("reports");
    expect(normalizeOptionalPath("/home/user/reports")).toBe("reports");
  });

  function makeCtx() {
    return {
      env: {} as never,
      workspaceId: "ws-test",
      jobId: "job-test",
      todos: [] as Array<{ id: string; title: string; status: string }>,
      modifiedFiles: new Set<string>(),
      sandboxRef: { sandboxId: null as string | null, sandbox: null },
    };
  }

  it("read_file with an empty path answers with the actionable hint BEFORE any sandbox is created", async () => {
    const ctx = makeCtx();
    const out = await executeWorkerTool("read_file", { path: "" }, ctx);
    expect(out.isError).toBe(true);
    const parsed = JSON.parse(out.result) as { error: string };
    expect(parsed.error).toMatch(/path is required/i);
    expect(parsed.error).toMatch(/Onyx\.md/);
    expect(parsed.error).toMatch(/list_folder/);
    // Fail-fast: no sandbox was created or connected just to reject args.
    expect(ctx.sandboxRef.sandbox).toBeNull();
  });

  it("write_file, edit_file, delete_file and create_folder reject empty paths with actionable hints (no sandbox created)", async () => {
    for (const [tool, args] of [
      ["write_file", { path: "", content: "x" }],
      ["edit_file", { path: "", old_str: "a", new_str: "b" }],
      ["delete_file", { path: "" }],
      ["create_folder", { path: "" }],
    ] as const) {
      const ctx = makeCtx();
      const out = await executeWorkerTool(tool, args as Record<string, unknown>, ctx);
      expect(out.isError, tool).toBe(true);
      expect(JSON.parse(out.result).error, tool).toMatch(/path is required/i);
      expect(ctx.sandboxRef.sandbox, tool).toBeNull();
    }
  });

  it("an empty list_folder path no longer produces the old 'Path is required' error", async () => {
    const ctx = makeCtx();
    // Without an E2B key the sandbox creation itself fails — but the
    // EMPTY PATH must not be the failure (root semantics are handled
    // before the filesystem is touched).
    const out = await executeWorkerTool("list_folder", { path: "" }, ctx);
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.result).error).not.toMatch(/Path is required/);
  });
});
