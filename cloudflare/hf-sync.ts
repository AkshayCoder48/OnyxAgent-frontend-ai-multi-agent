import type { WorkerEnv, WorkspaceIndex } from "./types";

const HF_BASE = "https://huggingface.co";
const DEFAULT_HF_REPO_NAME = "onyxagent-workspace";
const WORKSPACE_TTL_SECONDS = 60 * 60 * 24 * 30;

export const wsIndexKey = (workspaceId: string) => `ws:idx:${workspaceId}`;
export const wsFileKey = (workspaceId: string, relPath: string) =>
  `ws:file:${workspaceId}:${relPath}`;

export function normalizeRelPath(raw: string): string {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^\/home\/user\/+/, "");
  cleaned = cleaned.replace(/^\/home\/user$/, "");
  cleaned = cleaned.replace(/^\/+/, "");
  cleaned = cleaned.replace(/^\.\//, "");
  if (!cleaned || cleaned === ".") {
    throw new Error("Path is required");
  }
  if (cleaned.split("/").some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid relative workspace path: ${raw}`);
  }
  return cleaned;
}

export async function sha256Hex(content: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function encodeBase64Utf8(content: string): string {
  const bytes = new TextEncoder().encode(content);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

export async function getWorkspaceIndex(env: WorkerEnv, workspaceId: string): Promise<WorkspaceIndex> {
  const existing = await env.AGENT_STATE.get<WorkspaceIndex>(wsIndexKey(workspaceId), "json");
  if (existing) return existing;
  return {
    workspaceId,
    files: {},
    dirs: [],
    lastSnapshotId: null,
    updatedAt: Date.now(),
  };
}

export async function saveWorkspaceIndex(env: WorkerEnv, index: WorkspaceIndex): Promise<void> {
  index.updatedAt = Date.now();
  await env.AGENT_STATE.put(wsIndexKey(index.workspaceId), JSON.stringify(index), {
    expirationTtl: WORKSPACE_TTL_SECONDS,
  });
}

export async function readWorkspaceFile(
  env: WorkerEnv,
  workspaceId: string,
  relPath: string,
): Promise<string | null> {
  const norm = normalizeRelPath(relPath);
  return env.AGENT_STATE.get(wsFileKey(workspaceId, norm), "text");
}

export async function writeWorkspaceFile(
  env: WorkerEnv,
  workspaceId: string,
  relPath: string,
  content: string,
): Promise<{ path: string; size: number; sha256: string }> {
  const norm = normalizeRelPath(relPath);
  const sha = await sha256Hex(content);
  const size = new TextEncoder().encode(content).byteLength;
  const index = await getWorkspaceIndex(env, workspaceId);
  index.files[norm] = {
    path: norm,
    size,
    updatedAt: Date.now(),
    sha256: sha,
  };
  await Promise.all([
    env.AGENT_STATE.put(wsFileKey(workspaceId, norm), content, {
      expirationTtl: WORKSPACE_TTL_SECONDS,
    }),
    saveWorkspaceIndex(env, index),
  ]);
  return { path: norm, size, sha256: sha };
}

export async function deleteWorkspaceFile(
  env: WorkerEnv,
  workspaceId: string,
  relPath: string,
): Promise<void> {
  const norm = normalizeRelPath(relPath);
  const index = await getWorkspaceIndex(env, workspaceId);
  delete index.files[norm];
  await Promise.all([
    env.AGENT_STATE.delete(wsFileKey(workspaceId, norm)),
    saveWorkspaceIndex(env, index),
  ]);
}

async function resolveHfRepo(hfToken: string, explicitRepo?: string | null): Promise<string> {
  const cleaned = (explicitRepo ?? "").trim();
  if (cleaned && cleaned.includes("/")) return cleaned;
  const whoamiRes = await fetch(`${HF_BASE}/api/whoami-v2`, {
    headers: { authorization: `Bearer ${hfToken}` },
    // Bounded: an unbounded HF call stalled the whole slice (and with it
    // the completion path) forever.
    signal: AbortSignal.timeout(30_000),
  });
  if (!whoamiRes.ok) {
    throw new Error(`Hugging Face auth check failed (${whoamiRes.status})`);
  }
  const whoami = (await whoamiRes.json()) as { name?: string };
  const user = (whoami.name ?? "").trim();
  if (!user) throw new Error("Hugging Face whoami did not return username");
  return `${user}/${cleaned || DEFAULT_HF_REPO_NAME}`;
}

export async function restoreFromHuggingFaceIfNeeded(
  env: WorkerEnv,
  workspaceId: string,
  explicitRepo?: string | null,
): Promise<{ restored: boolean; filesRestored: number; snapshotId: string | null }> {
  const hfToken = env.HF_TOKEN?.trim();
  if (!hfToken) {
    return { restored: false, filesRestored: 0, snapshotId: null };
  }
  const index = await getWorkspaceIndex(env, workspaceId);
  if (Object.keys(index.files).length > 0) {
    return { restored: false, filesRestored: 0, snapshotId: index.lastSnapshotId ?? null };
  }

  try {
    const repo = await resolveHfRepo(hfToken, explicitRepo);
    const prefix = `workspaces/${workspaceId}`;
    const treeRes = await fetch(
      `${HF_BASE}/api/datasets/${repo}/tree/main/${encodeURIComponent(prefix)}?recursive=true`,
      { headers: { authorization: `Bearer ${hfToken}` }, signal: AbortSignal.timeout(30_000) },
    );
    if (!treeRes.ok) {
      return { restored: false, filesRestored: 0, snapshotId: null };
    }
    const items = (await treeRes.json()) as Array<{ type?: string; path?: string; size?: number }>;
    const fileItems = items.filter((item) => item.type === "file" && typeof item.path === "string");
    let count = 0;
    for (const item of fileItems.slice(0, 120)) {
      const fullPath = item.path!;
      const rel = fullPath.startsWith(`${prefix}/`) ? fullPath.slice(prefix.length + 1) : fullPath;
      if (!rel || rel.includes("..")) continue;
      const rawRes = await fetch(`${HF_BASE}/datasets/${repo}/resolve/main/${fullPath}`, {
        headers: { authorization: `Bearer ${hfToken}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!rawRes.ok) continue;
      const text = await rawRes.text();
      await writeWorkspaceFile(env, workspaceId, rel, text);
      count += 1;
    }
    const snapshotId = count > 0 ? `hf_restore_${Date.now()}` : null;
    if (snapshotId) {
      const refreshed = await getWorkspaceIndex(env, workspaceId);
      refreshed.lastSnapshotId = snapshotId;
      await saveWorkspaceIndex(env, refreshed);
    }
    return { restored: count > 0, filesRestored: count, snapshotId };
  } catch {
    return { restored: false, filesRestored: 0, snapshotId: null };
  }
}

