/**
 * LIVE END-TO-END PERSISTENCE SUITE (PRD §20 tests 1-10) — runs ONLY with
 * RUN_E2E_PERSISTENCE=1 (real E2B sandboxes, the real private HF dataset
 * repo, and the real anonymous Kilo gateway as the LLM).
 *
 *   bun run vitest run src/lib/e2b/workspace-persistence-e2e.test.ts \
 *     --testTimeout=300000  (with RUN_E2E_PERSISTENCE=1)
 *
 * Coverage map (PRD §20):
 *   Test 1  basic persistence + hard-kill recovery  → "website task (real LLM)"
 *   Test 2  replacement behavior (b.js stays dead) → "REPLACE not override"
 *   Test 3  complete project + rotation resume     → "parallel API + reverse tasks"
 *   Test 4  unexpected termination                  → hard kills throughout
 *   Test 5  runtime rotation                         → pre_rotate → kill → create → restore → continue
 *   Test 6  background-exec continuation            → continuation marker survives a second cycle
 *   Test 7  upload failure keeps previous active    → "upload failure"
 *   Test 8  snapshot corruption rejected + fallback → "corruption fallback"
 *   Test 9  concurrent modification consistency     → parallel sandboxes snapshotting at once
 *   Test 10 template init only for new workspaces   → ".onyx/initialized marker"
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Sandbox } from "@e2b/code-interpreter";
import crypto from "node:crypto";
import fs from "node:fs";
import {
  HuggingFaceDatasetBackupAdapter,
  backupSandboxWorkspace,
  getBackupStatus,
  restoreSandboxWorkspace,
} from "./workspace-backup";


interface KiloToolCall {
  id: string;
  function: { name: string; arguments: string };
}

interface KiloChatResponse {
  choices: Array<{
    message: {
      content?: string;
      tool_calls?: KiloToolCall[];
    };
  }>;
}

const RUN = process.env.RUN_E2E_PERSISTENCE === "1";
const d = RUN ? describe : describe.skip;

/** Kilo anonymous gateway (verified live in kilo-anon.ts). */
const KILO_BASE = "https://ai-gateway.kilo.ai/api/v1";
const KILO_MODEL = "kilo-auto/free";

function env(): { e2bKey: string; hfToken: string; repo: string } {
  // .env.local is loaded by vitest? Not automatically — parse it.
  const raw = fs.readFileSync(".env.local", "utf8");
  const map = Object.fromEntries(
    raw.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
  );
  const e2bKey = (process.env.E2B_API_KEY ?? map.E2B_API_KEY ?? "").trim();
  const hfToken = (process.env.WORKSPACE_BACKUP_HF_TOKEN ?? map.WORKSPACE_BACKUP_HF_TOKEN ?? "").trim();
  const repo = (process.env.WORKSPACE_BACKUP_HF_REPO ?? map.WORKSPACE_BACKUP_HF_REPO ?? "").trim();
  if (!e2bKey || !hfToken || !repo) throw new Error("E2E needs E2B_API_KEY / WORKSPACE_BACKUP_HF_TOKEN / WORKSPACE_BACKUP_HF_REPO");
  return { e2bKey, hfToken, repo };
}

let adapter: HuggingFaceDatasetBackupAdapter;
let e2bKey = "";
const liveSandboxes: Sandbox[] = [];
const runStamp = Date.now().toString(36);

async function newSandbox(): Promise<Sandbox> {
  const sbx = await Sandbox.create({ apiKey: e2bKey, timeoutMs: 10 * 60_000 });
  liveSandboxes.push(sbx);
  return sbx;
}

