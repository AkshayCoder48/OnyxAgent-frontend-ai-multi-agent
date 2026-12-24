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
import { chatSandboxForCtx } from "@/lib/workspace/sandbox-rotation";
import { bumpWorkspaceVersion, getWorkspaceFsVersion } from "./workspace-snapshot";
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
import { setPersistStatus } from "@/lib/hf/persist-status";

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
// push_workspace — the END-OF-FILE-WORK checkpoint (PRD §9 + the
// 2026-12-22 "AI not pushing workspace" fix: any file-producing turn ends
// with ONE verified push; auto-persist remains the safety net)
// ---------------------------------------------------------------------------

// RAPID-REPEAT GUARD (2026-12-24 loop report — "why is it regenerating
// repeatedly, triggered by push_workspace"): the model re-issued
// push_workspace ~6× in one turn, each with a slightly rewritten change
// report, so the runtime's identical-call retry budget (name+args hash)
// never recognized the repetition and every re-push re-failed, each failure
// spawning another regenerated final summary. The tool itself now remembers
// the last DETERMINISTIC failure per conversation; a repeat within the
// window returns the recorded outcome with a DO-NOT-RETRY note instead of
// re-dispatching. "partial" never enters the record (its own result says
// re-running resumes cheaply), and any success clears it.
const PUSH_REPEAT_WINDOW_MS = 90_000;
const pushRepeatFailures = new Map<
  string,
  { at: number; result: HfPushResult; fsVersion: number }
>();

