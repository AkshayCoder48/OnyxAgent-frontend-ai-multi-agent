/**
 * SANDBOX PREREQUISITES for the Cloudflare background lane (2026-12-26 —
 * "the AI and the file sidebar are different filesystems" report).
 *
 * The app's E2B route seeds EVERY fresh foreground sandbox with the
 * Onyx operating manual + the 56-skill master library:
 *
 *   /home/user/Onyx.md                        (ONYX_MD, stamped)
 *   /home/user/skills/MASTER-INDEX.md         (from the master-skills zip)
 *   /home/user/skills/<name>/SKILL.md  × 56   (stamped, version-gated)
 *
 * The Worker lane used to create its E2B sandbox bare — it only
 * materialized the KV workspace mirror (the user's write-through files),
 * so a background agent literally could not find Onyx.md or any skill:
 * the model answered "there's no onyx md" while the sidebar (which
 * renders the FOREGROUND sandbox) showed it. Two lanes, two sandboxes,
 * different content — this module closes that gap by seeding the SAME
 * prerequisites into the background sandbox, from the SAME sources:
 *
 *   - Onyx.md: the ONYX_MD constant is INLINED into the Worker bundle
 *     at build time (esbuild) — one source of truth with the app.
 *   - The skills library (~2 MB): too large for the free-plan 1 MB
 *     script limit, so the Worker FETCHES it at runtime from the app's
 *     GET /api/skills/master-library — the exact pattern that route was
 *     built for (it served the Trigger.dev background worker the same
 *     way; the header x-onyx-skills-version carries the version).
 *
 * Both are stamped + version-gated exactly like the foreground:
 *   .onyx/onyx-md-version       = AGENT_MD_VERSION
 *   .onyx/master-skills-version = MASTER_SKILLS_VERSION
 * A reused sandbox only re-seeds when a stamp is missing or outdated
 * (this also upgrades pre-fix sandboxes still alive in a job chain).
 *
 * Best-effort by design: a failed seed logs and continues — the job
 * still runs, exactly like the app lane's attachMasterSkills.
 */
import type { Sandbox } from "@e2b/code-interpreter";
import {
  AGENT_MD_VERSION,
  ONYX_MD,
  ONYX_MD_STAMP_PATH,
} from "../src/lib/agent/onyx-md";
import { MASTER_SKILLS_VERSION } from "../src/lib/agent/master-skills";
import { runCommand } from "./e2b-client";

const ONYX_MD_PATH = "/home/user/Onyx.md";
const SKILLS_ZIP_PATH = "/home/user/.onyx/master-skills.zip";
const SKILLS_STAMP_PATH = "/home/user/.onyx/master-skills-version";
const MASTER_LIBRARY_URL_PATH = "/api/skills/master-library";

export interface SeedResult {
  onyxMd: boolean;
  skills: boolean;
  skillsError?: string;
}

/** Bounded tiny file read — a sandbox that is still resuming must not
 * hang the seeding path (same 5 s guard as the app lane). */
async function readStamp(
  sandbox: Sandbox,
  path: string,
): Promise<string | null> {
  try {
    const content = await Promise.race([
      sandbox.files.read(path, { format: "text" }).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
    return typeof content === "string" ? content.trim() : null;
  } catch {
    return null;
  }
}

/** Fetch the master-skills zip from the dispatching app (the single
 * source of truth — the same archive the app lane attaches). */
async function fetchSkillsZip(
  appUrl: string,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; version: string | null } | null> {
  const base = appUrl.trim().replace(/\/+$/, "");
  if (!base) return null;
  try {
    const res = await fetch(`${base}${MASTER_LIBRARY_URL_PATH}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return null;
    const raw = new Uint8Array(await res.arrayBuffer());
    if (raw.byteLength < 10_000) return null; // not a real archive
    // ArrayBuffer-backed view (BlobPart-safe under TS's strict variance).
    const bytes = new Uint8Array(raw.byteLength) as Uint8Array<ArrayBuffer>;
    bytes.set(raw);
    return { bytes, version: res.headers.get("x-onyx-skills-version") };
  } catch {
    return null;
  }
}

/** Seed /home/user/Onyx.md when the sandbox's stamp is missing or
 * outdated. The document is embedded in the Worker bundle — no network. */
async function ensureOnyxMd(sandbox: Sandbox): Promise<boolean> {
  const stamped = await readStamp(sandbox, ONYX_MD_STAMP_PATH);
  if (stamped === String(AGENT_MD_VERSION)) return true;
  try {
    await sandbox.files.write(ONYX_MD_PATH, ONYX_MD);
    await sandbox.files.write(ONYX_MD_STAMP_PATH, String(AGENT_MD_VERSION));
    return true;
  } catch {
    return false;
  }
}

/** Seed the 56-skill master library (fetch → write zip → extract →
 * stamp), version-gated by .onyx/master-skills-version. Mirrors the app
 * lane's attach-master-skills.ts extraction command exactly. */
async function ensureMasterSkills(
  sandbox: Sandbox,
  appUrl?: string,
): Promise<{ ok: boolean; error?: string }> {
  const stamped = await readStamp(sandbox, SKILLS_STAMP_PATH);
  if (stamped === MASTER_SKILLS_VERSION) return { ok: true };
  if (!appUrl) {
    return { ok: false, error: "no appUrl carried by this submission — skills not seeded" };
  }
  const zip = await fetchSkillsZip(appUrl);
  if (!zip) {
    return { ok: false, error: `could not fetch the master-skills library from the app (${appUrl})` };
  }
  try {
    await sandbox.files.write(SKILLS_ZIP_PATH, new Blob([zip.bytes]));
    const extract = await runCommand(sandbox, {
      command: [
        "mkdir -p /home/user/skills",
        "cd /home/user/skills",
        `(unzip -oq '${SKILLS_ZIP_PATH}' 2>/dev/null || python3 -m zipfile -e '${SKILLS_ZIP_PATH}' .)`,
        `rm -f '${SKILLS_ZIP_PATH}'`,
        `printf '%s' '${MASTER_SKILLS_VERSION}' > '${SKILLS_STAMP_PATH}'`,
      ].join(" && "),
      timeoutMs: 90_000,
    });
    if (extract.exitCode !== 0) {
      return { ok: false, error: `extraction failed (exit ${extract.exitCode}): ${(extract.stderr ?? "").slice(0, 200)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Seed everything a background sandbox must share with the sidebar's
 * filesystem. Never throws. */
export async function seedSandboxPrerequisites(
  sandbox: Sandbox,
  opts: { appUrl?: string },
): Promise<SeedResult> {
  const onyxMd = await ensureOnyxMd(sandbox);
  const skills = await ensureMasterSkills(sandbox, opts.appUrl);
  if (!onyxMd || !skills.ok) {
    // Best-effort contract: the job continues; the NEXT connection's
    // stamp check retries automatically.
    console.warn(
      `[worker-bootstrap] prerequisite seed partial: onyxMd=${onyxMd} skills=${skills.ok} (${skills.error ?? "ok"})`,
    );
  }
  return { onyxMd, skills: skills.ok, skillsError: skills.error };
}
