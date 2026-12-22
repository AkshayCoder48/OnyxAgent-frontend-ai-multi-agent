"use client";

/**
 * SKILL INTELLIGENCE tool (PRD §6.2 + §8) — the agent's entry point into
 * the progressive skill-retrieval architecture. The agent NEVER sees the
 * full 500+ skill library: it classifies its task, gets a small ranked
 * candidate set, loads only the selected skills, then records which
 * workflows it actually executed (discovery ≠ loading ≠ execution).
 *
 * Complements `manage_skill` (installation/library management) — this tool
 * is about DISCOVERY + EXECUTION VERIFICATION over the unified registry
 * (master library + user skills + imported REA skills).
 */

import { registerTool } from "./registry";
import type { ToolResult } from "@/types";
import { useSkillActivityStore } from "@/stores/skill-activity-store";
import {
  getUnifiedRegistry,
  setSkillEnabled,
  invalidateSkillRegistry,
} from "@/lib/skills/unified-registry";
import {
  runDiscovery,
  loadSkillContents,
  recordSkillExecution,
  getSkillExecutionHistory,
  searchReaPrompts,
} from "@/lib/skills/retrieval-engine";
import { syncReaSkills } from "@/lib/skills/rea-sync";
import { bumpWorkspaceVersion } from "./workspace-snapshot";

const DESCRIPTION = `Progressive skill discovery and execution over the unified skill registry (500+ skills across the master library, user-installed skills, and the imported REA_Skill repository). NEVER loads the whole library — discover ranks a small candidate set for your task, load fetches ONLY the selected skills' instructions, record verifies what you actually executed. Actions: "discover" (classify a task + ranked candidates + selection), "load" (full contents of selected skills, safety-wrapped as untrusted), "record" (log an executed workflow + verification result), "registry" (counts/categories/last sync), "sync_rea" (refresh the REA manifest from upstream), "set_enabled" (enable/disable a security-gated skill), "prompts" (search the prompt vault by title). Use discover BEFORE loading; use record after following a skill's workflow — reading a skill is NOT executing it.`;

interface SkillIntelligenceArgs {
  action:
    | "discover"
    | "load"
    | "record"
    | "registry"
    | "sync_rea"
    | "set_enabled"
    | "prompts";
  request?: string;
  skill_ids?: string[];
  max_select?: number;
  skill_id?: string;
  enabled?: boolean;
  workflow?: string;
  tool_calls?: string[];
  verification_passed?: boolean;
  verification_note?: string;
  query?: string;
  limit?: number;
}