registerTool(
  "push_workspace",
  `Create a verified, immutable snapshot of the COMPLETE current workspace and make it the active checkpoint in the user's Hugging Face repo (private dataset).

MANDATORY AT THE END OF FILE WORK: ANY turn that created, modified, or deleted files must finish with ONE push_workspace call (a single file or a hundred — same guarantee). Call it ONCE at the END of the work, not after each small operation, and never twice in a row with nothing changed in between (an unchanged push returns status "already_up_to_date" with NO new snapshot — duplicates are avoided automatically).

Also call it when the user explicitly asks to save, or right before a risky operation to protect current work.

MEANINGFUL PUSHES REQUIRE A CHANGE REPORT (Agent-Honesty PRD §3): when you push after finishing real work, fill in summary + added/modified/deleted + partially_completed + pending. The report is stored in the snapshot manifest so any later recovery KNOWS what that snapshot contains and what was left unfinished — without it, future-you (or the user) must re-diff snapshots to find out. Automatic lifecycle backups never carry reports; an intentional agent push with a report is unmistakable (snapshot_type "agent_job").

How it works: files are hashed, changed blobs are uploaded and VERIFIED (a snapshot is activated only after every referenced blob is confirmed stored), then the manifest + active pointer are committed atomically. Content-addressed blobs make retries cheap — after an interruption, re-running reuses everything already uploaded.

Results (structured, trustworthy):
- status "success" — snapshot_id, generation, blobs_uploaded/reused/verified, snapshot_activated: true.
- status "already_up_to_date" — the cloud already matches the workspace (also returned when the workspace AND the cloud are both empty: nothing to save, nothing at risk — the save obligation is SATISFIED).
- status "partial" — NOTHING was committed; safe to re-run (blobs are reused).
- status "empty_blocked" — PROTECTION refusal: the sandbox is empty while the cloud still holds the previous snapshot (nothing was lost, nothing was deleted — the cloud snapshot survives). This TERMINAL outcome DISCHARGES the turn's save obligation: report it ONCE and STOP. Never re-push after empty_blocked, and never call retrieve_workspace unless the user asks for the cloud files back. force=true (replacing the cloud state) needs the user's explicit confirmation.
- status "not_configured" — no HF token saved. Tell the user plainly: their files are NOT being saved until they add a write-enabled Hugging Face token in Settings → API Keys. Report ONCE — do not re-push in a loop waiting for it to change.

Wait for the structured result and report its ACTUAL numbers. Never claim the workspace was saved unless this tool returned success/already_up_to_date — if it returned not_configured or an error, SAY SO once (e.g. "your files cannot be saved until a Hugging Face token is added in Settings → API Keys → Hugging Face") — an honest failed save beats a fabricated success, because files that were never checkpointed WILL be lost when the sandbox resets. NEVER re-issue push_workspace in the same turn after a terminal outcome (success, already_up_to_date, empty_blocked) or after the same error twice — report honestly instead; the rapid-repeat guard short-circuits identical failing pushes anyway.

FAILURE DIAGNOSIS RULES (hard honesty): on a failed push the errors carry the Hub's STRUCTURED response (HTTP status, errorType, rejected path, raw body). Relay those fields verbatim. NEVER invent or extrapolate a cause the Hub did not state — no "this blob is unsupported", no "platform-side constraint", no "XET limitation", and NEVER claim "the previous snapshot stays active" unless the result says so explicitly. If the structured fields do not identify a cause, report that the cause is undetermined and include the raw detail. Binary and deduplicated blobs are fully supported — a failure means something specific the result will name.`,
  {
    type: "object",
    properties: {
      force: {
        type: "boolean",
        description: "Push even when the sandbox is empty while the cloud still holds files. ONLY with the user's explicit confirmation (it would replace the cloud state).",
        default: false,
      },
      reason: { type: "string", description: "Why this explicit checkpoint is being made (shown in checkpoint metadata)." },
      summary: { type: "string", description: "One-paragraph change report: what this job accomplished (stored in the snapshot manifest)." },
      added: {
        type: "array",
        description: "Files/directories/dependencies CREATED by this job (verified to exist on disk).",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            status: { type: "string", description: "verified | partial" },
            description: { type: "string" },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
      modified: {
        type: "array",
        description: "Existing files changed by this job and what changed in them.",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            status: { type: "string" },
            description: { type: "string", description: "What was changed / which functionality was affected." },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
      deleted: {
        type: "array",
        description: "Files/directories/resources removed by this job.",
        items: { type: "string" },
      },
      partially_completed: {
        type: "array",
        description: "Work started but unfinished, features only partially implemented, known errors.",
        items: { type: "string" },
      },
      pending: {
        type: "array",
        description: "Remaining / planned future work that this job did NOT finish.",
        items: { type: "string" },
      },
    },
    additionalProperties: false,
  },
  async (args, ctx) => {
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) {
      setPersistStatus({
        at: Date.now(), lane: "ai_tool", ok: false, status: "error",
        detail: "push_workspace: no E2B sandbox available.",
      });
      return { ...EMPTY_PUSH, errors: [{ code: "E2B_UNAVAILABLE", message: NO_KEY_ERROR }] } satisfies HfPushResult;
    }
    const creds = await resolveHfForCtx(ctx);
    if (!creds.ok || !creds.hf || !creds.userId) {
      setPersistStatus({
        at: Date.now(), lane: "ai_tool", ok: false, status: "not_configured",
        detail: "push_workspace: no Hugging Face token configured.",
      });
      return {
        ...EMPTY_PUSH,
        status: "not_configured",
        errors: [creds.error ?? { code: "HF_NOT_CONFIGURED", message: "Hugging Face is not configured" }],
      } satisfies HfPushResult;
    }
    const source: PushSource = "ai_tool";
    // AGENT CHANGE REPORT (PRD §3.2): sanitize + cap whatever the model
    // supplied; absent lists simply stay absent (a bare milestone push
    // with only reason/summary is still valid).
    const { sanitizeChangeReport } = await import("@/lib/hf/workspace-snapshots");
    const report = sanitizeChangeReport(args, {
      sessionId: ctx.conversationId,
    });
    let result: HfPushResult;
    // RAPID-REPEAT GUARD: the same deterministic failure already returned
    // within the window AND the workspace is byte-for-byte as it was (the
    // fsVersion counter did not move) → return it immediately (annotated)
    // instead of re-dispatching an identical doomed push. A CHANGED
    // workspace (files created/deleted since) or an explicit force=true
    // always gets a real dispatch — the guard only stops re-pushes that
    // provably cannot change the outcome.
    const convKey = ctx.conversationId ?? "anon";
    const last = pushRepeatFailures.get(convKey);
    if (
      last &&
      args.force !== true &&
      Date.now() - last.at < PUSH_REPEAT_WINDOW_MS &&
      last.fsVersion === getWorkspaceFsVersion()
    ) {
      const secs = Math.round((Date.now() - last.at) / 1000);
      const [firstErr, ...restErrs] = last.result.errors;
      return {
        ...last.result,
        durationMs: 0,
        errors: [
          ...(firstErr
            ? [{
                ...firstErr,
                message:
                  `${firstErr.message} [RAPID-REPEAT GUARD: this exact outcome was already returned ${secs}s ago in this conversation — ` +
                  `the push was NOT re-dispatched. Re-pushing an unchanged workspace cannot change the result: report the outcome honestly ` +
                  `and move on, do NOT call push_workspace again this turn.]`,
              }]
            : []),
          ...restErrs,
        ],
      } satisfies HfPushResult;
    }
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
          report,
          onStage: stageToOutput(ctx),
          signal: ctx.signal,
          force: args.force === true,
        }),
      );
    } catch (e) {
      result = { ...EMPTY_PUSH, errors: [{ code: "KV_WRITE_FAILED", message: e instanceof Error ? e.message : "push failed" }] };
    }
    // Record / clear the rapid-repeat ledger entry for this conversation.
    if (result.ok) {
      pushRepeatFailures.delete(convKey);
    } else if (result.status !== "partial") {
      pushRepeatFailures.set(convKey, {
        at: Date.now(),
        result,
        fsVersion: getWorkspaceFsVersion(),
      });
    }
    // Stamp the clean markers so the next auto-persist skips a duplicate,
    // and record the ai_tool outcome (the model + Files panel read it).
    // SAFETY-SHAPED OUTCOMES (2026-12-24 loop fix): empty_blocked is a
    // protection refusal, not a save failure — the cloud snapshot survives
    // and the empty sandbox has nothing to lose — so it must not read as
    // "save failed" on the status board (that fed the auto-save nag).
    const pushSaved =
      result.ok && (result.status === "success" || result.status === "already_up_to_date");
    const safeOutcome = pushSaved || result.status === "empty_blocked";
    setPersistStatus({
      at: Date.now(), lane: "ai_tool", ok: safeOutcome, status: result.status,
      detail: result.errors?.[0]?.message, filesChanged: result.filesChanged,
      snapshotId: result.snapshotId,
    });
    if (safeOutcome) {
      markPersistedClean();
    }
    if (pushSaved) {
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

MANDATORY AT THE END OF FILE WORK — ANY turn that created, modified, or deleted files must finish with ONE commit (a single file or a hundred — same guarantee; the auto-save is the safety net, NOT the primary save). Also commit when the user asks to save or before risky operations. An unchanged commit returns status "already_up_to_date" (no duplicate). Meaningful commits fill in the change report (summary / added / modified / deleted / partially_completed / pending) — it is stored in the snapshot manifest for later recovery. Wait for the structured result and report its real numbers; never claim you committed without it — on not_configured or an error, say so plainly (files that were never committed WILL be lost when the sandbox resets).`,
  {
    type: "object",
    properties: {
      force: {
        type: "boolean",
        description: "Commit even when the sandbox is empty while the cloud still holds files. ONLY with the user's explicit confirmation.",
        default: false,
      },
      reason: { type: "string", description: "Commit message — why this checkpoint is being made (stored in its metadata)." },
      summary: { type: "string", description: "One-paragraph change report: what this job accomplished." },
      added: {
        type: "array",
        description: "Files/directories created by this job.",
        items: {
          type: "object",
          properties: { path: { type: "string" }, status: { type: "string" }, description: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
      modified: {
        type: "array",
        description: "Existing files changed and how.",
        items: {
          type: "object",
          properties: { path: { type: "string" }, status: { type: "string" }, description: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
      deleted: { type: "array", description: "Removed files/resources.", items: { type: "string" } },
      partially_completed: { type: "array", description: "Started-but-unfinished work.", items: { type: "string" } },
      pending: { type: "array", description: "Remaining future work.", items: { type: "string" } },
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
  action?:
    | "list"
    | "restore"
    | "browse"
    | "read_file"
    | "read_files"
    | "blobs"
    | "details"
    | "manifest"
    | "diff"
    | "restore_files"
    | "search";
  snapshot_id?: string;
  path?: string;
  paths?: string[];
  compare_snapshot_id?: string;
  /** action:"search" — the search query (filename / folder / content). */
  query?: string;
  /** action:"search" — filename | content | all (default all). */
  mode?: "filename" | "content" | "all";
  /** action:"search" — restrict to these snapshot ids (default: every snapshot). */
  snapshot_ids?: string[];
}

/** PRD §3.3 — the human-readable snapshot TYPE derived from source.
 *  Intentional agent pushes ("agent_job") are unmistakable from automatic
 *  lifecycle backups ("automatic_backup"). */
function snapshotTypeOf(source: string | undefined): string {
  switch (source) {
    case "ai_tool":
      return "agent_job";
    case "auto":
      return "automatic_backup";
    case "restore":
      return "restore_point";
    default:
      return "manual";
  }
}

registerTool(
  "retrieve_workspace",
  `Inspect and restore the workspace's Hugging Face snapshots — the complete snapshot-intelligence suite.

DECIDE FIRST: with no arguments the tool LISTS every snapshot (id, generation, date, files, size, source, type, active flag) plus the LOCAL workspace state — if the sandbox reports "empty" or "default" (a reset sandbox), RESTORE instead of rebuilding work from scratch.

Actions (all read-only except restore/restore_files):
- list (default) — every checkpoint + the active one + local workspace state. Snapshots are typed: "agent_job" (intentional agent push, carries a change report), "automatic_backup" (lifecycle backup), "manual", "restore_point".
- details — full metadata of one snapshot: parent, session, change report (added/modified/deleted/partial/pending), verification flags.
- manifest — the snapshot's complete file manifest (paths, sizes, hashes, blob references).
- browse — a snapshot's file listing at a path (dirs + files + sizes; snapshot_id, path defaults to the root).
- read_file — one file's text content from a snapshot (snapshot_id + path; hash-verified, capped at 24 KB).
- read_files — BATCH version: read several files at once (paths: [...], max 10).
- diff — compare two snapshots (snapshot_id + compare_snapshot_id), or one snapshot against the CURRENT sandbox (snapshot_id only): added / modified / deleted files.
- blobs — the snapshot's content-addressed blob inventory (sha, size, parts, which files reference it).
- restore — restore the latest ACTIVE snapshot (default) or a specific snapshot_id. Incremental (matching files reused), every blob hash-verified BEFORE anything is written, extraneous files removed. Returns a structured result — never claim success without it.
- restore_files — restore ONLY specific files (paths: [...]) from a snapshot into the current workspace — nothing else is touched.
- search — search EVERY snapshot by file name (exact/partial), FOLDER name, or file CONTENT (keyword / code snippet): returns matching snapshots (id + NAME), matched paths and content previews; inaccessible snapshots are reported with the reason. (Also available as the dedicated search_snapshots tool.)

Use restore/restore_files when the workspace is unexpectedly empty or stale, files are missing, or the user asks; use search to FIND which snapshot holds a file or code; use list/details/manifest/browse/read_file(s)/diff to investigate and pick the right recovery point first. After a sandbox reset: list FIRST, read the reports (details/diff), THEN restore the correct snapshot — never rebuild from scratch what a snapshot already holds.`,
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "list",
          "restore",
          "browse",
          "read_file",
          "read_files",
          "blobs",
          "details",
          "manifest",
          "diff",
          "restore_files",
          "search",
        ],
        description: "What to do. Omit (or 'list') to list snapshots and decide first. 'search' searches every snapshot by filename/folder/content.",
      },
      snapshot_id: { type: "string", description: "Target snapshot id (from list). Defaults to the active snapshot." },
      compare_snapshot_id: { type: "string", description: "Second snapshot for action 'diff' (snapshot_id is the first). Omit to diff snapshot_id against the CURRENT sandbox." },
      path: { type: "string", description: "Path for browse (directory) or read_file (file), workspace-relative." },
      paths: { type: "array", items: { type: "string" }, description: "Multiple paths for read_files / restore_files (max 10 / 40)." },
      query: { type: "string", description: "action 'search': the filename / folder-name / content (keyword or code snippet) to find across snapshots." },
      mode: { type: "string", enum: ["filename", "content", "all"], description: "action 'search': match filenames + folders only, file contents only, or both (default all)." },
      snapshot_ids: { type: "array", items: { type: "string" }, description: "action 'search': restrict the search to these snapshot ids (default: all snapshots, newest 24)." },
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
              snapshot_id: r.id, name: r.name, generation: r.generation, created_at: r.createdAt,
              files: r.totalFiles, bytes: r.totalBytes, source: r.source,
              snapshot_type: snapshotTypeOf(r.source),
              active: r.active, protected: !!r.protected,
            })),
          guidance: resetLike
            ? "The sandbox was RESET — restore the snapshot (action: 'restore') BEFORE doing any work, or your rebuild will lose the snapshot's content. Prefer 'agent_job' snapshots (intentional pushes with change reports) over 'automatic_backup' ones when both exist at the same generation."
            : "Decide BEFORE restoring: pick a snapshot by id (or restore the active one), or use details/manifest/browse/read_file/diff to inspect a snapshot's contents first. When multiple recent snapshots exist and the choice matters, ask the user which to restore.",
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

    // ── SEARCH: find files across EVERY snapshot by name / folder / content.
    //    (PRD 2026-12-22 "Search Snapshots subtool" — searches the REAL
    //    snapshot data: manifests for name/folder matches, actual blob bytes
    //    for content matches. Inaccessible snapshots are reported with the
    //    real reason; nothing is silently skipped or hallucinated.)
    if (action === "search") {
      const query = String(args.query ?? "").trim();
      if (!query) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "search",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "VALIDATION", message: "search needs a query — a filename, folder name, keyword, or code snippet." }],
        };
      }
      try {
        const { searchSnapshots } = await import("@/lib/hf/workspace-snapshots");
        const result = await searchSnapshots(hf, {
          query,
          mode: args.mode,
          snapshotIds: args.snapshot_ids?.length
            ? args.snapshot_ids
            : args.snapshot_id
              ? [args.snapshot_id]
              : undefined,
        });
        if (!result.ok) throw new Error("empty query");
        const anyHit = result.hits.length > 0;
        return {
          ok: true, status: "success", tool: "retrieve_workspace", action: "search",
          query: result.query, mode: result.mode,
          hits: result.hits,
          inaccessible: result.inaccessible.length ? result.inaccessible : undefined,
          not_scanned: result.not_scanned.length ? result.not_scanned : undefined,
          stats: result.stats,
          guidance: anyHit
            ? `Matches found in ${result.hits.length} snapshot(s). Read a file with read_snapshot_file (snapshot_id + path), or restore specific files with restore_snapshot_files — verify by reading, never assume.`
            : `No matches in the ${result.stats.snapshots_scanned} snapshot(s) actually searched${result.not_scanned.length ? ` (${result.not_scanned.length} older snapshot(s) beyond the scan cap — restrict with snapshot_ids to search them too)` : ""}. The file does not exist in snapshot storage — do NOT claim otherwise; it may only exist in the current sandbox (check with run_terminal / list_folder).`,
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "search",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "SEARCH_FAILED", message: e instanceof Error ? e.message : "snapshot search failed" }],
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

    // ── DETAILS: one snapshot's full metadata + change report. ────────────
    if (action === "details") {
      const { readManifest, readPointer, listCheckpoints } = await import("@/lib/hf/workspace-snapshots");
      try {
        const pointer = await readPointer(hf);
        const snapId = snapshotIdArg ?? pointer?.snapshotId ?? null;
        if (!snapId) throw new Error("No snapshot exists yet — push first, or pass snapshot_id from a list call.");
        const manifest = await readManifest(hf, snapId);
        if (!manifest) throw new Error(`Snapshot ${snapId} has no manifest.`);
        const { rows } = await listCheckpoints(hf);
        const row = rows.find((r) => r.id === snapId);
        return {
          ok: true, status: "success", tool: "retrieve_workspace", action: "details",
          snapshot_id: snapId,
          name: manifest.name ?? row?.name ?? null,
          snapshot_type: snapshotTypeOf(manifest.source),
          generation: manifest.generation,
          created_at: manifest.createdAt,
          source: manifest.source,
          active: pointer?.snapshotId === snapId,
          protected: !!row?.protected,
          parent_snapshot_id: manifest.parentSnapshotId ?? null,
          session_id: manifest.sessionId ?? null,
          total_files: manifest.totalFiles,
          total_bytes: manifest.totalBytes,
          changed_files: row?.changedFiles ?? null,
          deleted_files: row?.deletedFiles ?? null,
          deleted_paths: manifest.deleted ?? [],
          empty_dirs: manifest.dirs ?? [],
          report: manifest.report ?? null,
          report_note:
            manifest.report === undefined
              ? manifest.source === "auto"
                ? "Automatic backup — no change report by design (PRD §3.3)."
                : "No change report was attached to this snapshot."
              : undefined,
          guidance: "Use manifest/browse for the full file list, read_file(s) for contents, diff to compare with another snapshot or the current sandbox.",
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "details",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "details failed" }],
        };
      }
    }

    // ── MANIFEST: the snapshot's complete file manifest. ──────────────────
    if (action === "manifest") {
      const { readManifest, readPointer } = await import("@/lib/hf/workspace-snapshots");
      try {
        const snapId =
          snapshotIdArg ?? (await readPointer(hf))?.snapshotId ?? null;
        if (!snapId) throw new Error("No snapshot exists yet — push first, or pass snapshot_id.");
        const manifest = await readManifest(hf, snapId);
        if (!manifest) throw new Error(`Snapshot ${snapId} has no manifest.`);
        return {
          ok: true, status: "success", tool: "retrieve_workspace", action: "manifest",
          snapshot_id: snapId,
          v: manifest.v,
          snapshot_type: snapshotTypeOf(manifest.source),
          generation: manifest.generation,
          created_at: manifest.createdAt,
          parent_snapshot_id: manifest.parentSnapshotId ?? null,
          session_id: manifest.sessionId ?? null,
          report: manifest.report ?? null,
          total_files: manifest.totalFiles,
          total_bytes: manifest.totalBytes,
          dirs: manifest.dirs ?? [],
          deleted: manifest.deleted ?? [],
          files: manifest.files.slice(0, 400).map((f) => ({
            path: f.path, size: f.size,
            sha256: f.sha256.slice(0, 16),
            parts: f.parts,
          })),
          files_listed: Math.min(manifest.files.length, 400),
          files_truncated: manifest.files.length > 400,
          guidance: "Use browse for a directory view, read_file(s) for contents, restore_files to recover specific files.",
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "manifest",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "manifest read failed" }],
        };
      }
    }

    // ── READ_FILES: batch file contents from a snapshot. ──────────────────
    if (action === "read_files") {
      const { readSnapshotFile, readPointer } = await import("@/lib/hf/workspace-snapshots");
      const raw2 = args as Record<string, unknown>;
      const wanted: string[] = Array.isArray(args.paths)
        ? args.paths.map(String)
        : typeof raw2.paths === "string"
          ? [raw2.paths]
          : args.path
            ? [args.path]
            : [];
      if (!wanted.length) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "read_files",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "VALIDATION", message: "read_files needs paths (array) or path (browse a snapshot first to find files)." }],
        };
      }
      try {
        const snapId =
          snapshotIdArg ?? (await readPointer(hf))?.snapshotId ?? null;
        if (!snapId) throw new Error("No snapshot exists yet — push first, or pass snapshot_id.");
        const files = await Promise.all(
          wanted.slice(0, 10).map(async (p) => {
            const clean = p.trim().replace(/^\.\//, "").replace(/^\/+/, "");
            try {
              const bytes = await readSnapshotFile(hf, snapId, clean);
              const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 24_576));
              const binary = /\u0000/.test(text);
              return {
                path: clean, size: bytes.length,
                content: binary ? null : text,
                truncated: bytes.length > 24_576,
                binary,
                error: null as string | null,
              };
            } catch (e) {
              return {
                path: clean, size: 0, content: null, truncated: false, binary: false,
                error: e instanceof Error ? e.message : "read failed",
              };
            }
          }),
        );
        const failures = files.filter((f) => f.error).length;
        return {
          ok: failures < files.length, status: failures === 0 ? "success" : "partial",
          tool: "retrieve_workspace", action: "read_files",
          snapshot_id: snapId,
          files,
          guidance: "Contents are hash-verified reads from the snapshot — nothing was modified.",
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "read_files",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "read_files failed" }],
        };
      }
    }

    // ── DIFF: compare two snapshots, or a snapshot vs the local sandbox. ──
    if (action === "diff") {
      const { readManifest, readPointer } = await import("@/lib/hf/workspace-snapshots");
      try {
        const snapA =
          snapshotIdArg ?? (await readPointer(hf))?.snapshotId ?? null;
        if (!snapA) throw new Error("No snapshot exists yet — push first, or pass snapshot_id.");
        const manifestA = await readManifest(hf, snapA);
        if (!manifestA) throw new Error(`Snapshot ${snapA} has no manifest.`);
        const raw2 = args as Record<string, unknown>;
        const snapBArg =
          (typeof args.compare_snapshot_id === "string" && args.compare_snapshot_id) ||
          (typeof raw2.compareSnapshotId === "string" && raw2.compareSnapshotId) ||
          (typeof raw2.base_snapshot_id === "string" && raw2.base_snapshot_id) ||
          undefined;
        const byPath = (m: typeof manifestA) => new Map(m.files.map((f) => [f.path, f]));

        const fmt = (added: string[], modified: Array<{ path: string; note: string }>, deleted: string[], unchanged: number) => ({
          ok: true, status: "success", tool: "retrieve_workspace", action: "diff",
          snapshot_a: snapA,
          added: added.sort().slice(0, 400),
          modified: modified.slice(0, 400),
          deleted: deleted.sort().slice(0, 400),
          counts: {
            added: added.length, modified: modified.length,
            deleted: deleted.length, unchanged,
          },
          truncated: added.length + modified.length + deleted.length > 1200,
          durationMs: 0, errors: [],
        });

        // Two snapshots: structural manifest diff.
        if (snapBArg) {
          const manifestB = await readManifest(hf, snapBArg);
          if (!manifestB) throw new Error(`Snapshot ${snapBArg} has no manifest.`);
          const a = byPath(manifestA);
          const b = byPath(manifestB);
          const added: string[] = [];
          const modified: Array<{ path: string; note: string }> = [];
          let unchanged = 0;
          for (const [p, fb] of b) {
            const fa = a.get(p);
            if (!fa) { added.push(p); continue; }
            if (fa.sha256 !== fb.sha256 || fa.size !== fb.size) modified.push({ path: p, note: `size ${fa.size} → ${fb.size}` });
            else unchanged++;
          }
          const deleted = [...a.keys()].filter((p) => !b.has(p));
          return {
            ...fmt(added, modified, deleted, unchanged),
            snapshot_b: snapBArg,
            note: `Comparing snapshot ${snapA} (base) → ${snapBArg} (newer): "added" = present in ${snapBArg} only; "deleted" = present in ${snapA} only.`,
          };
        }

        // One snapshot vs the CURRENT sandbox (hashed walk when available).
        const sbx = await chatSandboxForCtx(ctx);
        if (!sbx) {
          return {
            ok: false, status: "error", tool: "retrieve_workspace", action: "diff",
            filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
            metrics: {}, durationMs: 0,
            errors: [{ code: "E2B_UNAVAILABLE", message: NO_KEY_ERROR }],
          };
        }
        let local: Array<{ path: string; size: number; sha256?: string }>;
        try {
          local = typeof sbx.client.walkFilesHashed === "function"
            ? await sbx.client.walkFilesHashed()
            : await sbx.client.walkFiles();
        } catch {
          local = await sbx.client.walkFiles();
        }
        const a = byPath(manifestA);
        const localMap = new Map(local.map((f) => [f.path.replace(/^\/+/, ""), f]));
        const added: string[] = [];
        const modified: Array<{ path: string; note: string }> = [];
        let unchanged = 0;
        for (const [p, fl] of localMap) {
          const fa = a.get(p);
          if (!fa) { added.push(p); continue; }
          if (fl.sha256) {
            if (fl.sha256 !== fa.sha256) modified.push({ path: p, note: "content differs (hash mismatch)" });
            else unchanged++;
          } else if (fl.size !== fa.size) {
            modified.push({ path: p, note: `size ${fa.size} → ${fl.size} (hash unavailable)` });
          } else unchanged++;
        }
        const deleted = [...a.keys()].filter((p) => !localMap.has(p));
        return {
          ...fmt(added, modified, deleted, unchanged),
          compared_against: "current_sandbox",
          local_files: local.length,
          snapshot_files: manifestA.totalFiles,
          note: `Comparing snapshot ${snapA} against the CURRENT sandbox: "added" = local-only files; "deleted" = snapshot files missing locally (a reset sandbox shows almost everything deleted).`,
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "diff",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "KV_READ_FAILED", message: e instanceof Error ? e.message : "diff failed" }],
        };
      }
    }

    // ── RESTORE_FILES: selective restore from a snapshot. ──────────────────
    if (action === "restore_files") {
      const { readSnapshotFile, readPointer } = await import("@/lib/hf/workspace-snapshots");
      const raw2 = args as Record<string, unknown>;
      const wanted: string[] = Array.isArray(args.paths)
        ? args.paths.map(String)
        : typeof raw2.paths === "string"
          ? [raw2.paths]
          : args.path
            ? [args.path]
            : [];
      if (!wanted.length) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "restore_files",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "VALIDATION", message: "restore_files needs paths (array) — browse the snapshot first to find files." }],
        };
      }
      const sbx = await chatSandboxForCtx(ctx);
      if (!sbx) {
        return {
          ...EMPTY_RETRIEVE,
          errors: [{ code: "E2B_UNAVAILABLE", message: NO_KEY_ERROR }],
        };
      }
      try {
        const { bytesToBase64 } = await import("@/lib/hf/workspace-snapshots");
        const snapId =
          snapshotIdArg ?? (await readPointer(hf))?.snapshotId ?? null;
        if (!snapId) throw new Error("No snapshot exists yet — push first, or pass snapshot_id.");
        const results: Array<{ path: string; ok: boolean; size: number; error?: string }> = [];
        const batch: Array<{ path: string; base64: string }> = [];
        for (const p of wanted.slice(0, 40)) {
          const clean = p.trim().replace(/^\.\//, "").replace(/^\/+/, "");
          try {
            const bytes = await readSnapshotFile(hf, snapId, clean);
            batch.push({ path: clean, base64: bytesToBase64(bytes) });
            results.push({ path: clean, ok: true, size: bytes.length });
          } catch (e) {
            results.push({ path: clean, ok: false, size: 0, error: e instanceof Error ? e.message : "read failed" });
          }
        }
        let writeErrors = 0;
        if (batch.length) {
          try {
            const res = await sbx.client.batchWriteBytes(batch);
            writeErrors = res.errors?.length ?? 0;
            for (const err of res.errors ?? []) {
              const r = results.find((x) => x.path === err.path);
              if (r) { r.ok = false; r.error = err.error; }
            }
          } catch (e) {
            writeErrors = batch.length;
            for (const r of results) { r.ok = false; r.error = e instanceof Error ? e.message : "write failed"; }
          }
        }
        const okCount = results.filter((r) => r.ok).length;
        if (okCount) {
          bumpWorkspaceVersion("files");
        }
        return {
          ok: okCount > 0, status: okCount === results.length ? "success" : "partial",
          tool: "retrieve_workspace", action: "restore_files",
          snapshot_id: snapId,
          files: results,
          restored: okCount,
          failed: results.length - okCount,
          note: "Selective restore: ONLY the listed files were written into the current workspace — everything else is untouched.",
          guidance: "Verify with list_folder / read_file, then continue the task. A full restore (action: 'restore') replaces extraneous files too.",
          durationMs: 0, errors: [],
        };
      } catch (e) {
        return {
          ok: false, status: "error", tool: "retrieve_workspace", action: "restore_files",
          filesTotal: 0, filesReused: 0, filesDownloaded: 0, filesDeleted: 0, filesVerified: 0,
          metrics: {}, durationMs: 0,
          errors: [{ code: "RESTORE_FAILED", message: e instanceof Error ? e.message : "restore_files failed" }],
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

DECIDE FIRST: no arguments LISTS every commit/snapshot (id, generation, date, files, size, type, active flag) plus the local workspace state — if the sandbox reports "empty" or "default" (a reset sandbox), restore instead of rebuilding work from scratch.
- action list (default) — every commit + the active one (git log).
- action details — one commit's full metadata + change report (git show --stat).
- action manifest — the commit's complete file manifest.
- action browse — a snapshot's file tree at a path (git ls-tree).
- action read_file / read_files — file content(s) from a snapshot (git show).
- action diff — compare two snapshots, or one vs the current sandbox (git diff).
- action blobs — the content-addressed blob inventory.
- action restore — restore the latest active snapshot (git pull) or a specific snapshot_id (git checkout). Incremental, hash-verified; one corrupt blob no longer aborts the restore — everything else is restored and the corrupt file is listed in filesSkipped.
- action restore_files — restore ONLY specific paths (git checkout <commit> -- <path>).

Use it whenever the workspace looks empty/stale/reset, files are missing, or the user asks to pull/restore their work.`,
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "list",
          "restore",
          "browse",
          "read_file",
          "read_files",
          "blobs",
          "details",
          "manifest",
          "diff",
          "restore_files",
          "search",
        ],
        description: "What to do. Omit (or 'list') to list commits and decide first.",
      },
      snapshot_id: { type: "string", description: "Target snapshot id (from list). Defaults to the active snapshot." },
      compare_snapshot_id: { type: "string", description: "Second snapshot for action 'diff'. Omit to diff against the CURRENT sandbox." },
      path: { type: "string", description: "Path for browse (directory) or read_file (file), workspace-relative." },
      paths: { type: "array", items: { type: "string" }, description: "Multiple paths for read_files / restore_files." },
      query: { type: "string", description: "action 'search': the filename / folder / content keyword to find." },
      mode: { type: "string", enum: ["filename", "content", "all"], description: "action 'search': filename, content, or both (default all)." },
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

