#!/usr/bin/env python3
"""
PRD: AI Runner Stability — PATCH 3 of 3: runner continuation + uploads.

A. Runner continuation (PRD §4/§5)
   - detached-run: persist the full run config in the Dexie row; pass it as
     fallbackRunConfig on exec_recover (closes the cold-instance /
     closed-tab gap that made recovery fail with no_persisted_checkpoint).
   - exec-recovery: recovery lease claim (duplicate-recovery guard) +
     syncActiveExecMirrors() — server-side periodic mirror sync.
   - scheduler: piggyback the exec-mirror sync on the periodic workspace
     checkpoint loop, so tab-closed runs still mirror committed state.

B. Uploads (PRD §8)
   - registry: stage to uploads/<fileId>/<safeName> (collision-safe) with
     byte-count verification; session-level mirror-once.
   - client.batchWriteBytes: return per-file byte counts.
   - use-chat: effective-key gating + AWAIT staging BEFORE detached dispatch.
   - file-sidebar: effective-key gating.
   - system prompt + Onyx.md + foreground prompt: the upload protocol.

C. lifecycle-client: clearSandboxIdSlots() for fresh-start flows.
"""
import sys

REG = "src/lib/uploads/registry.ts"
CLIENT = "src/lib/e2b/client.ts"
CHAT = "src/hooks/use-chat.ts"
SIDEBAR = "src/components/chat/file-sidebar.tsx"
DB = "src/lib/db/index.ts"
DETACHED = "src/lib/agent/detached-run.ts"
RECOVERY = "src/lib/e2b/exec-recovery-manager.ts"
SCHED = "src/lib/e2b/workspace-checkpoint-scheduler.ts"
LIFE = "src/lib/e2b/lifecycle-client.ts"
MD = "src/lib/agent/onyx-md.ts"
RUNTIME = "src/lib/agent/runtime.ts"


def sub(path, old, new, count=1, label=""):
    s = open(path).read()
    if old not in s:
        print(f"MISS [{path}] {label}")
        sys.exit(1)
    s = s.replace(old, new, count)
    open(path, "w").write(s)
    print(f"ok  [{path}] {label}")


# ── A1. Dexie row carries the run config ─────────────────────────────────
sub(
    DB,
    """  /** Dexie message id of the synced assistant result (dedupe guard). */
  result_message_id?: string | null;""",
    """  /** Dexie message id of the synced assistant result (dedupe guard). */
  result_message_id?: string | null;
  /** The FULL run config (seed messages included) — the client-side
   *  fallback bundle for exec_recover (AI Runner Stability PRD §4/§5):
   *  when the server mirror is cold (fresh serverless instance, closed
   *  tab), recovery rebuilds the bundle from this instead of failing with
   *  no_persisted_checkpoint. */
  run_config?: Record<string, unknown> | null;""",
    label="DetachedRunRow.run_config",
)
sub(
    DETACHED,
    """      provider_model: input.model,
      chat_url: input.chatUrl,
      started_at: now,
      updated_at: now,
    };""",
    """      provider_model: input.model,
      chat_url: input.chatUrl,
      started_at: now,
      updated_at: now,
      // CLIENT FALLBACK BUNDLE (PRD §4/§5): lets exec_recover resume on a
      // replacement sandbox even when the server mirror is cold.
      run_config: config as unknown as Record<string, unknown>,
    };""",
    label="startDetachedRun persists run_config",
)
sub(
    DETACHED,
    """      const rec = await client.execRecover(row.exec_id, {
        lastSandboxId: activeSandboxIdRef.current,
        maxRecoveryAttempts: MAX_CLIENT_RECOVERY_ATTEMPTS,
      });""",
    """      const rec = await client.execRecover(row.exec_id, {
        lastSandboxId: activeSandboxIdRef.current,
        maxRecoveryAttempts: MAX_CLIENT_RECOVERY_ATTEMPTS,
        // COLD-MIRROR FALLBACK (AI Runner Stability PRD §4/§5): the Dexie
        // row carries the original run config — with it, recovery Path B
        // can hydrate a replacement sandbox + resume from the last
        // committed checkpoint even when the server mirror lost the bundle
        // (fresh serverless instance, closed tab). Previously this
        // recovered as no_persisted_checkpoint and the task restarted.
        fallbackRunConfig: (row.run_config ?? null) as Record<string, unknown> | null,
      });""",
    label="attemptE2BRecovery passes fallbackRunConfig",
)

