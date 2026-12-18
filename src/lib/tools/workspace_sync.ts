"use client";

/**
 * Persistent workspace tools — `push_workspace` + `retrieve_workspace`.
 *
 * PRD "Onyx Agent Persistent Filesystem": the COMPLETE E2B workspace is
 * snapshotted to durable storage via the SAME engine as automatic
 * checkpointing (`/api/sandbox` actions `backup_snapshot` /
 * `backup_restore` / `backup_status` → workspace-backup.ts → the
 * configured backend: BYOK Hugging Face, server HF env, R2 or local).
 * No independent persistence system — one engine, one identity
 * (conversation-scoped workspace key), one snapshot history.
 *
 * SECURITY MODEL (PRD §13): no credential is part of the tool schema, the
 * arguments, the system prompt or the result. The E2B key resolves from
 * the encrypted settings store; BYOK HF credentials ride the request
 * body from the browser vault (see lib/e2b/backup-creds.ts) and are
 * never exposed to the model. Server-side fallback (env config) applies
 * automatically when the user has no BYOK pair.
 *
 * The browser-side SKILLS cloud sync (OnyxBase) still piggybacks on
 * push_workspace — skills live outside the sandbox, so they cannot ride
 * the workspace archive.
 */

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import { getBackupCreds } from "@/lib/e2b/backup-creds";
import {
  pushSkillsToCloud,
  toSummary as skillsSummary,
  type SkillsPushSummary,
} from "@/lib/onyxbase/skills-sync";

const NO_E2B_MESSAGE =
  "Workspace persistence requires an E2B Sandbox API key. Add one in Settings → API Keys.";

/** Shared-engine result shapes (subset of BackupCommitResult /
 *  restoreSandboxWorkspace returns from workspace-backup.ts). */
interface PushEngineResult {
  ok: boolean;
  configured: boolean;
  backend: string;
  snapshotId: string | null;
  byteLength: number;
  fileCount: number;
  noOp?: boolean;
  wipedWorkspace?: boolean;
  error?: string;
}
interface RetrieveEngineResult {
  ok: boolean;
  restored: boolean;
  verified: boolean;
  configured: boolean;
  backend: string;
  snapshotId: string | null;
  restoredCount: number;
  skippedNewerCount: number;
  error?: string;
}
interface StatusEngineResult {
  configured: boolean;
  backend: string;
  hasVerifiedBackup: boolean;
  latestSnapshotId: string | null;
  previousSnapshotId?: string | null;
  fileCount?: number;
  byteLength?: number;
  updatedAt?: string | null;
}

async function callSandboxEngine<T>(
  sbx: { apiKey: string; conversationId: string | null; mode: "shared" | "separate" },
  action: "backup_snapshot" | "backup_restore" | "backup_status",
  args: Record<string, unknown> = {},
): Promise<{ status: number; data: T }> {
  const creds = await getBackupCreds();
  const res = await fetch("/api/sandbox", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      apiKey: sbx.apiKey,
      action,
      args,
      conversationId: sbx.conversationId,
      sandboxMode: sbx.mode,
      // BYOK workspace-persistence credentials (Settings → API Keys →
      // Hugging Face); the server env config is the fallback.
      ...creds,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

/** Best-effort skills cloud sync (browser-side, OnyxBase) — never
 *  aborts the workspace push, never blocks it. */
async function pushSkillsSidecar(
  ctx: Parameters<Parameters<typeof registerTool>[3]>[1],
): Promise<SkillsPushSummary | undefined> {
  try {
    const { settingsService } = await import("@/lib/services");
    const { useAuthStore } = await import("@/stores");
    const userId = ctx.userId || useAuthStore.getState().user?.id;
    if (!userId) return undefined;
    const key = await settingsService.getDecryptedOnyxBaseApiKey(userId);
    if (!key || !key.trim()) return undefined; // skills sync is optional
    const { OnyxBaseKV, resolveOnyxBaseUrl } = await import("@/lib/onyxbase/kv-client");
    const kv = new OnyxBaseKV(key, resolveOnyxBaseUrl(null));
    const r = await pushSkillsToCloud(userId, {
      kv,
      signal: ctx.signal,
      onStage: (detail) => ctx.onToolOutput?.("", detail, "stdout"),
    });
    const summary = skillsSummary(r);
    if (r.pushed + r.unchanged > 0) {
      ctx.onToolOutput?.(
        "",
        `Skills cloud sync: ${r.pushed} pushed, ${r.unchanged} unchanged${r.failed ? `, ${r.failed} failed` : ""}`,
        "stdout",
      );
    }
    return summary;
  } catch {
    return undefined;
  }
}

registerTool(
  "push_workspace",
  `Persist the current workspace to durable storage as a verified, immutable snapshot, and make it the active one (the previous snapshot stays in history for recovery; old snapshots are recycled automatically). Runs through the same engine as automatic checkpointing — this is an EXPLICIT, immediate push for important changes. INCREMENTAL: only files that changed since the last snapshot are uploaded (content-hash dedup) — a normal push takes seconds, not minutes. The push is a FULL LOGICAL REPLACEMENT: files deleted locally stay deleted after any restore. Unchanged workspaces are detected by content hashing and cost nothing (noOp). WIPE GUARD: if the workspace is EMPTY while the active snapshot holds files, the push is REFUSED (wipedWorkspace=true) — call retrieve_workspace to restore instead; pass allow_empty=true ONLY when the user explicitly confirms a deliberate wipe. WHEN TO CALL: after substantial milestones, important file operations, project restructuring, or generated outputs when immediate durability matters. Automatic persistence also snapshots after every completed job — this tool supplements it, it does not replace it.`,
  {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description: "Short note about why this snapshot is being taken (recorded in the persistence log).",
      },
      allow_empty: {
        type: "boolean",
        description:
          "Allow an empty workspace to replace a non-empty active snapshot. Default false. Use ONLY with the user's explicit confirmation of a deliberate wipe.",
      },
    },
    additionalProperties: false,
  },
  async (args, ctx) => {
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) {
      return {
        ok: false,
        tool: "push_workspace",
        error: NO_E2B_MESSAGE,
      };
    }
    // Skills ride along (browser-side, independent of E2B availability).
    const skills = await pushSkillsSidecar(ctx);
    try {
      const { status, data } = await callSandboxEngine<PushEngineResult>(sbx, "backup_snapshot", {
        trigger: "manual",
        ...(args.allow_empty === true ? { allowEmpty: true } : {}),
        ...(typeof args.reason === "string" && args.reason.trim()
          ? { reason: args.reason.trim().slice(0, 200) }
          : {}),
      });
      if (status >= 400) {
        return {
          ok: false,
          tool: "push_workspace",
          error: (data as { error?: string })?.error ?? `Push failed (HTTP ${status}).`,
          ...(skills ? { skills } : {}),
        };
      }
      const engine = data as PushEngineResult;
      if (!engine.ok && engine.wipedWorkspace) {
        return {
          ok: false,
          tool: "push_workspace",
          wipedWorkspace: true,
          activeSnapshotId: engine.snapshotId,
          error:
            engine.error ??
            "Wipe guard: the workspace is empty but the active snapshot holds files. Push refused — call retrieve_workspace to restore it.",
          ...(skills ? { skills } : {}),
        };
      }
      if (!engine.ok) {
        return {
          ok: false,
          tool: "push_workspace",
          error: engine.error ?? "Push failed.",
          ...(skills ? { skills } : {}),
        };
      }
      ctx.onToolOutput?.(
        "",
        engine.noOp
          ? "Workspace unchanged since the active snapshot — nothing uploaded (dedup)."
          : `Workspace snapshot ${engine.snapshotId} verified and active: ${engine.fileCount} files, ${Math.round((engine.byteLength ?? 0) / 1024)} KB.`,
        "stdout",
      );
      return {
        ok: true,
        tool: "push_workspace",
        noOp: engine.noOp === true,
        snapshotId: engine.snapshotId,
        fileCount: engine.fileCount,
        byteLength: engine.byteLength,
        backend: engine.backend,
        ...(skills ? { skills } : {}),
      };
    } catch (e) {
      return {
        ok: false,
        tool: "push_workspace",
        error: e instanceof Error ? e.message : "push failed",
        ...(skills ? { skills } : {}),
      };
    }
  },
  false,
  "workspace",
);