// ---------------------------------------------------------------------------
// SNAPSHOT-INTELLIGENCE GRANULAR TOOLS (Agent-Honesty PRD §2.1) — the
// dedicated per-capability names the agent can call directly. Each is a
// thin, typed alias over the SAME retrieve_workspace handler, so behavior,
// results and tests stay identical to the action-based surface.
// ---------------------------------------------------------------------------

function snapshotAlias(
  name: string,
  description: string,
  params: Record<string, unknown>,
  ctxParams: Array<"snapshot_id" | "path" | "paths" | "compare_snapshot_id">,
) {
  registerTool(
    name,
    description,
    {
      type: "object",
      properties: Object.fromEntries(
        ctxParams.map((p) => [
          p,
          p === "paths"
            ? { type: "array", items: { type: "string" }, description: "Workspace-relative file paths (multiple)." }
            : { type: "string", description: p === "snapshot_id" ? "Snapshot id (from list_snapshots / retrieve_workspace list)." : p === "path" ? "Workspace-relative path." : "The second snapshot to compare against." },
        ]),
      ),
      additionalProperties: false,
    },
    async (args: Record<string, unknown>, ctx) => {
      const { executeToolByName } = await import("./registry");
      return executeToolByName("retrieve_workspace", { ...params, ...args }, ctx);
    },
    false,
    "workspace",
  );
}

