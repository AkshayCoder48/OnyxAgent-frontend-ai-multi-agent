"use client";

/**
 * Workspace snapshot tools — Hugging Face backend (Workspace Persistence
 * PRD §3, §4, §9).
 *
 * push_workspace   — explicit, OPTIONAL checkpoint (auto-persist owns
 *                    normal saving; see the description the model sees).
 * retrieve_workspace — explicit recovery when the workspace is empty,
 *                    stale or missing files.
 *
 * Both return STRUCTURED results (PRD §3.3): a push only reports success
 * when every referenced blob is verified stored AND the snapshot manifest
 * + active pointer are committed and read back. The KV-based workspace sync
 * is GONE from filesystem persistence — Hugging Face is the only backend
 * (PRD §5); OnyxBase KV remains only for unrelated features (skills, KB).
 *
 * SECURITY MODEL (unchanged from the KV era): the HF token is resolved HERE
 * from the encrypted vault at execution time. It is NEVER part of the tool
 * schema, the arguments, the system prompt, the result, or anything the
 * model can see — the tool takes no credential arguments. The sandbox never
 * sees it either: all Hub traffic runs in the browser.
 */

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import { bumpWorkspaceVersion } from "./workspace-snapshot";
import {
  pushWorkspaceSnapshot,
  retrieveWorkspaceSnapshot,
  recordRestoreEvent,
  type HfPushResult,
  type HfRetrieveResult,
  type PushSource,
  type StageEvent,
} from "@/lib/hf/workspace-snapshots";
import { resolveHfWorkspace, stampHfLastPushed } from "@/lib/hf/workspace-creds";
import { finalizeWorkspaceCheckpoint, markPersistedClean } from "@/lib/hf/auto-persist";

// ---------------------------------------------------------------------------
// Shared credential resolution (BYOK from the encrypted vault).
// ---------------------------------------------------------------------------

interface ResolvedHf {
  ok: boolean;
  error?: { code: string; message: string };
  userId?: string;
  hf?: Awaited<ReturnType<typeof resolveHfWorkspace>>;
}

async function resolveHfForCtx(ctx: { userId?: string }): Promise<ResolvedHf> {
  const userId = ctx.userId;
  if (!userId) {
    return { ok: false, error: { code: "HF_NOT_CONFIGURED", message: "No signed-in user — cannot resolve the workspace credentials." } };
  }
  try {
    const hf = await resolveHfWorkspace(userId);
    if (!hf) {
      return {
        ok: false,
        error: {
          code: "HF_NOT_CONFIGURED",
          message:
            "No Hugging Face token configured. Add a write-enabled token in Settings → API Keys → Hugging Face — workspace snapshots are stored in your own HF account (private dataset repo).",
        },
      };
    }
    return { ok: true, userId, hf };
  } catch (e) {
    return { ok: false, error: { code: "HF_UNAVAILABLE", message: e instanceof Error ? e.message : "Hugging Face is unreachable" } };
  }
}

const NO_KEY_ERROR =
  "No E2B sandbox is available. Configure a key in Settings → Config → E2B Sandbox, then retry.";

function stageToOutput(ctx: { onToolOutput?: (a: string, b: string, c: string) => void }) {
  return (ev: StageEvent) => ctx.onToolOutput?.("", ev.detail, "stdout");
}

const EMPTY_PUSH: HfPushResult = {
  ok: false, status: "error", tool: "push_workspace",
  filesTotal: 0, filesChanged: 0, filesUnchanged: 0,
  blobsExpected: 0, blobsUploaded: 0, blobsReused: 0, blobsVerified: 0,
  uploadedBytes: 0, manifestCommitted: false, snapshotActivated: false,
  durationMs: 0, skippedFiles: [],
  errors: [],
};

const EMPTY_RETRIEVE: HfRetrieveResult = {
  ok: false, status: "error", tool: "retrieve_workspace",
  filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
  metrics: {}, durationMs: 0,
  errors: [],
};

// ---------------------------------------------------------------------------
// push_workspace — OPTIONAL explicit checkpoint (PRD §9)
// ---------------------------------------------------------------------------