registerTool(
  "retrieve_workspace",
  `Restore the correct persistent workspace from durable storage into the current sandbox: locates the latest verified ACTIVE snapshot, downloads and integrity-checks it, and restores the COMPLETE logical filesystem — a full replacement, not a merge (files deleted in the newer snapshot stay deleted). Runs through the same engine as automatic recovery. Use it whenever the workspace looks empty, incomplete, stale or wrong for the current task — do NOT assume an empty workspace means a new task, and do NOT recreate files from guesses before trying this. mode 'check' only reports whether a recoverable snapshot exists; mode 'restore' (default) restores it.`,
  {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["restore", "check"],
        description: "'restore' (default) restores the workspace; 'check' only reports whether a snapshot exists.",
      },
      reason: {
        type: "string",
        description: "Short note about why the workspace is being retrieved (e.g. 'workspace appears empty after sandbox reset').",
      },
    },
    additionalProperties: false,
  },
  async (args, ctx) => {
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) {
      return {
        ok: false,
        tool: "retrieve_workspace",
        error: NO_E2B_MESSAGE,
      };
    }
    const mode = args.mode === "check" ? "check" : "restore";
    try {
      if (mode === "check") {
        const { data } = await callSandboxEngine<StatusEngineResult>(sbx, "backup_status");
        return {
          ok: true,
          tool: "retrieve_workspace",
          mode: "check",
          hasVerifiedBackup: data.hasVerifiedBackup === true,
          snapshotId: data.latestSnapshotId ?? null,
          fileCount: data.fileCount ?? 0,
          backend: data.backend,
          updatedAt: data.updatedAt ?? null,
        };
      }
      const { status, data } = await callSandboxEngine<RetrieveEngineResult>(sbx, "backup_restore", {
        // Full logical replacement (PRD §3.2): never merge stale local
        // files into the restored snapshot.
        forceOverwrite: true,
      });
      if (status >= 400) {
        return {
          ok: false,
          tool: "retrieve_workspace",
          error: (data as { error?: string })?.error ?? `Restore failed (HTTP ${status}).`,
        };
      }
      const engine = data as RetrieveEngineResult;
      if (!engine.ok || !engine.restored) {
        return {
          ok: false,
          tool: "retrieve_workspace",
          error:
            engine.error ??
            (engine.configured
              ? "No verified snapshot exists for this workspace yet — this may genuinely be a new task."
              : "Workspace persistence storage is not configured. Add a Hugging Face token + repo in Settings → API Keys."),
        };
      }
      ctx.onToolOutput?.(
        "",
        `Workspace restored from snapshot ${engine.snapshotId}: ${engine.restoredCount} files, integrity verified.`,
        "stdout",
      );
      return {
        ok: true,
        tool: "retrieve_workspace",
        mode: "restore",
        snapshotId: engine.snapshotId,
        restoredCount: engine.restoredCount,
        verified: engine.verified === true,
        backend: engine.backend,
      };
    } catch (e) {
      return {
        ok: false,
        tool: "retrieve_workspace",
        error: e instanceof Error ? e.message : "retrieve failed",
      };
    }
  },
  false,
  "workspace",
);