snapshotAlias(
  "list_snapshots",
  `List every workspace snapshot: NAME (human-readable — show names to the user, not raw ids), id, generation, created_at, file count, bytes, source, snapshot_type ("agent_job" = intentional agent push with a change report; "automatic_backup" = lifecycle backup; "manual"; "restore_point"), active + protected flags — PLUS the local sandbox state ("empty" / "default" = a RESET sandbox → restore instead of rebuilding). Decide FIRST, restore second.`,
  { action: "list" },
  [],
);

snapshotAlias(
  "get_snapshot_details",
  `Full metadata of one snapshot: NAME, parent snapshot, session id, generation, created_at, source/type, changed/deleted file counts, and the full AGENT CHANGE REPORT (added / modified / deleted / partially_completed / pending / verification) when the snapshot was an intentional agent push. Defaults to the active snapshot.`,
  { action: "details" },
  ["snapshot_id"],
);

snapshotAlias(
  "list_snapshot_files",
  `List a snapshot's files at a directory path (Agent-Honesty PRD §2.1): dirs + files + sizes, workspace-relative, 400-entry cap. Defaults to the active snapshot's root. Read-only.`,
  { action: "browse" },
  ["snapshot_id", "path"],
);

snapshotAlias(
  "read_snapshot_file",
  `Read one file's hash-verified text content from a snapshot (Agent-Honesty PRD §2.1) — up to 24 KB; larger files are truncated, binaries flagged. Defaults to the active snapshot. Read-only.`,
  { action: "read_file" },
  ["snapshot_id", "path"],
);

