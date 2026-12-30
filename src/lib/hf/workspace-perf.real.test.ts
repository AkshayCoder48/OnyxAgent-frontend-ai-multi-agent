// @vitest-environment node
/**
 * REAL-WORLD performance + correctness suite for the v3 snapshot engine
 * (High-Speed Workspace Persistence PRD §2 + §10).
 *
 * Unlike workspace-snapshots.test.ts (in-memory fakes), this suite talks to
 * the REAL Hugging Face Hub and a REAL E2B sandbox — actual commits, actual
 * bytes, actual timings. It is SKIPPED unless both env vars are set:
 *
 *   HF_PERF_TOKEN=<write-enabled HF token>
 *   E2B_PERF_KEY=<e2b api key>
 *
 *   npx vitest run src/lib/hf/workspace-perf.real.test.ts
 *
 * A dedicated private dataset repo (`onyxagent-perf-<ts>`) is created for
 * the run and DELETED afterwards — the user's real snapshot repos are never
 * touched.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "@e2b/code-interpreter";
import { HfHubClient } from "./hub-client";
import {
  pushWorkspaceSnapshot,
  retrieveWorkspaceSnapshot,
  listCheckpoints,
  type WorkspaceFsClient,
  type SnapshotPointer,
} from "./workspace-snapshots";

const HF_TOKEN = process.env.HF_PERF_TOKEN ?? "";
const E2B_KEY = process.env.E2B_PERF_KEY ?? "";
const RUN = Boolean(HF_TOKEN && E2B_KEY);

const PRUNE_DIRS = [
  "node_modules", ".git", ".next", ".nuxt", ".output", ".svelte-kit",
  ".turbo", ".vercel", ".cache", ".parcel-cache", ".mypy_cache",
  ".pytest_cache", ".ruff_cache", "dist", "build", "out", "coverage",
  "tmp", "temp", ".tmp", "__pycache__", ".venv", "venv", "env", ".idea",
  ".gradle", "target", ".terraform",
];
const PRUNE = PRUNE_DIRS.map((d) => `-name ${d}`).join(" -o ");

/** WorkspaceFsClient over the raw E2B SDK — the same operations the app's
 *  /api/sandbox route exposes. */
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
      // Mirrors the app route: 8-way parallel files.read.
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
      try {
        const b64 = Buffer.from(code, "utf-8").toString("base64");
        const res = await sb.commands.run(
          `echo '${b64}' | base64 -d | python3 -`,
          { timeoutMs: opts?.timeout ?? 120_000 },
        );
        return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exit_code: res.exitCode ?? 0 };
      } catch (e) {
        return { stdout: "", stderr: e instanceof Error ? e.message : String(e), exit_code: 1 };
      }
    },
    async batchWriteBytes(list: Array<{ path: string; base64: string }>) {
      // Mirrors the app route: 8-way parallel files.write.
      let written = 0;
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
              written++;
            } catch (e) {
              errors.push({ path: f.path, error: e instanceof Error ? e.message : String(e) });
            }
          }
        }),
      );
      return { written, errors };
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