registerTool(
  "push_workspace",
  `Create a verified, immutable snapshot of the COMPLETE current workspace and make it the active checkpoint in the user's Hugging Face repo (private dataset).

OPTIONAL TOOL — the workspace is persisted AUTOMATICALLY by the execution lifecycle: a checkpoint is pushed when a run completes, stops, is interrupted, or fails. You do NOT need to call this for normal saving.

Call push_workspace ONLY when:
- The user explicitly asks to save/push the workspace.
- You just completed a MAJOR milestone and want an immediate explicit checkpoint.
- You are about to run a risky operation and want to protect current work.
- Auto-persistence reported a failure and the user wants a retry.

Do NOT call it repeatedly after every small operation, and do not call it when nothing changed — an unchanged push returns status "already_up_to_date" with NO new snapshot (duplicate snapshots are avoided automatically).

How it works: files are hashed, changed blobs are uploaded and VERIFIED (a snapshot is activated only after every referenced blob is confirmed stored), then the manifest + active pointer are committed atomically. Content-addressed blobs make retries cheap — after an interruption, re-running reuses everything already uploaded.

Results (structured, trustworthy):
- status "success" — snapshot_id, generation, blobs_uploaded/reused/verified, snapshot_activated: true.
- status "already_up_to_date" — the cloud already matches the workspace.
- status "partial" — NOTHING was committed; safe to re-run (blobs are reused).
- status "empty_blocked" — the sandbox has no syncable files; retrieve first (force=true needs the user's explicit confirmation).
- status "not_configured" — no HF token saved.

Wait for the structured result and report its ACTUAL numbers. Never claim the workspace was saved unless this tool returned success/already_up_to_date.`,
  {
    type: "object",
    properties: {
      force: {
        type: "boolean",
        description: "Push even when the sandbox is empty while the cloud still holds files. ONLY with the user's explicit confirmation (it would replace the cloud state).",
        default: false,
      },
      reason: { type: "string", description: "Why this explicit checkpoint is being made (shown in checkpoint metadata)." },
    },
    additionalProperties: false,
  },
  async (args, ctx) => {
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) {
      return { ...EMPTY_PUSH, errors: [{ code: "E2B_UNAVAILABLE", message: NO_KEY_ERROR }] } satisfies HfPushResult;
    }
    const creds = await resolveHfForCtx(ctx);
    if (!creds.ok || !creds.hf || !creds.userId) {
      return {
        ...EMPTY_PUSH,
        status: "not_configured",
        errors: [creds.error ?? { code: "HF_NOT_CONFIGURED", message: "Hugging Face is not configured" }],
      } satisfies HfPushResult;
    }
    const source: PushSource = "ai_tool";
    let result: HfPushResult;
    try {
      result = await pushWorkspaceSnapshot({
        e2b: sbx.client,
        hf: creds.hf.hf,
        source,
        sessionId: ctx.conversationId,
        reason: (args.reason as string | undefined)?.trim().slice(0, 200),
        onStage: stageToOutput(ctx),
        signal: ctx.signal,
        force: args.force === true,
      });
    } catch (e) {
      result = { ...EMPTY_PUSH, errors: [{ code: "KV_WRITE_FAILED", message: e instanceof Error ? e.message : "push failed" }] };
    }
    // Stamp the clean markers so the next auto-persist skips a duplicate.
    if (result.ok && (result.status === "success" || result.status === "already_up_to_date")) {
      markPersistedClean();
      await stampHfLastPushed(creds.userId).catch(() => undefined);
    }
    return result;
  },
  false,
  "workspace",
);

// ---------------------------------------------------------------------------
// retrieve_workspace — explicit recovery (PRD §9.1)
// ---------------------------------------------------------------------------

registerTool(
  "retrieve_workspace",
  `Restore the workspace from the latest ACTIVE snapshot in the user's Hugging Face repo. Incremental: files whose local copy already matches the snapshot (same path + SHA-256) are REUSED — only missing or changed blobs are downloaded (parallel), hash-verified BEFORE anything is written, and the final workspace is verified against the manifest. Extraneous local files are removed (replace semantics, not merge).

Use it when: the workspace is unexpectedly empty or stale, expected files are missing, the sandbox was replaced/reset, or the user explicitly asks to restore. Do NOT call it when the workspace is already valid and current — check with analyze_workspace first when unsure.

Every downloaded blob is hash-verified before restore; the result reports files_downloaded, files_reused, files_deleted and files_verified with timing metrics. Wait for the structured result and never claim restoration succeeded without it (status must be "success" or "already_up_to_date").`,
  {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  async (_args, ctx) => {
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) {
      return { ...EMPTY_RETRIEVE, errors: [{ code: "E2B_UNAVAILABLE", message: NO_KEY_ERROR }] } satisfies HfRetrieveResult;
    }
    const creds = await resolveHfForCtx(ctx);
    if (!creds.ok || !creds.hf || !creds.userId) {
      return {
        ...EMPTY_RETRIEVE,
        status: "not_configured",
        errors: [creds.error ?? { code: "HF_NOT_CONFIGURED", message: "Hugging Face is not configured" }],
      } satisfies HfRetrieveResult;
    }
    let result: HfRetrieveResult;
    try {
      result = await retrieveWorkspaceSnapshot({
        e2b: sbx.client,
        hf: creds.hf.hf,
        onStage: stageToOutput(ctx),
        signal: ctx.signal,
      });
    } catch (e) {
      result = { ...EMPTY_RETRIEVE, errors: [{ code: "RESTORE_FAILED", message: e instanceof Error ? e.message : "retrieve failed" }] };
    }
    if (result.ok) {
      // The workspace content now EXACTLY equals the snapshot — record the
      // restore event, refresh caches, and mark the persist state clean.
      await recordRestoreEvent(creds.hf.hf, result.snapshotId ?? "", result.generation ?? 0).catch(() => undefined);
      bumpWorkspaceVersion("files");
      markPersistedClean();
    }
    return result;
  },
  false,
  "workspace",
);

// Keep the auto-persist module referenced so tree-shaking can never drop
// the lifecycle hook when only the tools are imported.
export { finalizeWorkspaceCheckpoint };