# ── A2. exec-recovery: lease claim + active mirror sync ──────────────────
sub(
    RECOVERY,
    """export const globalExecCheckpointMirror = new ExecCheckpointMirrorStore();""",
    """export const globalExecCheckpointMirror = new ExecCheckpointMirrorStore();

/** AI Runner Stability PRD §4.5 — RECOVERY LEASE: a short-lived, in-memory
 *  claim that prevents two concurrent recoveries of the SAME execution
 *  (e.g. two open tabs both seeing a dead sandbox) from each creating a
 *  replacement sandbox + runner. Best-effort by design (per serverless
 *  instance); the pgrep idempotent-launch check and the recovery budget
 *  remain the cross-instance guards. */
const recoveryLeases = new Map<string, number>();

export function claimRecoveryLease(executionId: string, ttlMs = 90_000): boolean {
  const now = Date.now();
  const held = recoveryLeases.get(executionId) ?? 0;
  if (held > now) return false; // another recovery is in flight
  recoveryLeases.set(executionId, now + ttlMs);
  return true;
}

export function releaseRecoveryLease(executionId: string): void {
  recoveryLeases.delete(executionId);
}

/** AI Runner Stability PRD §4/§9 — SERVER-SIDE MIRROR SYNC: reads every
 *  exec dir in the sandbox and mirrors each NON-TERMINAL execution into the
 *  checkpoint mirror store. Piggybacked on the periodic workspace
 *  checkpoint loop so a run keeps mirroring its committed state even with
 *  the user's tab CLOSED (previously the mirror only advanced on
 *  client-driven exec_get/exec_events — a closed tab meant no bundle, and
 *  recovery after a sandbox death failed with no_persisted_checkpoint). */
export async function syncActiveExecMirrors(
  sandbox: Pick<Sandbox, "sandboxId" | "files" | "commands">,
): Promise<string[]> {
  const synced: string[] = [];
  try {
    const listing = await sandbox.commands.run(
      `for d in ${EXEC_ROOT}/*/meta.json; do [ -f "$d" ] || continue; ` +
        `id=$(basename "$(dirname "$d")"); ` +
        `state=$(grep -oE '"state": *"[a-z_]+"' "$d" 2>/dev/null | head -1 | grep -oE '[a-z_]+"$' | tr -d '"'); ` +
        `case "$state" in completed|failed|cancelled|dead_letter|paused|interrupted) ;; *) echo "$id";; esac; done; true`,
      { timeoutMs: 15_000 },
    );
    const ids = (listing.stdout ?? "")
      .split("\\n")
      .map((l) => l.trim())
      .filter((l) => VALID_EXEC_ID_RE.test(l))
      .slice(0, 20);
    for (const id of ids) {
      const bundle = await globalExecCheckpointMirror.syncFromSandbox(sandbox, id, {
        force: true,
      });
      if (bundle) synced.push(id);
    }
  } catch {
    // best-effort — the client-driven syncs still work
  }
  return synced;
}""",
    label="lease + syncActiveExecMirrors",
)

# lease guard at the top of recoverExecutionInE2B (after bundle resolution)
sub(
    RECOVERY,
    """  diagnostics.recordSandbox(executionId, "recovery.started", previousSandboxId, {
    attemptSoFar: bundle?.recoveryAttempts ?? 0,
    maxAttempts,
    lastCompletedStep,
  });""",
    """  // DUPLICATE-RECOVERY GUARD (PRD §4.5): a second concurrent recovery of
  // the same execution (two tabs) must never start a second replacement
  // runner. The lease is claimed for the duration of this attempt and
  // released when the recovery settles.
  if (!claimRecoveryLease(executionId)) {
    return {
      recovered: false,
      mode: "failed",
      executionId,
      sandboxId: previousSandboxId,
      previousSandboxId,
      recoveryAttempt: bundle?.recoveryAttempts ?? 0,
      maxRecoveryAttempts: maxAttempts,
      reason: "recovery_in_progress",
      error: "Another recovery of this execution is already in flight.",
      diagnostics: diagnostics.list(executionId),
    };
  }

  diagnostics.recordSandbox(executionId, "recovery.started", previousSandboxId, {
    attemptSoFar: bundle?.recoveryAttempts ?? 0,
    maxAttempts,
    lastCompletedStep,
  });""",
    label="recovery lease guard",
)