describe.skipIf(!RUN)("v3 engine — REAL Hub + REAL E2B performance suite", () => {
  let sb: Sandbox;
  let hf: HfHubClient;
  let repoId: string;
  const e2bFs = () => fsClient(sb);

  beforeAll(async () => {
    // 1. Whoami → a dedicated private perf repo for this run.
    const probe = new HfHubClient(HF_TOKEN, "none/none");
    const me = await probe.whoami();
    repoId = `${me.name}/onyxagent-perf-${Date.now().toString(36)}`;
    hf = new HfHubClient(HF_TOKEN, repoId);
    await hf.ensureRepo(repoId.split("/")[1] as string);

    // 2. Real E2B sandbox.
    sb = await Sandbox.create({ apiKey: E2B_KEY, timeoutMs: 10 * 60_000 });

    // 3. Seed a realistic dev workspace in ONE python program:
    //    120 source files (~2 KB each) + a 11 MB binary (2 blob parts).
    const seed: Record<string, string> = {};
    for (let i = 0; i < 120; i++) {
      seed[i < 110 ? `src/mod${Math.floor(i / 10)}/file${i}.ts` : `docs/note${i - 110}.md`] =
        `// generated file ${i}\n` + `export const value${i} = ${JSON.stringify(`payload-${i}-`.repeat(40))};\n`;
    }
    const b64 = Buffer.from(
      "import base64, json, os\n" +
      "files = json.loads(base64.b64decode('" + Buffer.from(JSON.stringify(seed)).toString("base64") + "'))\n" +
      "for p, c in files.items():\n" +
      "    os.makedirs('/home/user/' + os.path.dirname(p), exist_ok=True)\n" +
      "    open('/home/user/' + p, 'w').write(c)\n" +
      "open('/home/user/big.bin', 'wb').write(b'x' * (11 * 1024 * 1024))\n" +
      "print('SEEDED')\n",
      "utf-8",
    ).toString("base64");
    const seeded = await sb.commands.run(`echo '${b64}' | base64 -d | python3 -`, { timeoutMs: 120_000 });
    if (!seeded.stdout?.includes("SEEDED")) throw new Error("sandbox seeding failed");
  }, 600_000);

  afterAll(async () => {
    try { await sb?.kill(); } catch { /* already down */ }
    try {
      await fetch("https://huggingface.co/api/repos/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${HF_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "dataset", name: repoId.split("/")[1] }),
      });
    } catch { /* best-effort cleanup */ }
  }, 120_000);

  it("first push of a 121-file workspace (incl. an 11 MB file) completes < 30s", async () => {
    const t0 = Date.now();
    const res = await pushWorkspaceSnapshot({ e2b: e2bFs(), hf, source: "manual", sessionId: "perf-test" });
    const secs = (Date.now() - t0) / 1000;

    expect(res.errors).toEqual([]);
    expect(res.status).toBe("success");
    expect(res.snapshotActivated).toBe(true);
    // 120 seeded sources + the 11 MB binary (2 parts) + any sandbox template
    // files that survive the ignore rules — structural, not absolute counts.
    expect(res.filesTotal).toBeGreaterThanOrEqual(121);
    expect(res.blobsUploaded).toBe(res.blobsExpected);
    expect(res.blobsVerified).toBe(res.blobsExpected);
    console.log(`[perf] first push: ${secs.toFixed(1)}s (${res.filesTotal} files, ${res.blobsExpected} blobs)`, JSON.stringify(res.metrics));
    expect(secs).toBeLessThan(30);

    // Unified storage: NO top-level blobs/ — everything inside snapshots/.
    // (The Hub tree API lists root children as directory entries whose
    // path has NO trailing slash.)
    const root = await hf.listTree("");
    expect(root.some((e) => e.path === "blobs" || e.path.startsWith("blobs/"))).toBe(false);
    expect(root.some((e) => e.path === "snapshots" || e.path.startsWith("snapshots/"))).toBe(true);

    const pointer = await hf.getJson<SnapshotPointer>("pointer.json");
    expect(pointer?.snapshotId).toBe(res.snapshotId);
  }, 300_000);

  it("no-change push: already_up_to_date, metadata-only, < 15s", async () => {
    const t0 = Date.now();
    const res = await pushWorkspaceSnapshot({ e2b: e2bFs(), hf, source: "auto" });
    const secs = (Date.now() - t0) / 1000;
    expect(res.status).toBe("already_up_to_date");
    expect(res.blobsUploaded).toBe(0);
    console.log(`[perf] no-change push: ${secs.toFixed(1)}s`);
    expect(secs).toBeLessThan(15);
  }, 300_000);

  it("10-file modification push: incremental, only changed blobs uploaded, < 30s", async () => {
    // Modify 10 files in the sandbox.
    const b64 = Buffer.from(
      "import base64\n" +
      "b = base64.b64decode('" + Buffer.from("MODIFIED-CONTENT-v2").toString("base64") + "')\n" +
      "for i in range(10):\n" +
      "    p = f'/home/user/src/mod0/file{i}.ts'\n" +
      "    open(p, 'ab').write(b)\n" +
      "print('OK')\n",
      "utf-8",
    ).toString("base64");
    await sb.commands.run(`echo '${b64}' | base64 -d | python3 -`);

    const t0 = Date.now();
    const res = await pushWorkspaceSnapshot({ e2b: e2bFs(), hf, source: "auto" });
    const secs = (Date.now() - t0) / 1000;
    expect(res.status).toBe("success");
    expect(res.filesChanged).toBe(10);
    expect(res.blobsUploaded).toBe(10); // ONLY the modified files
    console.log(`[perf] 10-file incremental push: ${secs.toFixed(1)}s`, JSON.stringify(res.metrics));
    expect(secs).toBeLessThan(30);
  }, 300_000);

  it("rename push: zero blob uploads (content inherited), < 30s", async () => {
    await sb.commands.run("mv /home/user/src/mod1/file10.ts /home/user/src/mod1/file10-renamed.ts");
    const res = await pushWorkspaceSnapshot({ e2b: e2bFs(), hf, source: "auto" });
    expect(res.status).toBe("success");
    expect(res.blobsUploaded).toBe(0);
    expect(res.blobsReused).toBe(1);
    console.log(`[perf] rename push: ${(res.durationMs / 1000).toFixed(1)}s (0 blobs uploaded)`);
    expect(res.durationMs).toBeLessThan(30_000);
  }, 300_000);

  it("delete push: recorded, no blob churn, < 30s", async () => {
    await sb.commands.run("rm /home/user/docs/note0.md");
    const res = await pushWorkspaceSnapshot({ e2b: e2bFs(), hf, source: "auto" });
    expect(res.status).toBe("success");
    expect(res.blobsUploaded).toBe(0);
    const { rows } = await listCheckpoints(hf);
    expect(rows[0]?.deletedFiles).toBe(1);
    console.log(`[perf] delete push: ${(res.durationMs / 1000).toFixed(1)}s`);
    expect(res.durationMs).toBeLessThan(30_000);
  }, 300_000);

  it("restore into a FRESH sandbox: every file recovered + verified, < 30s", async () => {
    const fresh = await Sandbox.create({ apiKey: E2B_KEY, timeoutMs: 10 * 60_000 });
    try {
      const t0 = Date.now();
      const res = await retrieveWorkspaceSnapshot({ e2b: fsClient(fresh), hf });
      const secs = (Date.now() - t0) / 1000;
      console.log(`[perf] full restore: ${secs.toFixed(1)}s`, JSON.stringify({ ...res, metrics: res.metrics, errors: res.errors }));
      if (res.status !== "success") {
        // Diagnose: raw SDK listing right after the engine's verify walk.
        const raw = await fresh.files.list("/home/user", { depth: 64 });
        console.log(`[perf-diag] raw files.list: ${raw.filter((e) => e.type === "file").length} files`);
        const rawFind = await fresh.commands.run("find /home/user -type f | wc -l");
        console.log(`[perf-diag] raw find: ${rawFind.stdout?.trim()} files`);
      }
      expect(res.status).toBe("success");
      expect(res.filesVerified).toBe(res.filesTotal);
      const big = await fresh.commands.run("stat -c %s /home/user/big.bin");
      expect(big.stdout?.trim()).toBe(String(11 * 1024 * 1024));
      console.log(`[perf] full restore verified ${res.filesVerified} files in ${secs.toFixed(1)}s`);
      expect(secs).toBeLessThan(30);
    } finally {
      await fresh.kill();
    }
  }, 300_000);
});
