"use client";

/**
 * PLAN_TASK tool (PRD §6.1 + §3) — classify before executing: task
 * category, required capabilities/tools/files, expected outputs,
 * verification criteria, and (for large tasks) an actionable execution
 * plan. Plus full-stack project inspection (§3.5) and the four-state
 * deployment checklist (§3.4).
 */

import { registerTool } from "./registry";
import { planTask } from "@/lib/planning/task-planner";
import {
  buildInspectScript,
  parseInspectResult,
  deploymentChecklist,
} from "@/lib/planning/fullstack-inspect";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";

const DESCRIPTION = `Intelligent task planning + full-stack project understanding. Actions: "classify" (classify a task BEFORE execution — category, required capabilities/tools, expected outputs, verification criteria; complex tasks get a step-by-step execution plan), "inspect_project" (scan the actual project: structure, frameworks, frontend/backend boundaries, API contracts, database schemas, env var NAMES ONLY, build/test commands), "deployment_checklist" (the four states — local success / build success / deployment / verified production — never interchangeable). Call classify for any non-trivial task, and inspect_project before major changes (PRD §3.5).`;

interface PlanTaskArgs {
  action: "classify" | "inspect_project" | "deployment_checklist";
  task?: string;
  root?: string;
}

export function registerPlanTaskTool(): void {
  registerTool(
    "plan_task",
    DESCRIPTION,
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["classify", "inspect_project", "deployment_checklist"],
          description: "Which planning operation to run.",
        },
        task: { type: "string", description: "classify: the task text." },
        root: { type: "string", description: "inspect_project: workspace root (default /home/user)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as unknown as PlanTaskArgs;
      switch (a.action) {
        case "classify": {
          const task = (a.task ?? "").trim();
          if (!task) return { error: "classify requires `task`" };
          const plan = planTask(task);
          return {
            success: true,
            output: {
              plan,
              guidance: plan.executionPlan
                ? "This is a complex task — follow the execution plan steps in order; each step names its verification."
                : "Straightforward task — proceed; still verify file writes and builds with real evidence before claiming completion.",
            },
          };
        }
        case "inspect_project": {
          const root = (a.root ?? "/home/user").replace(/\/+$/, "");
          if (root.includes("..")) return { error: "invalid root" };
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "sandbox not available — a sandbox API key is required" };
          const res = await sbx.client.runPython(buildInspectScript(root), { timeout: 120 });
          if (res.exit_code !== 0) return { error: `project inspection failed: ${res.stderr.slice(0, 500)}` };
          try {
            const understanding = parseInspectResult(res.stdout);
            return {
              success: true,
              output: {
                understanding,
                guidance:
                  "Use this to pick technologies and preserve the existing architecture. Before modifying a database, inspect the existing schema files listed here (PRD §3.3).",
              },
            };
          } catch (err) {
            return { error: `project inspection output invalid: ${err instanceof Error ? err.message : String(err)}` };
          }
        }
        case "deployment_checklist":
          return { success: true, output: deploymentChecklist() };
        default:
          return { error: `unknown action: ${String(a.action)}` };
      }
    },
    false,
    "general",
  );
}

registerPlanTaskTool();