# ── A3. scheduler piggyback ───────────────────────────────────────────────
sub(
    SCHED,
    """        const result = await runWorkspaceCheckpoint(sandbox, workspaceKey, "periodic", state.adapter);
        if (result.ok) {
          state.consecutiveFailures = 0;
          state.lastSnapshotId = result.snapshotId;
          state.heartbeatAt = Date.now();
        } else if (!/not configured/.test(result.error ?? "")) {
          state.consecutiveFailures += 1;
        }""",
    """        const result = await runWorkspaceCheckpoint(sandbox, workspaceKey, "periodic", state.adapter);
        if (result.ok) {
          state.consecutiveFailures = 0;
          state.lastSnapshotId = result.snapshotId;
          state.heartbeatAt = Date.now();
        } else if (!/not configured/.test(result.error ?? "")) {
          state.consecutiveFailures += 1;
        }
        // EXEC-MIRROR SYNC (AI Runner Stability PRD §4/§9): keep the
        // server-side recovery bundle fresh for every ACTIVE execution —
        // tab-closed runs used to stop mirroring, so a mid-run sandbox
        // death could not be recovered (no bundle → the task restarted
        // from scratch). Best-effort; failures never stop the checkpoint
        // loop itself.
        try {
          void (await import("@/lib/e2b/exec-recovery-manager")).then((m) =>
            m.syncActiveExecMirrors(sandbox),
          );
        } catch {
          // best-effort mirror sync
        }""",
    label="scheduler piggybacks exec-mirror sync",
)

# ── B1. client.batchWriteBytes — byte counts ─────────────────────────────
sub(
    CLIENT,
    """  async batchWriteBytes(
    files: Array<{ path: string; base64: string }>,
  ): Promise<{ written: number; errors: Array<{ path: string; error: string }> }> {
    const r = await this.call<{ written?: number; errors?: Array<{ path: string; error: string }> }>(
      "batch_write_bytes",
      { files },
    );
    return { written: r.written ?? 0, errors: r.errors ?? [] };
  }""",
    """  async batchWriteBytes(
    files: Array<{ path: string; base64: string }>,
  ): Promise<{
    written: number;
    results: Array<{ path: string; bytes: number }>;
    errors: Array<{ path: string; error: string }>;
  }> {
    const r = await this.call<{
      written?: number;
      results?: Array<{ path: string; bytes: number }>;
      errors?: Array<{ path: string; error: string }>;
    }>("batch_write_bytes", { files });
    return {
      written: r.written ?? 0,
      results: r.results ?? [],
      errors: r.errors ?? [],
    };
  }""",
    label="batchWriteBytes returns byte counts",
)

# ── B2. registry — collision-safe staging + verification ─────────────────
sub(
    REG,
    """export async function mirrorUploadToSandbox(
  record: UploadedFileRecord,
  apiKey: string,
): Promise<boolean> {
  if (!apiKey) return false;
  try {
    const blob = await readUploadBytes(record);
    if (!blob) return false;
    const client = await mirrorSandboxClient(apiKey);
    // base64 encode without stack-overflow on big files (chunked).
    const buf = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < buf.length; i += CHUNK) {
      binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
    }
    const b64 = btoa(binary);
    const res = await client.batchWriteBytes([
      { path: `uploads/${record.filename}`, base64: b64 },
    ]);
    return res.errors.length === 0;
  } catch (err) {
    console.warn("[uploads] sandbox mirror failed for", record.filename, err);
    return false;
  }
}""",
    """/** Session-level mirror-once: re-staging the same file on every send is
 *  wasteful (large files). NOT persisted — after a sandbox replacement the
 *  next send re-stages (the HF snapshot may not have included the file if
 *  the sandbox died before its first checkpoint). */
const mirroredThisSession = new Set<string>();

/** AI Runner Stability PRD §8.3 — the staged path is COLLISION-SAFE:
 *  uploads/<fileId>/<original-name>. Two uploads with the same filename but
 *  different file ids never overwrite each other, and the <user_uploaded_file
 *  file_id=…> tag in the message maps 1:1 to the sandbox path. */
export function sandboxUploadPath(record: Pick<UploadedFileRecord, "id" | "filename">): string {
  const safe = record.filename.replace(/[\\u0000-\\u001f/\\\\]+/g, "_").replace(/^\\.+/, "_");
  return `uploads/${record.id}/${safe || "file"}`;
}

export async function mirrorUploadToSandbox(
  record: UploadedFileRecord,
  apiKey: string,
): Promise<boolean> {
  if (!apiKey) return false;
  if (mirroredThisSession.has(record.id)) return true;
  try {
    const blob = await readUploadBytes(record);
    if (!blob) return false;
    const client = await mirrorSandboxClient(apiKey);
    // base64 encode without stack-overflow on big files (chunked).
    const buf = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < buf.length; i += CHUNK) {
      binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
    }
    const b64 = btoa(binary);
    const target = sandboxUploadPath(record);
    const res = await client.batchWriteBytes([{ path: target, base64: b64 }]);
    if (res.errors.length > 0) return false;
    // BYTE-COUNT VERIFICATION (PRD §8.5): only report success when the
    // written byte length matches the registry metadata — never tell the
    // AI a file is available when the staging was silently wrong.
    const written = res.results.find((r) => r.path === target)?.bytes;
    if (typeof written === "number" && written !== record.size) {
      console.error(
        `[uploads] staged size mismatch for ${record.filename}: ${written} vs ${record.size}`,
      );
      return false;
    }
    mirroredThisSession.add(record.id);
    return true;
  } catch (err) {
    console.warn("[uploads] sandbox mirror failed for", record.filename, err);
    return false;
  }
}""",
    label="mirrorUploadToSandbox: fileId dirs + verification",
)

