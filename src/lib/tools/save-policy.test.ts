// @vitest-environment jsdom
/** Save-policy regression tests (2026-12-22 fix: "AI not pushing workspace
 * after creating files").
 *
 * The bug: every model-facing surface told the AI that push_workspace is
 * OPTIONAL ("call it only at major milestones", "do NOT call it after every
 * small operation") while the auto-persist safety net could silently be OFF
 * (no HF token) — so the AI created files, saved nothing, and reported the
 * work as safe. Files vanished on the next sandbox reset.
 *
 * These tests pin the NEW contract on every surface the model actually
 * sees: the push_workspace / git_commit tool descriptions (read through the
 * real registry — what the model receives at runtime). The system-prompt
 * and Onyx.md wording is covered by the source checks below. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { getTool } from "./registry";

// The settings service + auth store are stubbed so the tool module graph
// loads without IndexedDB (same pattern as subagents.test.ts).
vi.mock("@/lib/services", () => ({
  settingsService: {
    getDecryptedSandboxKey: async () => null,
    getDecryptedEnvVars: async () => ({}),
    get: async () => null,
  },
  aiProviderService: {},
}));
vi.mock("@/stores/auth-store", () => ({
  useAuthStore: { getState: () => ({ user: null }) },
}));

import "./index"; // side-effect: registers all built-ins incl. push_workspace / git_commit

const SRC = (...p: string[]) =>
  readFileSync(resolve(process.cwd(), "src", ...p), "utf8");

beforeAll(() => {
  // Tools registered by the "./index" side-effect import above.
});

describe("push_workspace tool description (the contract the model sees)", () => {
  const tool = getTool("push_workspace");

  it("is registered", () => {
    expect(tool).toBeDefined();
  });

  it("MANDATES a checkpoint at the end of any file-producing turn (single file or a hundred)", () => {
    const d = tool!.description;
    expect(d).toMatch(/MANDATORY AT THE END OF FILE WORK/i);
    expect(d).toMatch(/ANY turn that created, modified, or deleted files must finish with ONE push_workspace call/i);
    expect(d).toMatch(/a single file or a hundred/i);
  });

  it("keeps the anti-duplicate semantics (already_up_to_date, once per work unit)", () => {
    expect(tool!.description).toMatch(/already_up_to_date/i);
    expect(tool!.description).toMatch(/not after each small operation/i);
  });

  it("demands honesty on failure — never claim saved without the structured result", () => {
    const d = tool!.description;
    expect(d).toMatch(/never claim the workspace was saved unless/i);
    expect(d).toMatch(/not_configured/i);
    expect(d).toMatch(/say so plainly|SAY SO/i);
  });

  it("no longer tells the model saving is optional / auto-handled", () => {
    const d = tool!.description;
    expect(d).not.toMatch(/OPTIONAL TOOL/i);
    expect(d).not.toMatch(/You do NOT need to call this for normal saving/i);
  });
});

describe("git_commit alias carries the same mandatory policy", () => {
  const tool = getTool("git_commit");

  it("is registered", () => {
    expect(tool).toBeDefined();
  });

  it("MANDATES a commit at the end of any file-producing turn", () => {
    const d = tool!.description;
    expect(d).toMatch(/MANDATORY AT THE END OF FILE WORK/i);
    expect(d).toMatch(/ANY turn that created, modified, or deleted files must finish with ONE commit/i);
    expect(d).not.toMatch(/OPTIONAL TOOL/i);
  });
});

describe("system prompt (runtime.ts) mandates the end-of-work checkpoint", () => {
  const prompt = SRC("lib", "agent", "runtime.ts");

  it("contains the MANDATORY SAVE RULE", () => {
    expect(prompt).toMatch(/MANDATORY SAVE RULE: ANY turn where you created, modified, or deleted files MUST end with ONE/i);
  });

  it("no longer delegates saving solely to the automatic lifecycle", () => {
    expect(prompt).not.toMatch(/OPTIONAL explicit tool\. Call it only when/i);
    expect(prompt).not.toMatch(/you do NOT have to save it yourself/i);
  });

  it("injects the live auto-save status for the next turn", () => {
    expect(prompt).toMatch(/WORKSPACE AUTO-SAVE STATUS — ACTION NEEDED/i);
    expect(prompt).toMatch(/getPersistStatus\("auto"\)/);
    expect(prompt).toMatch(/autoSaveFailed\(\)/);
  });
});

describe("Onyx.md compendium row teaches the same policy", () => {
  const onyxMd = SRC("lib", "agent", "onyx-md.ts");

  it("push_workspace row is MANDATORY at the end of file work", () => {
    expect(onyxMd).toMatch(/MANDATORY at the end of file work/i);
    expect(onyxMd).not.toMatch(/OPTIONAL explicit checkpoint: the execution lifecycle ALREADY auto-saves/i);
  });
});

describe("headless runner (background runs) carries the same policy", () => {
  const headless = SRC("lib", "e2b", "headless-agent.ts");

  it("both embedded descriptions mandate the end-of-work push", () => {
    expect(headless).toMatch(/MANDATORY AT THE END OF FILE WORK - ANY turn that created, modified, or deleted files must finish with ONE push/i);
    expect(headless).toMatch(/MANDATORY AT THE END OF FILE WORK - ANY turn that created, modified, or deleted files must finish with ONE commit/i);
    expect(headless).not.toMatch(/OPTIONAL TOOL - the workspace auto-saves/i);
  });
});