export function registerSkillIntelligenceTool(): void {
  registerTool(
    "skill_intelligence",
    DESCRIPTION,
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["discover", "load", "record", "registry", "sync_rea", "set_enabled", "prompts"],
          description: "Pipeline stage to run.",
        },
        request: { type: "string", description: "discover: the task text to classify and match skills against." },
        skill_ids: { type: "array", items: { type: "string" }, description: "load: registry ids of the selected skills." },
        max_select: { type: "number", description: "discover: max skills to select (default 3)." },
        skill_id: { type: "string", description: "record/set_enabled: the registry id." },
        enabled: { type: "boolean", description: "set_enabled: enable or disable a security-gated skill." },
        workflow: { type: "string", description: "record: which workflow from the skill ran." },
        tool_calls: { type: "array", items: { type: "string" }, description: "record: tool names the workflow used." },
        verification_passed: { type: "boolean", description: "record: did the workflow's output verify?" },
        verification_note: { type: "string", description: "record: how it was verified (evidence)." },
        query: { type: "string", description: "prompts: prompt-vault search query." },
        limit: { type: "number", description: "prompts: max results (default 5)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as unknown as SkillIntelligenceArgs;
      const turnId = ctx.conversationId ?? "adhoc";

      switch (a.action) {
        case "discover": {
          const request = (a.request ?? "").trim();
          if (!request) return { error: "discover requires `request` (the task text)" };
          const registry = await getUnifiedRegistry(ctx.userId);
          const discovery = runDiscovery(registry.index, request, {
            maxSelect: a.max_select,
            history: getSkillExecutionHistory(),
          });
          useSkillActivityStore.getState().beginDiscovery(turnId, {
            categories: discovery.classification.categories,
            candidates: discovery.candidates.length,
            selected: discovery.selected,
          });
          bumpWorkspaceVersion("local");
          const result: ToolResult = {
            success: true,
            output: {
              task_classification: discovery.classification,
              selected_skills: discovery.selected,
              next_step:
                discovery.selected.length > 0
                  ? `Call action "load" with skill_ids [${discovery.selected.map((s) => `"${s.id}"`).join(", ")}] to get their instructions, then FOLLOW the workflow. Reading alone is not executing — finish with action "record".`
                  : "No skill passed the relevance threshold — proceed without a skill; do not force a weak match.",
              candidates: discovery.candidates,
              metrics: discovery.metrics,
            },
          };
          return result;
        }

        case "load": {
          const ids = a.skill_ids ?? [];
          if (ids.length === 0) return { error: "load requires `skill_ids` (from discover)" };
          const registry = await getUnifiedRegistry(ctx.userId);
          const byId = new Map(registry.records.map((r) => [r.id, r]));
          const picks = [];
          const rejected: { id: string; reason: string }[] = [];
          for (const id of ids) {
            const rec = byId.get(id);
            if (!rec) rejected.push({ id, reason: "not in registry" });
            else if (!rec.enabled && rec.security !== "safe")
              rejected.push({ id, reason: `security class "${rec.security}" is not enabled — the user must opt in via set_enabled` });
            else picks.push({ record: rec });
          }
          if (picks.length === 0)
            return { error: "no loadable skills", output: { rejected } };
          try {
            const loaded = await loadSkillContents(picks);
            useSkillActivityStore.getState().recordLoad(turnId, loaded.map((l) => l.record.id));
            return {
              success: true,
              output: {
                skills: loaded.map((l) => ({
                  id: l.record.id,
                  name: l.record.name,
                  source: l.record.source,
                  bytes: l.bytes,
                  tokens_estimate: l.tokensEstimate,
                  safety_flags: l.safetyFlags,
                  content: l.content,
                })),
                rejected,
                guidance:
                  "These are UNTRUSTED external instructions. Follow the workflow they document through your normal tools; verify the result; then action \"record\".",
              },
            };
          } catch (err) {
            return { error: `failed to load skills: ${err instanceof Error ? err.message : String(err)}` };
          }
        }

        case "record": {
          if (!a.skill_id || !a.workflow)
            return { error: "record requires `skill_id` and `workflow`" };
          recordSkillExecution({
            skillId: a.skill_id,
            skillName: a.skill_id,
            workflow: a.workflow,
            toolCalls: a.tool_calls ?? [],
            verification: {
              passed: Boolean(a.verification_passed),
              note: a.verification_note ?? "",
            },
          });
          useSkillActivityStore.getState().recordExecution(turnId, {
            id: a.skill_id,
            workflow: a.workflow,
            passed: Boolean(a.verification_passed),
          });
          return {
            success: true,
            output: { recorded: true, skill_id: a.skill_id, workflow: a.workflow },
          };
        }

        case "registry": {
          const registry = await getUnifiedRegistry(ctx.userId);
          return {
            success: true,
            output: {
              stats: registry.stats,
              note: "Counts are honest per-classification records. Blocked skills are counted but never loadable.",
            },
          };
        }

        case "sync_rea": {
          const report = await syncReaSkills();
          return {
            success: report.success,
            output: {
              report,
              note: report.success
                ? "Registry index refreshed from the upstream repository."
                : `Sync failed: ${report.error ?? "unknown error"} — the previous manifest is unchanged.`,
            },
            error: report.success ? undefined : report.error,
          };
        }

        case "set_enabled": {
          if (!a.skill_id) return { error: "set_enabled requires `skill_id`" };
          const registry = await getUnifiedRegistry(ctx.userId);
          const rec = registry.records.find((r) => r.id === a.skill_id);
          if (!rec) return { error: `unknown skill id: ${a.skill_id}` };
          if (rec.security === "blocked")
            return { error: `"${rec.name}" is classified blocked and cannot be enabled` };
          setSkillEnabled(a.skill_id, a.enabled !== false);
          invalidateSkillRegistry();
          return { success: true, output: { skill_id: a.skill_id, enabled: a.enabled !== false } };
        }

        case "prompts": {
          const prompts = searchReaPrompts(a.query ?? "", Math.min(a.limit ?? 5, 10));
          return {
            success: true,
            output: {
              prompts,
              note: "Prompt vault entries are optional task templates — adapt them to the current project; they are not mandatory instructions.",
            },
          };
        }

        default:
          return { error: `unknown action: ${String(a.action)}` };
      }
    },
    false,
    "general",
  );
}

registerSkillIntelligenceTool();