snapshotAlias(
  "read_snapshot_files",
  `Read MULTIPLE files' contents from a snapshot in one call (Agent-Honesty PRD §2.1) — up to 10 paths, 24 KB each, per-file status. Defaults to the active snapshot. Read-only.`,
  { action: "read_files" },
  ["snapshot_id", "paths"],
);

snapshotAlias(
  "compare_snapshots",
  `Compare two snapshots (pass snapshot_id + compare_snapshot_id), or one snapshot against the CURRENT sandbox (snapshot_id only): lists added / modified / deleted files with counts (Agent-Honesty PRD §2.1). A reset sandbox shows almost all snapshot files as "deleted" — that is the definitive reset signal. Read-only.`,
  { action: "diff" },
  ["snapshot_id", "compare_snapshot_id"],
);

snapshotAlias(
  "restore_snapshot_files",
  `Restore ONLY specific files from a snapshot into the current workspace (Agent-Honesty PRD §2.1) — up to 40 paths; everything else stays untouched. Per-file status is reported; verify with read_file afterwards. Use after a reset to recover exactly what you need.`,
  { action: "restore_files" },
  ["snapshot_id", "paths"],
);

snapshotAlias(
  "get_snapshot_manifest",
  `A snapshot's complete file manifest: NAME, version, generation, parent, session, change report, total files/bytes, empty dirs, deletion records, and the per-file list (path, size, sha256 prefix, parts — 400-entry cap). Defaults to the active snapshot. Read-only.`,
  { action: "manifest" },
  ["snapshot_id"],
);

