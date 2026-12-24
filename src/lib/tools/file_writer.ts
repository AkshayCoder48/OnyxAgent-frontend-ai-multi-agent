"use client";

import { registerTool, type ToolContext } from "./registry";
import type { E2BClient } from "@/lib/workspace/client";
import {
  chatSandboxForCtx,
  type ResolvedSandbox,
} from "@/lib/workspace/sandbox-rotation";
import { bumpWorkspaceVersion } from "./workspace-snapshot";
import { analyzeMarkupIntegrity, isMarkupPath } from "./markup-integrity";

/**
 * Incremental File Writer & Safe Save System.
 *
 * Lets the agent write large files in 2–4 KB (50–200 line) chunks instead of
 * one giant `write_file` call. This:
 *   - Prevents tool failures from wasting thousands of tokens (only the failed
 *     chunk is retried, never the whole file).
 *   - Ensures directories exist before writing (`verify_path` auto-creates
 *     parents the way `mkdir -p` does).
 *   - Allows resuming from the last successful chunk (`read_file_section`
 *     lets the agent inspect what's already on disk before deciding where to
 *     continue).
 *
 * All operations go through the shared workspace E2B sandbox
 * (`chatSandboxForCtx` — the same filesystem run_python / run_terminal and
 * the file tools use), so chunked-written files are visible to every other
 * workspace tool.
 * Paths are relative to `/home/user` (the sandbox workspace root).
 *
 * Tools (3):
 *   - verify_path        — create/verify directories + files before writing
 *   - create_file_chunk  — write/append content in chunks with progress tracking
 *   - read_file_section  — read specific sections for verification and resume
 */

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

/** Sanitize a path — normalize the sandbox workspace root, strip leading
 *  `/`, refuse `..`. Mirrors the `safePath` in e2b_files.ts so both modules
 *  agree on path semantics.
 *
 *  Absolute sandbox paths are accepted: sandbox tool output reports paths
 *  like `/home/user/projects/<name>` and the model naturally reuses that
 *  prefix when writing files. Without this normalization those writes landed
 *  under `/home/user/home/user/…` — the agent's real website never appeared
 *  in the previewed project (the scaffold placeholder kept showing). */
function safePath(p: string | undefined | null, fallback = "."): string {
  if (!p || typeof p !== "string") return fallback;
  let cleaned = p.trim();
  // Workspace-root prefix (absolute form) → drop it; the client resolves
  // everything against /home/user anyway.
  cleaned = cleaned.replace(/^\/home\/user\/+/, "");
  cleaned = cleaned.replace(/^\/+/, "");
  if (cleaned.includes("..")) {
    throw new Error(`Path traversal not allowed: ${p}`);
  }
  return cleaned || fallback;
}

/** Split a path into [parentDir, name]. Parent is "." for top-level entries. */
function splitPath(p: string): { parent: string; name: string } {
  const cleaned = p.replace(/\/+$/g, "");
  const idx = cleaned.lastIndexOf("/");
  if (idx === -1) return { parent: ".", name: cleaned };
  return { parent: cleaned.slice(0, idx), name: cleaned.slice(idx + 1) };
}

/** Parse `mkdir: created directory '…'` lines (GNU mkdir -v output) into
 * the created-dirs report verify_path returns to the model. */
function parseMkdirCreated(out: string): string[] {
  const dirs: string[] = [];
  for (const m of out.matchAll(/mkdir: created directory '(.+?)'/g)) {
    dirs.push(m[1]!);
  }
  return dirs;
}

/** LEGACY type probe (transport fallback when the one-shot shell probe
 * fails): listFiles succeeds on directories, readFile on files. */
async function probeTypeLegacy(
  client: { listFiles(p: string): Promise<unknown>; readFile(p: string): Promise<unknown> },
  rawPath: string,
): Promise<"file" | "directory" | null> {
  try {
    await client.listFiles(rawPath);
    return "directory";
  } catch {
    try {
      await client.readFile(rawPath);
      return "file";
    } catch {
      return null;
    }
  }
}