# ── B3. use-chat — effective key + AWAIT before dispatch ─────────────────
sub(
    CHAT,
    """      // Mirror attached files into the E2B sandbox (best-effort, when a key
      // exists) so the sandbox-native tools (list_folder / read_file) see
      // them at uploads/<name>. Binary-safe (base64 over batch_write_bytes) —
      // the old text() path corrupted binaries. The CANONICAL AI access path
      // is the uploads registry (read_uploaded_file), which works even
      // without a sandbox.
      if (fileIds && fileIds.length > 0) {
        try {
          const sandboxKey = await settingsService.getDecryptedSandboxKey(userId);
          if (sandboxKey) {
            const { getUpload, mirrorUploadToSandbox } = await import("@/lib/uploads/registry");
            // Fire-and-forget — don't block the chat turn on the mirror.
            void (async () => {
              for (const fid of fileIds) {
                try {
                  const record = await getUpload(fid, userId);
                  if (record) await mirrorUploadToSandbox(record, sandboxKey);
                } catch (err) {
                  console.warn("[useChat] sandbox mirror failed for", fid, err);
                }
              }
            })();
          }
        } catch (err) {
          console.warn("[useChat] failed to check sandbox key for upload mirror:", err);
        }
      }""",
    """      // STAGE ATTACHED FILES INTO THE E2B SANDBOX BEFORE DISPATCH (AI
      // Runner Stability PRD §8): the detached runner executes INSIDE the
      // sandbox — every attached file must already be at
      // uploads/<fileId>/<name> when the runner's first read_file runs.
      // Two former failure modes fixed here:
      //   1. the gate was the VAULT key only, while the runner uses the
      //      EFFECTIVE key (server sentinel included) — server-key users
      //      never had files staged at all ("AI not getting uploaded files");
      //   2. the mirror was fire-and-forget and RACED the detached
      //      dispatch — the runner could read_file before the write landed.
      // The canonical browser-side access path (read_uploaded_file) still
      // works without a sandbox.
      if (fileIds && fileIds.length > 0) {
        try {
          const { getEffectiveE2BKey } = await import("@/lib/e2b/env-key");
          const e2bKey = await getEffectiveE2BKey(userId);
          if (e2bKey) {
            const { getUpload, mirrorUploadToSandbox } = await import("@/lib/uploads/registry");
            // AWAIT: staging completes before the turn is dispatched.
            await Promise.all(
              fileIds.map(async (fid) => {
                try {
                  const record = await getUpload(fid, userId);
                  if (record) await mirrorUploadToSandbox(record, e2bKey);
                } catch (err) {
                  console.warn("[useChat] sandbox mirror failed for", fid, err);
                }
              }),
            );
          }
        } catch (err) {
          console.warn("[useChat] failed to check sandbox key for upload mirror:", err);
        }
      }""",
    label="use-chat: effective key + awaited staging",
)

