// @vitest-environment node
/**
 * LIVE smoke suite for the PRD 2026-12-22 snapshot features — REAL E2B
 * sandbox + REAL private HF dataset repo. Skipped unless:
 *
 *   SNAPSHOT_TOOLS_TOKEN=<write-enabled HF token>
 *   SNAPSHOT_TOOLS_KEY=<e2b api key>
 *
 *   npx vitest run src/lib/hf/snapshot-tools.real.test.ts --testTimeout=300000
 *
 * Validates (honestly — real bytes, real commits, real walks):
 *   1. pushWorkspaceSnapshot persists a meaningful NAME (no "Snapshot #0");
 *   2. searchSnapshots finds files by NAME and by CONTENT on real data;
 *   3. fuseSnapshots merges two snapshots into a verified folder in the
 *      real sandbox filesystem with the deterministic conflict rule.
 * A dedicated private repo (onyxagent-snapshot-tools-<ts>) is created for
 * the run and DELETED afterwards — the user's real repos are never touched.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "@e2b/code-interpreter";
import { HfHubClient } from "./hub-client";
import {
  pushWorkspaceSnapshot,
  listCheckpoints,
  searchSnapshots,
  fuseSnapshots,
  type WorkspaceFsClient,
} from "./workspace-snapshots";

const HF_TOKEN = process.env.SNAPSHOT_TOOLS_TOKEN ?? "";
const E2B_KEY = process.env.SNAPSHOT_TOOLS_KEY ?? "";
const RUN = Boolean(HF_TOKEN && E2B_KEY);

const PRUNE_DIRS = [
  "node_modules", ".git", ".next", ".cache", "tmp", "__pycache__", ".venv",
];
const PRUNE = PRUNE_DIRS.map((d) => `-name ${d}`).join(" -o ");

/** WorkspaceFsClient over the raw E2B SDK (same ops the app route exposes). */
function fsClient(sb: Sandbox): WorkspaceFsClient {
  const abs = (p: string) => `/home/user/${p.replace(/^\/+/, "")}`;
  return {
    async walkFiles() {
      const entries = await sb.files.list("/home/user", { depth: 64 });
      return entries
        .filter((e) => e.type === "file")
        .map((e) => ({ path: e.path.replace(/^\/home\/user\//, ""), size: e.size ?? 0 }));
    },
    async walkFilesHashed() {
      const cmd =
        `cd /home/user && ` +
        `find . \\( ${PRUNE} \\) -prune -o -type f -print0 2>/dev/null | xargs -0 -r sha256sum 2>/dev/null; ` +
        `printf '__SIZES__\\n'; ` +
        `find . \\( ${PRUNE} \\) -prune -o -type f -printf '%s\\t%p\\n' 2>/dev/null`;
      const run = await sb.commands.run(cmd, { timeoutMs: 120_000 });
      const out = run.stdout ?? "";
      const [hashPart, sizePart] = out.split("__SIZES__");
      const files: Array<{ path: string; size: number; sha256: string }> = [];
      for (const line of (hashPart ?? "").split("\n")) {
        if (!line.trim()) continue;
        const sep = line.indexOf("  ");
        if (sep <= 0) continue;
        const sha256 = line.slice(0, sep).trim();
        const path = line.slice(sep + 2).trim().replace(/^\.\//, "");
        if (/^[a-f0-9]{64}$/.test(sha256) && path) files.push({ path, size: 0, sha256 });
      }
      const sizes = new Map<string, number>();
      for (const line of (sizePart ?? "").split("\n")) {
        if (!line.trim()) continue;
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        sizes.set(line.slice(tab + 1).trim().replace(/^\.\//, ""), Number(line.slice(0, tab)));
      }
      for (const f of files) f.size = sizes.get(f.path) ?? 0;
      return files;
    },
    async readFilesBatch(paths: string[]) {
      const files: Array<{ path: string; base64: string; size: number }> = [];
      const errors: Array<{ path: string; error: string }> = [];
      let i = 0;
      await Promise.all(
        Array.from({ length: Math.min(8, Math.max(1, paths.length)) }, async () => {
          for (;;) {
            const idx = i++;
            if (idx >= paths.length) return;
            const p = paths[idx] as string;
            try {
              const bytes = await sb.files.read(abs(p), { format: "bytes" });
              files.push({ path: p, base64: Buffer.from(bytes).toString("base64"), size: bytes.length });
            } catch (e) {
              errors.push({ path: p, error: e instanceof Error ? e.message : String(e) });
            }
          }
        }),
      );
      return { files, errors };
    },
    async runPython(code: string, opts?: { timeout?: number }) {
      const b64 = Buffer.from(code, "utf8").toString("base64");
      const res = await sb.commands.run(
        `echo '${b64}' | base64 -d | python3 -`,
        { timeoutMs: opts?.timeout ?? 120_000 },
      );
      return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exit_code: res.exitCode ?? 0 };
    },
    async batchWriteBytes(list: Array<{ path: string; base64: string }>) {
      const written: number[] = [];
      const errors: Array<{ path: string; error: string }> = [];
      let i = 0;
      await Promise.all(
        Array.from({ length: Math.min(8, Math.max(1, list.length)) }, async () => {
          for (;;) {
            const idx = i++;
            if (idx >= list.length) return;
            const f = list[idx] as { path: string; base64: string };
            try {
              const bytes = Buffer.from(f.base64, "base64");
              await sb.files.write(abs(f.path), new Blob([new Uint8Array(bytes)]));
              written.push(1);
            } catch (e) {
              errors.push({ path: f.path, error: e instanceof Error ? e.message : String(e) });
            }
          }
        }),
      );
      return { written: written.length, errors };
    },
    async deleteFile(path: string) {
      try {
        await sb.files.remove(abs(path));
      } catch {
        /* already gone */
      }
    },
  };
}

describe.skipIf(!RUN)("PRD 2026-12-22 snapshot tools — REAL Hub + REAL E2B smoke", () => {
  let sb: Sandbox;
  let hf: HfHubClient;
  let repoId: string;
  let firstId = "";
  let secondId = "";
  const e2bFs = () => fsClient(sb);

  beforeAll(async () => {
    const probe = new HfHubClient(HF_TOKEN, "none/none");
    const me = await probe.whoami();
    repoId = `${me.name}/onyxagent-snapshot-tools-${Date.now().toString(36)}`;
    hf = new HfHubClient(HF_TOKEN, repoId);
    await hf.ensureRepo(repoId.split("/")[1] as string);
    sb = await Sandbox.create({ apiKey: E2B_KEY, timeoutMs: 10 * 60_000 });

    // Snapshot 1: the "auth module build" — with a REASON (named push).
    await sb.files.write(
      "/home/user/src/auth/parser.py",
      new Blob(["def normalize_token(t):\n    return t.strip()\n\ndef parse(route):\n    return route.split('/')\n"]),
    );
    await sb.files.write(
      "/home/user/src/auth/routes.py",
      new Blob(["from .parser import normalize_token\n\nroutes = []\n"]),
    );
    await sb.files.write("/home/user/notes.md", new Blob(["meeting notes: the deploy pipeline is green\n"]));
    const first = await pushWorkspaceSnapshot({
      e2b: e2bFs(),
      hf,
      source: "ai_tool",
      reason: "auth module build",
    });
    expect(first.status).toBe("success");
    firstId = first.snapshotId as string;

    // Snapshot 2: the auto-save — parser CHANGED (v2), a NEW file, no reason.
    await sb.files.write(
      "/home/user/src/auth/parser.py",
      new Blob(["def normalize_token(t):\n    return t.strip().lower()\n\ndef parse(route):\n    return route.split('/')\n"]),
    );
    await sb.files.write("/home/user/src/v2/dashboard.ts", new Blob(["export const build = () => 42;\n"]));
    const second = await pushWorkspaceSnapshot({ e2b: e2bFs(), hf, source: "auto" });
    expect(second.status).toBe("success");
    secondId = second.snapshotId as string;
  }, 300_000);

  afterAll(async () => {
    try {
      await sb?.kill();
    } catch {
      /* already down */
    }
    try {
      await fetch("https://huggingface.co/api/repos/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${HF_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "dataset", name: repoId.split("/")[1] }),
      });
    } catch {
      /* best-effort cleanup */
    }
  }, 120_000);

  it("1. every listed snapshot carries a MEANINGFUL name (no 'Snapshot #0')", async () => {
    const { rows } = await listCheckpoints(hf);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(typeof row.name).toBe("string");
      expect(row.name!.length).toBeGreaterThanOrEqual(3);
      expect(row.name).not.toMatch(/^#\d/);
      expect(row.name).not.toBe("Snapshot #0");
    }
    const named = rows.find((r) => r.id === firstId);
    expect(named?.name).toBe("auth module build");
    const autoRow = rows.find((r) => r.id === secondId);
    expect(autoRow?.name).toMatch(/^Auto-save /);
  });

  it("2. searchSnapshots finds real files by NAME on the real hub", async () => {
    const res = await searchSnapshots(hf, { query: "parser.py", mode: "filename" });
    expect(res.ok).toBe(true);
    expect(res.stats.files_content_scanned).toBe(0); // filename mode downloads nothing
    expect(res.hits.length).toBe(2); // both snapshots hold parser.py
    for (const hit of res.hits) {
      expect(hit.matched_files.some((f) => f.path === "src/auth/parser.py")).toBe(true);
    }
    const byFolder = await searchSnapshots(hf, { query: "auth", mode: "filename" });
    expect(byFolder.hits.some((h) => h.matched_files.some((f) => f.path === "src/auth/routes.py" && f.match_type === "folder"))).toBe(true);
  });

  it("3. searchSnapshots finds real CONTENT (code snippet) with a preview", async () => {
    const res = await searchSnapshots(hf, { query: "def normalize_token", mode: "content" });
    expect(res.ok).toBe(true);
    expect(res.stats.files_content_scanned).toBeGreaterThan(0);
    expect(res.hits.length).toBe(2);
    for (const hit of res.hits) {
      const f = hit.matched_files.find((m) => m.path === "src/auth/parser.py");
      expect(f?.match_type).toBe("content");
      expect(f?.preview).toContain("def normalize_token");
    }
    // A snippet that exists only in the SECOND version (content discriminates).
    const v2 = await searchSnapshots(hf, { query: "t.strip().lower()", mode: "content" });
    expect(v2.hits.map((h) => h.snapshot_id)).toEqual([secondId]);
    // No-match is honest, not an error.
    const none = await searchSnapshots(hf, { query: "definitely_not_anywhere_xyz" });
    expect(none.ok).toBe(true);
    expect(none.hits).toEqual([]);
  });

  it("4. fuseSnapshots merges the two snapshots into the REAL sandbox filesystem, verified", async () => {
    const res = await fuseSnapshots(hf, e2bFs(), {
      snapshotIds: [firstId, secondId],
      targetPath: "fused-smoke",
    });
    expect(res.status).toBe("success");
    expect(res.ok).toBe(true);
    expect(res.verification.checked).toBe(true);
    expect(res.verification.missing).toEqual([]);
    expect(res.verification.size_mismatches).toEqual([]);
    // The real sandbox ships template files (preinstalled toolchain) — the
    // fuse plan is the UNION of both snapshots: my 4 written files plus
    // whatever the template contributed. Structural assertions + direct
    // read-backs below prove the merge.
    expect(res.filesPlanned).toBeGreaterThanOrEqual(4);
    expect(res.filesVerified).toBe(res.filesPlanned);
    // Deterministic conflict: the LAST layer (second snapshot) wins.
    const parserConflict = res.conflicts.find((c) => c.path === "src/auth/parser.py");
    expect(parserConflict).toBeDefined();
    expect(parserConflict!.winner.snapshot_id).toBe(secondId);
    // Read the REAL fused files straight off the sandbox filesystem.
    const fused = await sb.files.read("/home/user/fused-smoke/src/auth/parser.py", { format: "text" });
    expect(String(fused)).toContain("t.strip().lower()"); // v2 won
    const routes = await sb.files.read("/home/user/fused-smoke/src/auth/routes.py", { format: "text" });
    expect(String(routes)).toContain("normalize_token");
    const notes = await sb.files.read("/home/user/fused-smoke/notes.md", { format: "text" });
    expect(String(notes)).toContain("deploy pipeline");
  });

  it("5. the SOURCE snapshots are untouched (nothing new written to the hub)", async () => {
    const { rows } = await listCheckpoints(hf);
    expect(rows.length).toBe(2); // no fuse-created snapshot — originals only
  });
});