/** LEGACY per-segment walk (transport fallback): probe + createFolder for
 * every ancestor, reporting what was created. */
async function createDirWalkLegacy(
  client: {
    listFiles(p: string): Promise<unknown>;
    createFolder(p: string): Promise<void>;
  },
  dirPath: string,
  createdDirs: string[],
): Promise<void> {
  const segments = dirPath.split("/").filter(Boolean);
  let acc = "";
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    let exists = false;
    try {
      await client.listFiles(acc);
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) {
      await client.createFolder(acc);
      createdDirs.push(acc);
    }
  }
}

/** Heuristic: does this path "look like" a directory?
 *  - Trailing slash → directory.
 *  - Last segment has no `.` (no extension) → directory.
 *  - Otherwise → file. */
function looksLikeDirectory(p: string): boolean {
  if (p.endsWith("/")) return true;
  const cleaned = p.replace(/\/+$/g, "");
  const last = cleaned.split("/").pop() ?? cleaned;
  return !last.includes(".");
}

/** Escape a string for safe use inside single quotes in a POSIX shell.
 *  Pattern: `'foo'\''bar'` → literal `foo'bar`. The closing quote, escaped
 *  single quote, and reopening quote handle every character safely. */
function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Error message shown when no E2B API key is configured. */
const NO_KEY_ERROR =
  "File operations require an E2B Sandbox API key. Add one in Settings → Config → E2B Sandbox.";

/** Resolve the shared workspace sandbox for the chunked-writer tools: the
 *  key, freshness rotation, and the client in one call. Supports subagents
 *  that build a minimal context without the decrypted key (falls back
 *  through settings). */
async function getSandbox(ctx: ToolContext): Promise<ResolvedSandbox | null> {
  return chatSandboxForCtx(ctx);
}

// ---------------------------------------------------------------------------
// Tool: verify_path.
// ---------------------------------------------------------------------------

