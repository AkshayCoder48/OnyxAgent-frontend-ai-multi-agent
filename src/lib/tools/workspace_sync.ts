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
import { isExcludedPath } from "@/lib/onyxbase/ignore";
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

function stageToOutput(ctx: { onToolOutput?: (toolCallId: string, output: string, type: "stdout" | "stderr" | "prompt") => void }) {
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
      // SHARED PUSH GATE (2026-12-21 bug-hunt): serialized against the
      // lifecycle auto-persist — the two pushes read the same
      // checkpoints.json / pointer.json and a concurrent commit resurrects
      // or drops rows (see withPushGate in auto-persist.ts).
      const { withPushGate } = await import("@/lib/hf/auto-persist");
      // Hoisted for closure narrowing (creds.hf was null-checked above; TS
      // can't carry that into the callback).
      const hfClient = creds.hf.hf;
      result = await withPushGate(() =>
        pushWorkspaceSnapshot({
          e2b: sbx.client,
          hf: hfClient,
          source,
          sessionId: ctx.conversationId,
          reason: (args.reason as string | undefined)?.trim().slice(0, 200),
          onStage: stageToOutput(ctx),
          signal: ctx.signal,
          force: args.force === true,
        }),
      );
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
// LOCAL WORKSPACE STATE — the "is this an empty / default / reset sandbox?"
// intelligence (user directive 2026-12-19): when a sandbox resets, its files
// are the DEFAULT bootstrap set, not the user's work — the model must see
// that clearly and RESTORE from a snapshot instead of rebuilding from
// scratch (which loses everything the snapshots hold).
// ---------------------------------------------------------------------------

/** Sandbox bootstrap/system files — present on a FRESH default sandbox,
 *  never evidence of the user's actual work. */
const SYSTEM_FILE_RE =
  /^(?:\.onyx\/|headless_runner\.py|agent_status\.json|chat_history\.json|background\.log|todos\.json|cron_output\.log|\.gitkeep$|\.env$)/;

export type LocalWorkspaceState = "empty" | "default" | "has_work";

/** Classify the local sandbox: "empty" = no syncable files at all,
 *  "default" = only bootstrap/system files (a fresh or RESET sandbox),
 *  "has_work" = real user content present. */
export function classifyWorkspaceState(paths: string[]): LocalWorkspaceState {
  const syncable = paths
    .map((p) => p.replace(/^\/+/, ""))
    .filter((p) => p && !isExcludedPath(p));
  if (syncable.length === 0) return "empty";
  if (syncable.length <= 20 && syncable.every((p) => SYSTEM_FILE_RE.test(p))) {
    return "default";
  }
  return "has_work";
}

/** ---------------------------------------------------------------------------
 * git_commit / git_pull — GitHub-style aliases (user directive 2026-12-19:
 * "change this system name to GitHub like things"). A snapshot IS a commit;
 * the active snapshot is the default branch; generation is the commit number.
 * Both aliases run the SAME handlers as push_workspace / retrieve_workspace
 * so behavior, results and tests stay identical.
 * -------------------------------------------------------------------------*/

registerTool(
  "git_commit",
  `git_commit — commit + push the workspace (GitHub-style alias of push_workspace). Creates a verified, immutable snapshot (a "commit") of the COMPLETE current workspace and makes it the active checkpoint ("default branch") in the user's Hugging Face repo (private dataset).

OPTIONAL TOOL — the workspace auto-saves when a run completes/stops/fails; commit only when the user asks, at major milestones, or before risky operations. An unchanged commit returns status "already_up_to_date" (no duplicate). Wait for the structured result and report its real numbers; never claim you committed without it.`,
  {
    type: "object",
    properties: {
      force: {
        type: "boolean",
        description: "Commit even when the sandbox is empty while the cloud still holds files. ONLY with the user's explicit confirmation.",
        default: false,
      },
      reason: { type: "string", description: "Commit message — why this checkpoint is being made (stored in its metadata)." },
    },
    additionalProperties: false,
  },
  async (args: { force?: boolean; reason?: string }, ctx) => {
    const { executeToolByName } = await import("./registry");
    return executeToolByName("push_workspace", args, ctx);
  },
  false,
  "workspace",
);

// ---------------------------------------------------------------------------
// retrieve_workspace — decision-first snapshot intelligence + recovery
// ---------------------------------------------------------------------------
// The AI can INSPECT before it restores (user directive 2026-12-19): with no
// arguments the tool LISTS the available snapshots so the choice is made
// BEFORE anything touches the workspace. It can browse any snapshot's file
// tree, read individual files (codes + generated artifacts), inspect the
// blob inventory, and restore the latest or any specific snapshot.

interface RetrieveArgs {
  action?: "list" | "restore" | "browse" | "read_file" | "blobs";
  snapshot_id?: string;
  path?: string;
}

registerTool(
  "retrieve_workspace",
  `Inspect and restore the workspace's Hugging Face snapshots.

DECIDE FIRST: with no arguments the tool LISTS every snapshot (id, generation, date, files, size, source, active flag). Review it and CHOOSE before restoring — ask the user when there are multiple plausible candidates.

Actions (all read-only except restore):
- list (default) — every checkpoint + the active one.
- browse — a snapshot's file listing at a path (dirs + files + sizes; snapshot_id, path defaults to the root).
- read_file — one file's text content from a snapshot (snapshot_id + path; hash-verified, capped at 24 KB — for generated code/artifacts you want to inspect before restoring).
- blobs — the snapshot's content-addressed blob inventory (sha, size, parts, which files reference it).
- restore — restore the latest ACTIVE snapshot (default) or a specific snapshot_id. Incremental (matching files reused), every blob hash-verified BEFORE anything is written, extraneous files removed. Returns a structured result — never claim success without it.

Use restore when the workspace is unexpectedly empty or stale, files are missing, or the user asks; use list/browse/read_file to investigate and pick the right recovery point first.`,
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "restore", "browse", "read_file", "blobs"],
        description: "What to do. Omit (or 'list') to list snapshots and decide first.",
      },
      snapshot_id: { type: "string", description: "Target snapshot id (from list). Defaults to the active snapshot." },
      path: { type: "string", description: "Path for browse (directory) or read_file (file), workspace-relative." },
    },
    // Deliberately LENIENT: unknown/legacy args are ignored by the handler
    // instead of rejecting the whole call (the narration-loop fix).
    additionalProperties: true,
  },
  async (args: RetrieveArgs, ctx) => {
    const creds = await resolveHfForCtx(ctx);
    if (!creds.ok || !creds.hf || !creds.userId) {
      return {
        ok: false, status: "not_configured", tool: "retrieve_workspace", action: args.action ?? "list",
        filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
        metrics: {}, durationMs: 0,
        errors: [creds.error ?? { code: "HF_NOT_CONFIGURED", message: "Hugging Face is not configured" }],
      };
    }
    const hf = creds.hf.hf;
    // Tolerant coercion (loop-proofing): casing variants, camelCase ids and
    // unknown actions all resolve — an unknown action falls back to "list"
    // so the AI always gets a decisive, inspectable answer.
    const raw = args as Record<string, unknown>;
    const action = String(raw.action ?? "list").toLowerCase();
    const snapshotIdArg =
      (typeof args.snapshot_id === "string" && args.snapshot_id) ||
      (typeof raw.snapshotId === "string" && raw.snapshotId) ||
      undefined;

    // ── LIST: decide first — nothing is restored without a decision. ──
    if (action === "list") {
      const { listCheckpoints } = await import("@/lib/hf/workspace-snapshots");
      try {
        const { rows, pointer } = await listCheckpoints(hf);
        // LOCAL WORKSPACE STATE (best-effort, user directive 2026-12-19):
        // classify the sandbox so the model KNOWS when it is looking at an
        // empty / default / RESET sandbox — and restores from a snapshot
        // instead of rebuilding the user's work from scratch.
        let localState: LocalWorkspaceState | "unknown" = "unknown";
        let localFiles: number | null = null;
        try {
          const sbx = await chatSandboxForCtx(ctx);
          if (sbx) {
            const paths = (await sbx.client.walkFiles()).map((f) => f.path);
            localFiles = paths.length;
            localState = classifyWorkspaceState(paths);
          }
        } catch {
          /* no sandbox attached — stays "unknown" */
        }
        const resetLike =
          (localState === "empty" || localState === "default") && (pointer?.totalFiles ?? 0) > 0;
        return {
          ok: true, status: "success", tool: "retrieve_workspace", action: "list",
          activeSnapshotId: pointer?.snapshotId ?? null,
          generation: pointer?.generation ?? null,
          workspace: {
            localState,
            localFiles,
            snapshotFiles: pointer?.totalFiles ?? null,
            guidance: resetLike
              ? `The local sandbox looks ${localState === "empty" ? "EMPTY" : "DEFAULT/reset"} (${localFiles ?? 0} file(s)) while the cloud holds ${pointer?.totalFiles} file(s) — the sandbox was RESET. RESTORE (action: "restore", or git_pull) instead of rebuilding work from scratch.`
              : localState === "has_work"
                ? "Local workspace has real content — compare before restoring; restoring replaces extraneous files."
                : undefined,
          },
          snapshots: rows
            .filter((r) => r.kind === "snapshot")
            .map((r) => ({
              snapshot_id: r.id, generation: r.generation, created_at: r.createdAt,
              files: r.totalFiles, bytes: r.totalBytes, source: r.source,
              active: r.active, protected: !!r.protected,
            })),
          guidance: resetLike
            ? "The sandbox was RESET — restore the snapshot (action: 'restore') BEFORE doing any work, or your rebuild will lose the snapshot's content."
            : "Decide BEFORE restoring: pick a snapshot by id (or restore the active one), or use browse/read_file to inspect a snapshot's contents first. When multiple recent snapshots exist and the choice matters, ask the user which to restore.",
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "list",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "listing failed" }],
        };
      }
    }

    // ── BROWSE: a snapshot's file tree at a path. ──────────────────────────
    if (action === "browse") {
      const { readManifest } = await import("@/lib/hf/workspace-snapshots");
      try {
        const snapId = snapshotIdArg ?? (await (async () => (await (await import("@/lib/hf/workspace-snapshots")).readPointer(hf))?.snapshotId)()) ?? null;
        if (!snapId) throw new Error("No snapshot exists yet — push first, or pass snapshot_id from a list call.");
        const manifest = await readManifest(hf, snapId);
        if (!manifest) throw new Error(`Snapshot ${snapId} has no manifest.`);
        // Path normalization: "", ".", "/" and "./" are ALL the root;
        // "./x" and "/x" shed their prefixes. A bare "." used to become
        // the prefix "./" and match NOTHING — the empty-result dead end
        // the AI re-queried forever (2026-12-19).
        const rawPath = String(args.path ?? "").trim();
        const base =
          rawPath === "" || rawPath === "." || rawPath === "/" || rawPath === "./"
            ? ""
            : rawPath.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
        const prefix = base ? base + "/" : "";
        const dirs = new Set<string>();
        const files: Array<{ path: string; size: number }> = [];
        for (const f of manifest.files) {
          if (!f.path.startsWith(prefix)) continue;
          const rest = f.path.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) dirs.add(rest.slice(0, slash));
          else files.push({ path: f.path, size: f.size });
        }
        // EMPTY-RESULT FALLBACK: a path that matches nothing returns the
        // ROOT listing plus an explicit note — the AI always has somewhere
        // to go next instead of a dead end it re-queries forever.
        const missed = base !== "" && dirs.size === 0 && files.length === 0;
        if (missed) {
          for (const f of manifest.files) {
            const slash = f.path.indexOf("/");
            if (slash >= 0) dirs.add(f.path.slice(0, slash));
            else files.push({ path: f.path, size: f.size });
          }
        }
        return {
          ok: true, status: "success", tool: "retrieve_workspace", action: "browse",
          snapshot_id: snapId, path: base || ".",
          ...(missed ? { note: `Path "${rawPath}" not found in this snapshot — showing the root listing instead. Use one of the dirs below, or read_file on a file.` } : {}),
          dirs: [...dirs].sort(),
          files: files.sort((a, b) => a.path.localeCompare(b.path)).slice(0, 400),
          fileCount: files.length,
          guidance: "Navigate with path, or read_file for one file. Nothing is modified.",
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "browse",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "browse failed" }],
        };
      }
    }

    // ── READ_FILE: one file's verified content from a snapshot. ───────────
    if (action === "read_file") {
      const { readSnapshotFile } = await import("@/lib/hf/workspace-snapshots");
      if (!args.path) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "read_file",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "VALIDATION", message: "read_file needs a path (browse first to find one)." }],
        };
      }
      try {
        const snapId = snapshotIdArg ?? (await (async () => (await (await import("@/lib/hf/workspace-snapshots")).readPointer(hf))?.snapshotId)()) ?? null;
        if (!snapId) throw new Error("No snapshot exists yet — push first, or pass snapshot_id.");
        const cleanPath = String(args.path ?? "")
          .trim()
          .replace(/^\.\//, "")
          .replace(/^\/+/, "");
        const bytes = await readSnapshotFile(hf, snapId, cleanPath);
        const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 24_576));
        const looksBinary = /\u0000/.test(text);
        return {
          ok: true, status: "success", tool: "retrieve_workspace", action: "read_file",
          snapshot_id: snapId, path: args.path,
          size: bytes.length,
          content: looksBinary ? null : text,
          truncated: bytes.length > 24_576,
          note: looksBinary ? "Binary file — use restore or the Checkpoints UI to fetch it; content omitted." : undefined,
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "read_file",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "read_file failed" }],
        };
      }
    }

    // ── BLOBS: the content-addressed inventory. ───────────────────────────
    if (action === "blobs") {
      const { listSnapshotBlobs } = await import("@/lib/hf/workspace-snapshots");
      try {
        const inv = await listSnapshotBlobs(hf, snapshotIdArg);
        return {
          ok: true, status: "success", tool: "retrieve_workspace", action: "blobs",
          ...inv,
          note: inv.blobCount > inv.listed ? `Listing the ${inv.listed} largest blobs of ${inv.blobCount}.` : undefined,
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "blobs",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "blob listing failed" }],
        };
      }
    }

    // ── RESTORE: the verified, incremental restore. ────────────────────────
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) {
      return {
        ...EMPTY_RETRIEVE,
        errors: [{ code: "E2B_UNAVAILABLE", message: NO_KEY_ERROR }],
      };
    }
    let result: HfRetrieveResult;
    try {
      result = await retrieveWorkspaceSnapshot({
        e2b: sbx.client,
        hf,
        snapshotId: snapshotIdArg,
        onStage: stageToOutput(ctx),
        signal: ctx.signal,
      });
    } catch (e) {
      result = { ...EMPTY_RETRIEVE, errors: [{ code: "RESTORE_FAILED", message: e instanceof Error ? e.message : "retrieve failed" }] };
    }
    if (result.ok) {
      await recordRestoreEvent(hf, result.snapshotId ?? "", result.generation ?? 0).catch(() => undefined);
      bumpWorkspaceVersion("files");
      markPersistedClean();
    }
    return result;
  },
  false,
  "workspace",
);