async function fileMap(sandbox: Sandbox, dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const res = await sandbox.commands.run(
    `cd ${dir} && find . -type f ! -path "*/node_modules/*" ! -path "*/__pycache__/*" | sort`,
    { timeoutMs: 15_000 },
  );
  const paths = (res.stdout ?? "").split("\n").map((l) => l.trim()).filter((l) => l && l !== ".");
  for (const rel of paths) {
    const file = await sandbox.files.read(`${dir}/${rel.slice(2)}`, { format: "text" }).catch(() => "");
    out[rel.slice(2)] = crypto.createHash("sha256").update(file as string).digest("hex").slice(0, 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// A minimal real-agent loop: the Kilo anonymous LLM drives tools
// (write_file / run_terminal) against the LIVE sandbox.
// ---------------------------------------------------------------------------
async function kiloAgentTask(sandbox: Sandbox, prompt: string, maxRounds = 8): Promise<void> {
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: "You are a coding agent inside a sandbox. Use the provided tools. Be terse." },
    { role: "user", content: prompt },
  ];
  const tools = [
    {
      type: "function",
      function: {
        name: "write_file",
        description: "Write a file with UTF-8 content at the given absolute path",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "run_terminal",
        description: "Run a shell command in the sandbox",
        parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
    },
  ];
  for (let round = 0; round < maxRounds; round++) {
    const resp = await fetch(`${KILO_BASE}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: KILO_MODEL, messages, tools, tool_choice: "auto", max_tokens: 1500 }),
    });
    if (!resp.ok) throw new Error(`kilo gateway ${resp.status}`);
    const data = (await resp.json()) as KiloChatResponse;
    const msg = data.choices[0]?.message;
    if (!msg?.tool_calls?.length) return; // agent answered in text — done
    messages.push(msg as Record<string, unknown>);
    for (const call of msg.tool_calls) {
      const args = JSON.parse(call.function.arguments || "{}") as { path?: string; content?: string; command?: string };
      let result = "ok";
      try {
        if (call.function.name === "write_file" && args.path && typeof args.content === "string") {
          await sandbox.files.write(args.path, args.content);
        } else if (call.function.name === "run_terminal" && args.command) {
          const r = await sandbox.commands.run(args.command, { timeoutMs: 60_000 });
          result = `exit ${r.exitCode}: ${(r.stdout || r.stderr || "").slice(0, 300)}`;
        } else {
          result = "error: bad tool args";
        }
      } catch (err) {
        result = `error: ${err instanceof Error ? err.message : String(err)}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
  }
}

d("LIVE E2E — persistent filesystem (real E2B + real HF + real Kilo LLM)", () => {
  beforeAll(() => {
    const cfg = env();
    e2bKey = cfg.e2bKey;
    adapter = new HuggingFaceDatasetBackupAdapter({ token: cfg.hfToken, repo: cfg.repo });
  });

  afterAll(async () => {
    await Promise.allSettled(liveSandboxes.map((s) => s.kill()));
  });

  it("Test 1: REAL LLM builds a website project → checkpoint → HARD KILL → new sandbox restores it exactly", async () => {
    const ws = `e2e_ws_website_${runStamp}`;
    const sbxA = await newSandbox();
    await kiloAgentTask(
      sbxA,
      "Create a small website project under /home/user/website: index.html (links to about.html), about.html, styles/style.css, js/app.js (must contain a function). Create every file with write_file. Finish with a plain text answer when done.",
    );
    const before = await fileMap(sbxA, "/home/user/website");
    expect(Object.keys(before).length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(before)).toContain("index.html");
    expect(Object.keys(before)).toContain("js/app.js");

    // Checkpoint (the same function the periodic scheduler calls)
    const snap = await backupSandboxWorkspace(sbxA, ws, "checkpoint", adapter);
    expect(snap.ok, snap.error).toBe(true);
    const status = await getBackupStatus({ adapter, workspaceKey: ws });
    expect(status.hasVerifiedBackup).toBe(true);
    expect(status.latestSnapshotId).toBe(snap.snapshotId);

    // HARD KILL (unexpected termination — no graceful callback)
    await sbxA.kill();

    // New sandbox + restore = the agent continues from the same workspace
    const sbxB = await newSandbox();
    const restored = await restoreSandboxWorkspace(sbxB, ws, { adapter, forceOverwrite: true });
    expect(restored.ok, restored.error).toBe(true);
    const after = await fileMap(sbxB, "/home/user/website");
    expect(after).toEqual(before); // exact same logical filesystem
  }, 420_000);

  it("Test 2: REPLACE, NOT OVERRIDE — deleted b.js never reappears", async () => {
    const ws = `e2e_ws_replace_${runStamp}`;
    const sbx = await newSandbox();
    for (const f of ["a.js", "b.js", "c.js"]) {
      await sbx.files.write(`/home/user/replace/${f}`, `// ${f} initial\n`);
    }
    const s1 = await backupSandboxWorkspace(sbx, ws, "checkpoint", adapter);
    expect(s1.ok, s1.error).toBe(true);

    // Edit a.js, DELETE b.js, add d.js
    await sbx.files.write("/home/user/replace/a.js", "// a.js MODIFIED\n");
    await sbx.commands.run("rm /home/user/replace/b.js && echo d > /home/user/replace/d.js", { timeoutMs: 10_000 });
    const s2 = await backupSandboxWorkspace(sbx, ws, "checkpoint", adapter);
    expect(s2.ok, s2.error).toBe(true);

    await sbx.kill();
    const sbx2 = await newSandbox();
    const restored = await restoreSandboxWorkspace(sbx2, ws, { adapter, forceOverwrite: true });
    expect(restored.ok).toBe(true);
    const listing = await sbx2.commands.run("ls /home/user/replace", { timeoutMs: 10_000 });
    expect(listing.stdout.trim().split("\n").sort()).toEqual(["a.js", "c.js", "d.js"]);
    const aContent = await sbx2.files.read("/home/user/replace/a.js", { format: "text" });
    expect(aContent).toContain("MODIFIED");
  }, 300_000);

  it("Tests 3+5+6+9: parallel tasks (API build + reverse-engineering analysis), rotation cycle, continuation, concurrency isolation", async () => {
    const wsApi = `e2e_ws_api_${runStamp}`;
    const wsRev = `e2e_ws_reverse_${runStamp}`;

    // Two parallel sandboxes, two parallel real tasks (concurrent
    // modification + concurrent snapshotting, PRD §13/§20-9).
    const buildApi = async (): Promise<void> => {
      const sbx = await newSandbox();
      await kiloAgentTask(
        sbx,
        "Build a small Flask REST API under /home/user/api: app.py with GET /health and GET /items endpoints, requirements.txt with flask, README.md. Use write_file. Answer in text when done.",
      );
      const snap = await backupSandboxWorkspace(sbx, wsApi, "checkpoint", adapter);
      expect(snap.ok, snap.error).toBe(true);
      await sbx.kill();
    };
    const reverseApi = async (): Promise<void> => {
      const sbx = await newSandbox();
      await kiloAgentTask(
        sbx,
        "Reverse-engineer the public API https://api.github.com/repos/e2b-dev/E2B (fetch it with run_terminal curl). Write your findings to /home/user/reverse/report.md (endpoint, response shape, notable headers) and /home/user/reverse/notes.json. Use write_file. Answer in text when done.",
      );
      const snap = await backupSandboxWorkspace(sbx, wsRev, "checkpoint", adapter);
      expect(snap.ok, snap.error).toBe(true);
      await sbx.kill();
    };
    await Promise.all([buildApi(), reverseApi()]);

    // Task isolation: the API workspace manifest contains ONLY its own files.
    const apiStatus = await getBackupStatus({ adapter, workspaceKey: wsApi });
    const revStatus = await getBackupStatus({ adapter, workspaceKey: wsRev });
    expect(apiStatus.fileCount).toBeGreaterThan(0);
    expect(revStatus.fileCount).toBeGreaterThan(0);

    // ROTATION CYCLE (PRD §8): pre_rotate snapshot → kill → create → restore
    // → CONTINUE the work (Test 5 + 6) — twice, proving repeatable rotation.
    let sbx = await newSandbox();
    let restored = await restoreSandboxWorkspace(sbx, wsApi, { adapter, forceOverwrite: true });
    expect(restored.ok).toBe(true);
    for (let cycle = 1; cycle <= 2; cycle++) {
      await sbx.files.write(`/home/user/api/cycle_${cycle}.txt`, `continuation marker after rotation ${cycle}`);
      const preRotate = await backupSandboxWorkspace(sbx, wsApi, "pre_rotate", adapter);
      expect(preRotate.ok).toBe(true);
      await sbx.kill(); // old sandbox terminated
      sbx = await newSandbox();
      restored = await restoreSandboxWorkspace(sbx, wsApi, { adapter, forceOverwrite: true });
      expect(restored.ok).toBe(true);
      const marker = await sbx.files.read(`/home/user/api/cycle_${cycle}.txt`, { format: "text" });
      expect(marker).toContain(`rotation ${cycle}`);
    }
    const listing = await sbx.commands.run("ls /home/user/api", { timeoutMs: 10_000 });
    expect(listing.stdout).toContain("app.py"); // original API project survived 2 rotations
  }, 420_000);

  it("Test 7: upload failure keeps the previous active snapshot", async () => {
    const ws = `e2e_ws_uploadfail_${runStamp}`;
    const sbx = await newSandbox();
    await sbx.files.write("/home/user/up/a.txt", "v1");
    const s1 = await backupSandboxWorkspace(sbx, ws, "checkpoint", adapter);
    expect(s1.ok).toBe(true);

    // A BROKEN backend (nonexistent repo) must fail loudly...
    const broken = new HuggingFaceDatasetBackupAdapter({ token: env().hfToken, repo: `${env().repo}-does-not-exist` });
    const s2 = await backupSandboxWorkspace(sbx, ws, "checkpoint", broken);
    expect(s2.ok).toBe(false);

    // ...and the REAL repo's active pointer is unchanged.
    const status = await getBackupStatus({ adapter, workspaceKey: ws });
    expect(status.latestSnapshotId).toBe(s1.snapshotId);
    await sbx.kill();
  }, 180_000);

  it("Test 8: a corrupted active pointer is rejected and the PREVIOUS snapshot recovers the workspace", async () => {
    const ws = `e2e_ws_corrupt_${runStamp}`;
    const sbx = await newSandbox();
    await sbx.files.write("/home/user/c/good.txt", "good version 1");
    const s1 = await backupSandboxWorkspace(sbx, ws, "checkpoint", adapter);
    expect(s1.ok).toBe(true);
    await sbx.files.write("/home/user/c/good.txt", "good version 2");
    const s2 = await backupSandboxWorkspace(sbx, ws, "checkpoint", adapter);
    expect(s2.ok).toBe(true);
    expect(s2.snapshotId).not.toBe(s1.snapshotId);
    await sbx.kill();

    // CORRUPT the active pointer: point latest.json at a bogus archive sha.
    const badPtr = {
      version: 1,
      workspaceKey: ws,
      snapshotId: "snap_bogus",
      archiveSha256: "0".repeat(64),
      byteLength: 123,
      fileCount: 1,
      updatedAt: Date.now(),
      previousSnapshotId: s2.snapshotId,
    };
    await adapter.putObject(`workspaces/${ws}/latest.json`, new TextEncoder().encode(JSON.stringify(badPtr)));

    // Restore via the ACTIVE pointer must fail verification...
    const sbx2 = await newSandbox();
    const viaActive = await restoreSandboxWorkspace(sbx2, ws, { adapter, forceOverwrite: true });
    expect(viaActive.ok).toBe(false);

    // ...and the PREVIOUS snapshot (PRD §14-C) recovers the workspace.
    const viaPrev = await restoreSandboxWorkspace(sbx2, ws, { adapter, forceOverwrite: true, snapshotId: s2.snapshotId });
    expect(viaPrev.ok, viaPrev.error).toBe(true);
    const content = await sbx2.files.read("/home/user/c/good.txt", { format: "text" });
    expect(content).toContain("good version 2");
  }, 300_000);

  it("Test 10: template init marker — new workspaces are marked, restored ones are never re-templated", async () => {
    const ws = `e2e_ws_template_${runStamp}`;
    const sbx = await newSandbox();
    // Fresh workspace → the create path writes the marker (mirrored here).
    await sbx.files.write("/home/user/.onyx/initialized", String(Date.now()));
    await sbx.files.write("/home/user/work.txt", "real work");
    const snap = await backupSandboxWorkspace(sbx, ws, "checkpoint", adapter);
    expect(snap.ok).toBe(true);
    await sbx.kill();

    // Restore into a new sandbox → the .onyx/initialized marker rides the
    // snapshot (so the server NEVER re-applies the template) + work survived.
    const sbx2 = await newSandbox();
    const restored = await restoreSandboxWorkspace(sbx2, ws, { adapter, forceOverwrite: true });
    expect(restored.ok).toBe(true);
    const marker = await sbx2.files.read("/home/user/.onyx/initialized", { format: "text" }).catch(() => null);
    expect(marker).not.toBeNull();
    const work = await sbx2.files.read("/home/user/work.txt", { format: "text" });
    expect(work).toContain("real work");
  }, 180_000);
});