registerTool(
  "verify_path",
  "Verify a path exists in the user's workspace, creating directories (and optionally an empty file) as needed. Use this BEFORE create_file_chunk to ensure the parent directory exists. If the path looks like a directory (trailing slash or no file extension), it's treated as a directory; otherwise it's treated as a file (parent dir is created, file is created empty if missing). Returns the existence status, type, and a list of directories that were created.",
  {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to verify (relative to workspace root). Trailing slash → directory.",
      },
      create_dirs: {
        type: "boolean",
        default: true,
        description: "If true (default), create missing directories with mkdir -p semantics.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    // Missing path → actionable error (previously safePath fell back to "."
    // and probed the workspace root — a confusing no-op for the model).
    const rawPathArg = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPathArg) {
      return {
        error: "verify_path requires a 'path' (relative to the workspace root), but no path was provided.",
        fix: 'Re-issue the call with e.g. {"path": "projects/my-app/index.html"} (directories: trailing slash or no file extension).',
      };
    }
    const rawPath = safePath(rawPathArg);
    const createDirs = (args.create_dirs as boolean) ?? true;
    const sbx = await getSandbox(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };

    try {
      const client = sbx.client;
      const createdDirs: string[] = [];

      // ONE-ROUND-TRIP PROBE (the "2-3 minute simple tools" companion fix):
      // a single shell probe replaces the listFiles→readFile fallback pair,
      // and the missing-path walk replaces the per-segment
      // listFiles+createFolder loop with one `mkdir -p -v` (its stderr
      // lists every directory it actually created). On a warm sandbox this
      // turns 7-10 sequential HTTP round trips into 1-2.
      const shPath = `'${rawPath.replace(/'/g, `'\\''`)}'`;
      const probe = await client.exec(
        `p=${shPath}; if [ -d "$p" ]; then echo "TYPE=directory"; elif [ -f "$p" ]; then echo "TYPE=file"; else echo "TYPE=missing"; fi`,
        { timeout: 20 },
      );
      const probeOk = probe.exit_code === 0;
      const probeOut = probe.stdout ?? "";
      const existingType: "file" | "directory" | null = probeOk
        ? probeOut.includes("TYPE=directory")
          ? "directory"
          : probeOut.includes("TYPE=file")
            ? "file"
            : null
        : // Transport hiccup — fall back to the legacy two-probe shape.
          await probeTypeLegacy(client, rawPath);

      if (existingType !== null) {
        return {
          exists: true,
          type: existingType,
          created_dirs: createdDirs,
          path: rawPath,
        };
      }

      // Path doesn't exist — decide what to create.
      const wantDir = looksLikeDirectory(rawPath);

      if (wantDir) {
        if (createDirs) {
          if (probeOk) {
            // One `mkdir -p -v` for the whole chain; `-v` reports each
            // directory GNU mkdir actually created.
            const res = await client.exec(`mkdir -p -v -- ${shPath} 2>&1`, { timeout: 20 });
            createdDirs.push(...parseMkdirCreated(res.stdout + "\n" + (res.stderr ?? "")));
          } else {
            await createDirWalkLegacy(client, rawPath, createdDirs);
          }
          if (createdDirs.length > 0) bumpWorkspaceVersion(); // workspace changed
        } else {
          return {
            exists: false,
            type: "directory" as const,
            created_dirs: createdDirs,
            path: rawPath,
            error: `Directory does not exist and create_dirs is false: ${rawPath}`,
          };
        }
        return {
          exists: true,
          type: "directory" as const,
          created_dirs: createdDirs,
          path: rawPath,
        };
      }

      // File case — ensure parent directory exists, then create empty file.
      const { parent } = splitPath(rawPath);
      if (parent && parent !== "." && createDirs) {
        if (probeOk) {
          const d = `'${parent.replace(/'/g, `'\\''`)}'`;
          const res = await client.exec(`mkdir -p -v -- ${d} 2>&1`, { timeout: 20 });
          createdDirs.push(...parseMkdirCreated(res.stdout + "\n" + (res.stderr ?? "")));
        } else {
          await createDirWalkLegacy(client, parent, createdDirs);
        }
      }
      if (createdDirs.length > 0) bumpWorkspaceVersion(); // workspace changed

      if (!probeOk) {
        // Legacy path for the file probe too (transport fallback).
        try {
          await client.readFile(rawPath);
        } catch {
          if (createDirs) {
            await client.writeFile(rawPath, "");
            bumpWorkspaceVersion(); // workspace changed
          } else {
            return {
              exists: false,
              type: "file" as const,
              created_dirs: createdDirs,
              path: rawPath,
              error: `File does not exist and create_dirs is false: ${rawPath}`,
            };
          }
        }
      } else {
        // The probe already told us the file is missing — create it.
        if (createDirs) {
          await client.exec(`[ -f ${shPath} ] || touch -- ${shPath}`, { timeout: 20 });
          bumpWorkspaceVersion(); // workspace changed
        } else {
          return {
            exists: false,
            type: "file" as const,
            created_dirs: createdDirs,
            path: rawPath,
            error: `File does not exist and create_dirs is false: ${rawPath}`,
          };
        }
      }

      return {
        exists: true,
        type: "file" as const,
        created_dirs: createdDirs,
        path: rawPath,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to verify path ${rawPath}: ${msg}`, path: rawPath };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: create_file_chunk.
// ---------------------------------------------------------------------------

/**
 * Ensure the parent directory of `rawPath` exists. Mirrors the directory
 * creation logic in `verify_path` but skips the file/dir type detection —
 * we know `rawPath` is a file because we're about to write to it.
 *
 * Returns the list of directories that were created (for reporting).
 */
async function ensureParentDir(
  client: E2BClient,
  rawPath: string,
): Promise<string[]> {
  const { parent } = splitPath(rawPath);
  if (!parent || parent === ".") return [];
  const createdDirs: string[] = [];
  const segments = parent.split("/").filter(Boolean);
  let acc = "";
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg;
    let exists = false;
    try {
      await client.listFiles(acc);
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) {
      await client.createFolder(acc);
      createdDirs.push(acc);
    }
  }
  return createdDirs;
}

registerTool(
  "create_file_chunk",
  "Append (or create) a chunk of content to a file in the user's workspace. LAST RESORT for very large files only (over ~30 KB / ~800 lines): prefer ONE create_file / write_file call for anything smaller — single-shot writes keep tag balance and structure intact (chunked HTML/markup writes have produced broken documents: styles outside <head>, duplicated sections, unclosed tags). If you MUST chunk: call verify_path first, then mode='create' for chunk_index=0 and mode='append' after. SPLIT ONLY AT STRUCTURAL SEAMS — between top-level elements (a whole <section>…</section>, a whole function, a whole CSS rule block); NEVER inside a tag, attribute, JSON, CSS rule, function body or JSX element. Every append runs an automatic tag-balance check on the accumulated file and returns structure_issues when the document broke — repair them (or rewrite the file in one shot) before appending further. Returns the chunk index, total chunks, bytes written, file size, verification and structure status.",
  {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path (relative to workspace root).",
      },
      content: {
        type: "string",
        description: "The chunk content to write/append.",
      },
      mode: {
        type: "string",
        enum: ["create", "append"],
        default: "append",
        description:
          "'create' = overwrite/create new (only on chunk_index=0; for chunk_index>0 with mode='create', content is appended since the file already exists). 'append' = always append to existing.",
      },
      chunk_index: {
        type: "number",
        default: 0,
        description: "Which chunk this is (0-based) — for progress tracking. 0 = first chunk.",
      },
      total_chunks: {
        type: "number",
        description: "Estimated total chunks — optional, for progress display.",
      },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    // ── Argument validation — BEFORE any sandbox work ────────────────
    // Previously a missing/empty `path` silently fell back to "." (the
    // workspace ROOT directory) and the append ran `printf %s … >> '.'`
    // — guaranteed "Is a directory" → SDK CommandExitError → the opaque
    // "Append failed (exit -1): exit status 1" on EVERY chunked write.
    // Unusable paths now fail fast with an actionable message instead.
    const rawPathArg = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPathArg) {
      return {
        error:
          "create_file_chunk requires a file 'path' (relative to the workspace root), but no path was provided.",
        fix: 'Re-issue the call with BOTH parameters, e.g. {"path": "projects/my-app/index.html", "content": "<chunk text>", "mode": "create", "chunk_index": 0}.',
      };
    }
    const rawPath = safePath(rawPathArg);
    // A directory-looking target (".", "./", trailing "/", "/home/user/")
    // can never be appended to — reject with the same actionable shape.
    if (rawPath === "." || rawPath === "./" || rawPath.endsWith("/")) {
      return {
        error: `create_file_chunk writes FILES, but the path "${rawPathArg}" resolves to the directory "${rawPath}" — appending to a directory always fails.`,
        fix: 'Pass the full FILE path (e.g. "projects/my-app/index.html"). To create directories, call verify_path first.',
      };
    }
    // Content alias rescue: the old umbrella digest documented the content
    // parameter as `chunk` — models that followed it sent `chunk` while
    // `content` stayed undefined (a silent empty append). Accept the alias
    // and report it so the model self-corrects next round.
    let content = typeof args.content === "string" ? args.content : "";
    let usedContentAlias = false;
    if (!content && typeof args.chunk === "string" && args.chunk) {
      content = args.chunk;
      usedContentAlias = true;
    }
    const modeRaw = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : "append";
    const mode =
      modeRaw === "create" || modeRaw === "overwrite" || modeRaw === "write" || modeRaw === "new"
        ? "create"
        : "append";
    const chunkIndex = (args.chunk_index as number) ?? 0;
    const totalChunks = (args.total_chunks as number) ?? undefined;
    // An empty append is never intended (verify_path already creates empty
    // files) — it wastes a round and reports fake progress. Only the
    // create/overwrite of chunk 0 may legitimately write an empty file.
    if (!content && !(mode === "create" && chunkIndex === 0)) {
      return {
        error: "create_file_chunk requires 'content' (the chunk text to write), but it was missing or empty.",
        fix: 'Re-issue the call with "content" set to the chunk (2–4 KB / 50–200 lines), e.g. {"path": "projects/my-app/index.html", "content": "<chunk text>", "mode": "append", "chunk_index": 1}. The parameter is named content — not chunk, text or body.',
      };
    }

    const sbx = await getSandbox(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };

    try {
      const client = sbx.client;

      // 1. Verify parent directory exists (auto-create if missing).
      const createdDirs = await ensureParentDir(client, rawPath);

      // 2. Decide write semantics.
      //    mode="create" + chunk_index=0 → overwrite/create (writeFile)
      //    mode="create" + chunk_index>0 → append (file already exists from chunk 0)
      //    mode="append"                → always append
      const shouldOverwrite = mode === "create" && chunkIndex === 0;

      const bytesWritten = new TextEncoder().encode(content).length;

      if (shouldOverwrite) {
        // Create/overwrite: write the full content via the SDK.
        await client.writeFile(rawPath, content);
      } else {
        // Append: use a shell `printf '%s'` redirect. Single-quote escaping
        // handles all special characters ($ ` " \ newlines etc.) safely.
        // We use printf (not echo) so backslash sequences in content aren't
        // interpreted and there's no trailing newline added.
        const escapedContent = shellSingleQuote(content);
        const escapedPath = shellSingleQuote(rawPath);
        const cmd = `printf %s ${escapedContent} >> ${escapedPath}`;
        const result = await client.exec(cmd, { cwd: "/home/user", timeout: 30 });
        if (result.exit_code !== 0) {
          return {
            error: `Append failed (exit ${result.exit_code}): ${result.stderr || result.stdout}`,
            path: rawPath,
            chunk_index: chunkIndex,
            total_chunks: totalChunks,
            bytes_written: 0,
            created_dirs: createdDirs,
            verified: false,
          };
        }
      }
      bumpWorkspaceVersion(); // workspace changed — invalidate snapshot cache

      // 4. Read back the file to verify the write succeeded. We compare the
      //    file's tail to the chunk we just wrote — for an overwrite the tail
      //    equals the chunk; for an append the tail ends with the chunk.
      let verified = false;
      let fileSize = 0;
      let after = "";
      try {
        after = await client.readFile(rawPath);
        fileSize = new TextEncoder().encode(after).length;
        if (shouldOverwrite) {
          verified = after === content;
        } else {
          verified = after.endsWith(content);
        }
      } catch (readErr) {
        // Read-back failed — report as not verified but don't fail the whole
        // call (the write itself may have succeeded).
        verified = false;
        const msg = readErr instanceof Error ? readErr.message : String(readErr);
        return {
          path: rawPath,
          chunk_index: chunkIndex,
          total_chunks: totalChunks,
          bytes_written: bytesWritten,
          file_size: 0,
          created_dirs: createdDirs,
          verified: false,
          warning: `Write succeeded but read-back verification failed: ${msg}`,
        };
      }

      // 5. STRUCTURAL verification for markup files (chunked-writing
      //    postmortem, 2026-11-15): a byte-level tail check proves the chunk
      //    LANDED, never that the document still parses. Appended chunks used
      //    to split mid-tag, duplicate sections, orphan closers and drop
      //    styles outside the document — the model saw "verified: true" and
      //    marched on. Now every append to a markup file runs a tag-balance
      //    walk on the WHOLE accumulated file and reports the seam defects
      //    back, so the writer self-corrects before the next chunk (or
      //    rewrites the file in one shot).
      let structure: ReturnType<typeof analyzeMarkupIntegrity> | undefined;
      if (isMarkupPath(rawPath)) {
        structure = analyzeMarkupIntegrity(after);
      }

      return {
        path: rawPath,
        chunk_index: chunkIndex,
        total_chunks: totalChunks,
        bytes_written: bytesWritten,
        file_size: fileSize,
        created_dirs: createdDirs,
        verified,
        ...(structure
          ? {
              structure_ok: structure.ok,
              ...(structure.midTagTail
                ? {
                    structure_warning:
                      "This chunk ENDS inside an unfinished tag/attribute — the boundary split a tag. The NEXT chunk must continue exactly at the break (finish the tag) and this split must not repeat; prefer splitting only at structural seams (between elements, never inside one).",
                  }
                : {}),
              ...(structure.issues.length > 0
                ? {
                    structure_issues: structure.issues
                      .slice(0, 8)
                      .map((i) => (i.line ? `line ${i.line}: ` : "") + i.message),
                    structure_fix:
                      "Repair the reported defects before appending more chunks (or rewrite the whole file in ONE create_file/write_file call — single-shot writes are always preferred for files under ~30KB).",
                  }
                : {}),
            }
          : {}),
        ...(usedContentAlias
          ? { note: "Used the 'chunk' parameter as the content — the canonical parameter name is 'content'; use 'content' in future calls." }
          : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        error: `Failed to write chunk to ${rawPath}: ${msg}`,
        path: rawPath,
        chunk_index: chunkIndex,
        total_chunks: totalChunks,
        bytes_written: 0,
        verified: false,
      };
    }
  },
  false,
  "files",
);