registerTool(
  "git_pull",
  `git_pull — inspect and restore the workspace's snapshots (GitHub-style alias of retrieve_workspace).

DECIDE FIRST: no arguments LISTS every commit/snapshot (id, generation, date, files, size, active flag) plus the local workspace state — if the sandbox reports "empty" or "default" (a reset sandbox), restore instead of rebuilding work from scratch.
- action list (default) — every commit + the active one (git log).
- action browse — a snapshot's file tree at a path (git ls-tree).
- action read_file — one file's content from a snapshot (git show).
- action blobs — the content-addressed blob inventory.
- action restore — restore the latest active snapshot (git pull) or a specific snapshot_id (git checkout). Incremental, hash-verified; one corrupt blob no longer aborts the restore — everything else is restored and the corrupt file is listed in filesSkipped.

Use it whenever the workspace looks empty/stale/reset, files are missing, or the user asks to pull/restore their work.`,
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "restore", "browse", "read_file", "blobs"],
        description: "What to do. Omit (or 'list') to list commits and decide first.",
      },
      snapshot_id: { type: "string", description: "Target snapshot id (from list). Defaults to the active snapshot." },
      path: { type: "string", description: "Path for browse (directory) or read_file (file), workspace-relative." },
    },
    additionalProperties: true,
  },
  async (args: Record<string, unknown>, ctx) => {
    const { executeToolByName } = await import("./registry");
    return executeToolByName("retrieve_workspace", args, ctx);
  },
  false,
  "workspace",
);

// Keep the auto-persist module referenced so tree-shaking can never drop
// the lifecycle hook when only the tools are imported.
export { finalizeWorkspaceCheckpoint };