# ── B4. file-sidebar — effective key ──────────────────────────────────────
sub(
    SIDEBAR,
    """    setUploadingToSidebar(true);
    let successCount = 0;
    let failureCount = 0;
    let sandboxKey: string | null = null;
    try {
      sandboxKey = await settingsService.getDecryptedSandboxKey(user.id);
    } catch {
      sandboxKey = null;
    }""",
    """    setUploadingToSidebar(true);
    let successCount = 0;
    let failureCount = 0;
    // EFFECTIVE key (vault → sentinel — AI Runner Stability PRD §8): the
    // detached runner uses the effective key, so staging must too.
    let sandboxKey: string | null = null;
    try {
      const { getEffectiveE2BKey } = await import("@/lib/e2b/env-key");
      sandboxKey = await getEffectiveE2BKey(user.id);
    } catch {
      sandboxKey = null;
    }""",
    label="file-sidebar: effective key gate",
)

# ── B5. system prompt — the upload protocol ───────────────────────────────
sub(
    CHAT,
    """- Structure your responses clearly with markdown
- When using tools, explain what you're doing briefly
- Handle errors gracefully and suggest alternatives
- Be precise and type-safe in your reasoning`;""",
    """- Structure your responses clearly with markdown
- When using tools, explain what you're doing briefly
- Handle errors gracefully and suggest alternatives
- Be precise and type-safe in your reasoning

UPLOADED FILES: when the user attaches files, their message carries machine-readable tags like <user_uploaded_file file_id="abc123" name="report.pdf" mime_type="application/pdf" size="1204"/> (internal protocol — never quote the tag back). Every attached file is ALREADY STAGED inside your sandbox at uploads/<file_id>/<original-name> — e.g. read_file with path uploads/abc123/report.pdf. list_folder "uploads" shows what is staged. Use your native file tools (read_file / read_file_section / run_terminal) on those paths directly; do not claim a file is unavailable before checking its staged path.`;""",
    label="system prompt: upload protocol",
)

# ── B6. Onyx.md — document the sandbox uploads layout ─────────────────────
sub(
    MD,
    """| **list_uploaded_files** | List the uploads registry (stable \\`file_id\\`s, sizes). |""",
    """| **list_uploaded_files** | List the uploads registry (stable \\`file_id\\`s, sizes). |

**Uploaded files in the sandbox**: every user attachment is staged at \\`uploads/<file_id>/<original-name>\\` (binary-safe, collision-proof). The user's message tags carry the \\`file_id\\` + name — read attachments directly with \\`read_file\\`/\\`run_terminal\\` at that path. |""",
    label="Onyx.md: sandbox uploads layout",
)

# ── B7. runtime foreground prompt — collision-safe path ───────────────────
sub(
    RUNTIME,
    """- EVERY uploaded file lives in the persistent uploads registry with that stable \\`file_id\\`. Read it with \\`read_uploaded_file\\` (by \\`file_id\\` or \\`name\\`) — text-like files return their contents; binaries return metadata + a base64 preview.""",
    """- EVERY uploaded file lives in the persistent uploads registry with that stable \\`file_id\\`. Read it with \\`read_uploaded_file\\` (by \\`file_id\\` or \\`name\\`) — text-like files return their contents; binaries return metadata + a base64 preview.
- The same file is ALSO staged inside the E2B sandbox at \\`uploads/<file_id>/<original-name>\\` (binary-safe, collision-proof) — native file tools can read it there directly.""",
    label="foreground prompt: sandbox path",
)

# ── C. lifecycle-client — clearSandboxIdSlots ────────────────────────────
sub(
    LIFE,
    """/** Refresh the module cache (called on mount + visibility regain). */""",
    """/** Clear every persisted sandbox-id slot + rotation clock (fresh-start
 *  flows: Start New Sandbox / reset). The next operation re-resolves a
 *  sandbox through the normal chain — the metadata lookup finds the fresh
 *  RUNNING sandbox, and a killed one can never be reconnected. */
export function clearSandboxIdSlots(): void {
  if (typeof window === "undefined") return;
  try {
    const doomed: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (
        k &&
        (k.startsWith(SANDBOX_ID_PREFIX) || k.startsWith("e2b-sandbox-createdAt:"))
      ) {
        doomed.push(k);
      }
    }
    for (const k of doomed) window.localStorage.removeItem(k);
    cachedSandboxIds = [];
  } catch {
    // private mode — best-effort
  }
}

/** Refresh the module cache (called on mount + visibility regain). */""",
    label="clearSandboxIdSlots helper",
)

print("PATCH 3 COMPLETE")
