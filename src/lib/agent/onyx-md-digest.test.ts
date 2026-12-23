// @vitest-environment node
/**
 * PRD §13/§14/§38 — tool-availability GROUND TRUTH parity tests.
 *
 * The TOOL DIGEST (onyx-md-digest.ts, generated from Onyx.md) is injected
 * into every system prompt so the model can never truthfully-lack or
 * falsely-deny knowledge of a registered tool. These tests pin the digest
 * to the LIVE registry (both directions) so drift is impossible:
 *
 *   registry ➜ digest   a tool registered in src/lib/tools but missing from
 *                       the digest = the model is never told it exists
 *                       (the original "I don't have access to that tool"
 *                       hallucination).
 *   digest ➜ registry   a tool in the digest that isn't registered = the
 *                       prompt advertises a tool the runtime can't execute.
 *
 * Also enforced: the digest size budget (small providers reject fat
 * prompts) and the idempotent injection helper used by every prompt path.
 *
 * If a test here fails after adding/removing/renaming a tool: update the
 * Onyx.md "Tool Compendium" tables, then run
 *   bun run scripts/gen-onyx-md.ts
 * to regenerate onyx-md.ts + onyx-md-digest.ts.
 */
import { describe, it, expect } from "vitest";
import "@/lib/tools/index"; // side-effect: registers every built-in tool
import { listTools, getTool } from "@/lib/tools/registry";
import { UMBRELLA_TOOLS } from "@/lib/agent/tool-umbrella";
import { ONYX_MD_DIGEST, ONYX_MD_DIGEST_TOOLS } from "./onyx-md-digest";
import { TOOL_DIGEST_MARKER, ensureToolDigest, hasToolDigest } from "./tool-digest";

const registryNames = (): string[] => listTools().map((t) => t.name);

// Hidden tools are still REGISTERED (umbrella dispatch reaches them) —
// listTools() excludes them, getTool() does not.

  // PRD "Persistent Filesystem" §2/§3 + Agent-Honesty PRD §2: the Knowledge
  // Base tool is GONE; the persistence tools are REGISTERED (umbrella-
  // dispatchable) and the workspace umbrella carries them — plus the direct
  // execution tools the code_exec umbrella used to hide behind itself.
  it("knowledge_base is fully removed; persistence + execution tools are reachable", () => {
    const names = registryNames();
    expect(names).not.toContain("knowledge_base");
    // Direct execution tools (code_exec umbrella removed — Agent-Honesty §8).
    expect(names).toContain("run_python");
    expect(names).toContain("run_terminal");
    expect(names).not.toContain("code_exec");
    // Persistence tools: registered (hidden behind the workspace umbrella)
    // and listed among that umbrella's actions — the model reaches them via
    // workspace(action="push_workspace" / "retrieve_workspace" / …).
    expect(getTool("push_workspace")).toBeTruthy();
    expect(getTool("retrieve_workspace")).toBeTruthy();
    expect(getTool("search_snapshots")).toBeTruthy();
    expect(getTool("fuse_snapshots")).toBeTruthy();
    expect(UMBRELLA_TOOLS.workspace).toContain("push_workspace");
    expect(UMBRELLA_TOOLS.workspace).toContain("retrieve_workspace");
    expect(UMBRELLA_TOOLS.workspace).toContain("search_snapshots");
    expect(UMBRELLA_TOOLS.workspace).toContain("fuse_snapshots");
  });

/** Tool names mentioned in digest list lines ("- name — ..."). */
const digestListedNames = (): string[] =>
  [...ONYX_MD_DIGEST.matchAll(/^- ([a-z0-9_]+)[ —[]/gm)].map((m) => m[1]!);

describe("tool digest ⇄ registry parity (PRD §13/§14)", () => {
  it("every REGISTERED tool appears in the digest (no invisible tools)", () => {
    const registered = registryNames();
    // Sanity: the side-effect imports registered the toolset. The UMBRELLA
    // consolidation folded ~60 granular tools into action-based umbrellas
    // + standalone keepers (hidden granulars never appear in listTools()),
    // and the Tool-Consolidation PRD (2026-12-23) removed the redundant
    // standalone intelligence tools — the model-visible surface is 17
    // (10 umbrellas + 7 keepers; run_terminal / run_python deliver the
    // removed tools' capabilities) — not the pre-consolidation 50+.
    expect(registered.length).toBeGreaterThanOrEqual(17);
    const listed = new Set(digestListedNames());
    const missing = registered.filter((n) => !listed.has(n));
    expect(missing, `tools registered but absent from the digest: ${missing.join(", ")}. Update Onyx.md's Tool Compendium and re-run scripts/gen-onyx-md.ts`).toEqual([]);
  });

  it("every digest tool exists in the registry (no phantom tools)", () => {
    const registered = new Set(registryNames());
    const phantom = digestListedNames().filter((n) => !registered.has(n));
    expect(phantom, `digest advertises unregistered tools: ${phantom.join(", ")}. Remove them from Onyx.md's Tool Compendium and re-run scripts/gen-onyx-md.ts`).toEqual([]);
  });

  it("ONYX_MD_DIGEST_TOOLS matches the digest text exactly", () => {
    expect([...ONYX_MD_DIGEST_TOOLS]).toEqual(digestListedNames());
  });

  it("digest stays within the prompt budget (≤8KB)", () => {
    const bytes = Buffer.byteLength(ONYX_MD_DIGEST, "utf8");
    expect(bytes).toBeLessThanOrEqual(8192);
  });

  it("digest carries the anti-hallucination rules, both directions", () => {
    expect(ONYX_MD_DIGEST.startsWith(TOOL_DIGEST_MARKER)).toBe(true);
    // Never deny a tool you have:
    expect(ONYX_MD_DIGEST).toMatch(/NEVER say "I don't have access to that tool"/i);
    expect(ONYX_MD_DIGEST).toMatch(/if a tool is in your tool definitions, you HAVE it/i);
    // Never claim a tool you don't have:
    expect(ONYX_MD_DIGEST).toMatch(/never claim or call a tool that is absent from your definitions/i);
    // Availability is runtime-grounded, not memory/manual-grounded:
    expect(ONYX_MD_DIGEST).toMatch(/defined ONLY by your active tool definitions this turn/i);
    // Full manual pointer kept (detailed usage still lives in Onyx.md):
    expect(ONYX_MD_DIGEST).toMatch(/\/home\/user\/Onyx\.md/);
  });
});

describe("ensureToolDigest injection helper", () => {
  it("appends the digest to a bare prompt exactly once", () => {
    const injected = ensureToolDigest("You are a test agent.");
    expect(hasToolDigest(injected)).toBe(true);
    expect(injected).toContain("You are a test agent.");
    expect(injected.match(new RegExp(TOOL_DIGEST_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))!.length).toBe(1);
  });

  it("is idempotent — a prompt that already carries the digest is returned unchanged", () => {
    const once = ensureToolDigest("base prompt");
    expect(ensureToolDigest(once)).toBe(once);
  });
});