export async function pushToHuggingFaceSnapshot(
  env: WorkerEnv,
  workspaceId: string,
  opts: { explicitRepo?: string | null; jobId?: string; summary?: string } = {},
): Promise<{ ok: boolean; snapshotId: string | null; filesCommitted: number; error?: string }> {
  const hfToken = env.HF_TOKEN?.trim();
  if (!hfToken) {
    return { ok: false, snapshotId: null, filesCommitted: 0, error: "not_configured" };
  }
  const index = await getWorkspaceIndex(env, workspaceId);
  const paths = Object.keys(index.files);
  if (paths.length === 0) {
    return { ok: true, snapshotId: index.lastSnapshotId ?? null, filesCommitted: 0 };
  }

  try {
    const repo = await resolveHfRepo(hfToken, opts.explicitRepo);
    await fetch(`${HF_BASE}/api/repos/create`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hfToken}`,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        type: "dataset",
        name: repo.split("/")[1] || DEFAULT_HF_REPO_NAME,
        private: true,
      }),
    }).catch(() => {});

    const lines: string[] = [
      JSON.stringify({
        key: "header",
        value: {
          summary: opts.summary || `Onyx Cloudflare Worker checkpoint (${opts.jobId || workspaceId})`,
        },
      }),
    ];

    let committed = 0;
    for (const rel of paths.slice(0, 120)) {
      const content = await readWorkspaceFile(env, workspaceId, rel);
      if (content === null) continue;
      lines.push(
        JSON.stringify({
          key: "file",
          value: {
            content: encodeBase64Utf8(content),
            path: `workspaces/${workspaceId}/${rel}`,
            encoding: "base64",
          },
        }),
      );
      committed += 1;
    }

    if (committed === 0) {
      return { ok: true, snapshotId: index.lastSnapshotId ?? null, filesCommitted: 0 };
    }

    const commitRes = await fetch(`${HF_BASE}/api/datasets/${repo}/commit/main`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hfToken}`,
        "content-type": "application/x-ndjson",
      },
      body: lines.join("\n"),
      // Snapshot commits upload the whole workspace — generous, but FINITE.
      signal: AbortSignal.timeout(120_000),
    });

    if (!commitRes.ok) {
      const body = await commitRes.text().catch(() => "");
      return {
        ok: false,
        snapshotId: null,
        filesCommitted: 0,
        error: `HF commit failed (${commitRes.status}): ${body.slice(0, 200)}`,
      };
    }

    const parsed = (await commitRes.json().catch(() => ({}))) as { commitOid?: string };
    const snapshotId = parsed.commitOid || `hf_${Date.now()}`;
    index.lastSnapshotId = snapshotId;
    await saveWorkspaceIndex(env, index);
    return { ok: true, snapshotId, filesCommitted: committed };
  } catch (err) {
    return {
      ok: false,
      snapshotId: null,
      filesCommitted: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