// SEARCH SNAPSHOTS (PRD 2026-12-22): a dedicated subtool — search EVERY
// snapshot by filename / folder name / file CONTENT (keyword or code
// snippet). Operates on the snapshots' REAL data (manifests + actual blob
// bytes), reports each match with the snapshot's id + NAME + matched paths
// + a content preview, and reports inaccessible/expired snapshots and
// over-cap snapshots explicitly — nothing silently skipped, nothing
// hallucinated.
registerTool(
  "search_snapshots",
  `Search ALL workspace snapshots by file name (exact or partial), FOLDER name, or file CONTENT (text keyword / code snippet). Returns every matching snapshot (id + name) with its matched file paths, match type and a content preview. Searches the snapshots' real data, not metadata; inaccessible snapshots are reported with the reason (never silently skipped). Use this to find which snapshot holds a file or a piece of code before restoring.`,
  {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "What to find: a file name (e.g. 'parser.py'), a folder name (e.g. 'src/auth'), or a content keyword / code snippet (e.g. 'def normalize_token').",
      },
      mode: {
        type: "string",
        enum: ["filename", "content", "all"],
        description: "Match file names + folders only ('filename'), file contents only ('content'), or both (default 'all').",
      },
      snapshot_ids: {
        type: "array",
        items: { type: "string" },
        description: "Optional: restrict the search to these snapshot ids. Default: all snapshots (newest 24; older ones are reported as not scanned).",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const { executeToolByName } = await import("./registry");
    return executeToolByName(
      "retrieve_workspace",
      {
        action: "search",
        query: args.query,
        mode: args.mode,
        snapshot_ids: args.snapshot_ids,
      },
      ctx,
    );
  },
  false,
  "workspace",
);