// ---------------------------------------------------------------------------
// Tool: read_file_section.
// ---------------------------------------------------------------------------

registerTool(
  "read_file_section",
  "Read a specific section of a file (by line range, 0-based). Use this to verify previously written chunks before appending the next one, or to resume an interrupted write. Returns the section content, the actual start/end line indices, the total line count, and whether more content exists after the requested section.",
  {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path (relative to workspace root).",
      },
      start_line: {
        type: "number",
        default: 0,
        description: "Starting line index (0-based).",
      },
      end_line: {
        type: "number",
        description: "Ending line index (exclusive). If omitted, reads to end of file.",
      },
    },
    required: ["path", "start_line"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const rawPathArg = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPathArg) {
      return { error: "read_file_section requires a file 'path', but no path was provided." };
    }
    const rawPath = safePath(rawPathArg);
    const startLine = Math.max(0, Math.floor((args.start_line as number) ?? 0));
    const endLineRaw = args.end_line as number | undefined;
    const endLine = typeof endLineRaw === "number" ? Math.floor(endLineRaw) : undefined;

    const sbx = await getSandbox(ctx);
    if (!sbx) return { error: NO_KEY_ERROR };

    try {
      const client = sbx.client;
      const content = await client.readFile(rawPath);

      // Split into lines without dropping trailing-newline information.
      // We split on "\n" but keep track of whether the file ends with a
      // newline so the caller can reconstruct the exact byte sequence.
      const lines = content.split("\n");
      // `split("\n")` on a file ending in "\n" produces a trailing "" element
      // — that's the canonical "content after the last newline" slot, so we
      // keep it. `lines.length` therefore equals (newline_count + 1).
      const totalLines = lines.length;

      const clampedStart = Math.min(startLine, totalLines);
      const clampedEnd =
        endLine === undefined
          ? totalLines
          : Math.min(Math.max(endLine, clampedStart), totalLines);

      const section = lines.slice(clampedStart, clampedEnd).join("\n");
      const hasMore = clampedEnd < totalLines;

      return {
        content: section,
        start_line: clampedStart,
        end_line: clampedEnd,
        total_lines: totalLines,
        has_more: hasMore,
        path: rawPath,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: `Failed to read section of ${rawPath}: ${msg}`, path: rawPath };
    }
  },
  false,
  "files",
);