// FUSE SNAPSHOTS (PRD 2026-12-22): merge MULTIPLE snapshots' real contents
// into one folder in the current sandbox. Deterministic conflict rule,
// every conflict reported, originals untouched, fused tree VERIFIED before
// success is claimed.
registerTool(
  "fuse_snapshots",
  `Fuse (merge) two or more snapshots into ONE folder inside the current sandbox workspace. Reads each snapshot's REAL file contents, preserves directory structure, and writes the merged tree to a target folder (default "fused-snapshots/<timestamp>"). CONFLICT RULE (deterministic): snapshots apply as layers in the order given — for a path present in several snapshots, the LAST snapshot in the list wins; every collision is reported (winner + losers + whether the content even differed). The source snapshots are NEVER modified, and the result is INDEPENDENTLY accessible at the target path. The fused tree is verified (walk + size check) before success is claimed; inaccessible source snapshots abort the fuse with the real reason. Use it when the user wants work from several snapshots combined — e.g. "merge the files from snapshot A and B into one folder".`,
  {
    type: "object",
    properties: {
      snapshot_ids: {
        type: "array",
        items: { type: "string" },
        description: "Two or more snapshot ids to fuse, in layer order (later entries override earlier ones for the same path).",
      },
      target_path: {
        type: "string",
        description: "Workspace-relative folder for the fused tree (default \"fused-snapshots/<timestamp>\"). Must not collide with the sources' role — it is a plain folder in the sandbox.",
      },
    },
    required: ["snapshot_ids"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const creds = await resolveHfForCtx(ctx);
    if (!creds.ok || !creds.hf || !creds.userId) {
      return {
        ok: false, status: "not_configured", tool: "fuse_snapshots",
        errors: [creds.error ?? { code: "HF_NOT_CONFIGURED", message: "Hugging Face is not configured" }],
      };
    }
    const sbx = await chatSandboxForCtx(ctx);
    if (!sbx) {
      return {
        ok: false, status: "error", tool: "fuse_snapshots",
        errors: [{ code: "E2B_UNAVAILABLE", message: NO_KEY_ERROR }],
      };
    }
    const { fuseSnapshots } = await import("@/lib/hf/workspace-snapshots");
    const ids = Array.isArray(args.snapshot_ids)
      ? args.snapshot_ids.map(String).filter(Boolean)
      : [];
    let result;
    try {
      result = await fuseSnapshots(creds.hf.hf, sbx.client, {
        snapshotIds: ids,
        targetPath: typeof args.target_path === "string" && args.target_path.trim() ? args.target_path.trim() : undefined,
        signal: ctx.signal,
      });
    } catch (e) {
      result = {
        ok: false, status: "error", tool: "fuse_snapshots" as const,
        targetPath: "", snapshotIds: ids, filesPlanned: 0, filesWritten: 0,
        filesVerified: 0, emptyDirsWritten: 0, conflicts: [], totalBytes: 0,
        verification: { checked: false, matched: 0, missing: [], size_mismatches: [] },
        originalsUntouched: true, durationMs: 0,
        errors: [{ code: "FUSE_FAILED", message: e instanceof Error ? e.message : "fuse failed" }],
      };
    }
    if (result.ok) {
      bumpWorkspaceVersion("files");
      markPersistedClean();
    }
    return {
      ...result,
      conflict_rule: "Last snapshot in snapshot_ids wins for the same path (layers apply in order).",
      guidance: result.ok
        ? `Fused tree verified at ${result.targetPath} (${result.filesVerified} file(s) match). ${result.conflicts.length} conflict(s) resolved — read the fused files with list_folder / read_file. The SOURCE snapshots are untouched.`
        : result.errors[0]?.message ?? "The fuse failed — nothing was claimed.",
    };
  },
  false,
  "workspace",
);

// Keep the auto-persist module referenced so tree-shaking can never drop
// the lifecycle hook when only the tools are imported.
export { finalizeWorkspaceCheckpoint };
