"use client";

import { registerTool } from "./registry";
import * as opfs from "@/lib/storage/opfs";
import { nanoid } from "nanoid";

/**
 * Workflow tool — create, list, edit, delete, and run multi-step workflow pipelines.
 * A workflow is a named sequence of steps (AI prompts or tool calls).
 * Workflows are stored in OPFS at users/<userId>/workflows/.
 */

registerTool(
  "workflow",
  "Create, list, edit, delete, and run multi-step workflow pipelines. A workflow is a sequence of steps — each step is either an AI prompt or a tool call. Steps can reference outputs from previous steps via {{variable}} substitution. Workflows are saved persistently.",
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "list", "get", "edit", "delete", "run"],
        description: "Action to perform: create, list, get, edit, delete, or run",
      },
      id: { type: "string", description: "Workflow ID (for get/edit/delete/run)" },
      name: { type: "string", description: "Workflow name (for create/edit)" },
      description: { type: "string", description: "Workflow description (for create/edit)" },
      variables: {
        type: "object",
        description: "Optional key/value variables for {{variable}} substitution (for run).",
      },
      steps: {
        type: "array",
        description: "Array of step objects (for create/edit). Each step: {type: 'ai'|'tool', name, prompt|tool_name, tool_args}",
        items: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["ai", "tool"] },
            name: { type: "string", description: "Step name (for reference)" },
            prompt: { type: "string", description: "AI prompt (for type='ai'). Use {{var}} for variable substitution." },
            tool_name: { type: "string", description: "Tool name to call (for type='tool')" },
            tool_args: { type: "object", description: "Tool arguments (for type='tool')" },
          },
        },
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    const action = args.action as string;

    try {
      const workflowsDir = `users/${ctx.userId}/workflows`;
      await opfs.ensurePath(ctx.userId, "workflows");

      if (action === "create") {
        const id = nanoid();
        const workflow = {
          id,
          name: args.name || "Untitled Workflow",
          description: args.description || "",
          steps: (args.steps as unknown[]) || [],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        await opfs.writeFileAtPath(workflowsDir, `${id}.json`, JSON.stringify(workflow, null, 2));
        return { id, message: `Workflow '${workflow.name}' created with ${workflow.steps.length} steps` };
      }

      if (action === "list") {
        const dir = await opfs.ensurePath(ctx.userId, "workflows");
        const walked = await opfs.walkFiles(dir);
        const workflows = [];
        for (const f of walked) {
          try {
            const file = await f.handle.getFile();
            const content = await file.text();
            const wf = JSON.parse(content);
            workflows.push({
              id: wf.id,
              name: wf.name,
              description: wf.description,
              steps_count: wf.steps?.length || 0,
              updated_at: wf.updated_at,
            });
          } catch {}
        }
        return { workflows, count: workflows.length };
      }

      if (action === "get") {
        const id = args.id;
        if (!id) return { error: "Workflow ID required" };
        const dir = await opfs.ensurePath(ctx.userId, "workflows");
        const walked = await opfs.walkFiles(dir);
        const fileEntry = walked.find((f) => f.path === `${id}.json`);
        if (!fileEntry) return { error: "Workflow not found" };
        const file = await fileEntry.handle.getFile();
        const content = await file.text();
        return JSON.parse(content);
      }

      if (action === "edit") {
        const id = args.id;
        if (!id) return { error: "Workflow ID required" };
        const dir = await opfs.ensurePath(ctx.userId, "workflows");
        const walked = await opfs.walkFiles(dir);
        const fileEntry = walked.find((f) => f.path === `${id}.json`);
        if (!fileEntry) return { error: "Workflow not found" };
        const file = await fileEntry.handle.getFile();
        const content = await file.text();
        const wf = JSON.parse(content);
        if (args.name) wf.name = args.name;
        if (args.description !== undefined) wf.description = args.description;
        if (args.steps) wf.steps = args.steps;
        wf.updated_at = new Date().toISOString();
        await opfs.writeFileAtPath(workflowsDir, `${id}.json`, JSON.stringify(wf, null, 2));
        return { id, message: `Workflow '${wf.name}' updated` };
      }

      if (action === "delete") {
        const id = args.id;
        if (!id) return { error: "Workflow ID required" };
        try {
          const { deleteFile } = await import("@/lib/storage/opfs");
          await deleteFile(`${workflowsDir}/${id}.json`);
          return { id, message: "Workflow deleted" };
        } catch {
          return { error: "Failed to delete workflow" };
        }
      }

      if (action === "run") {
        const id = args.id;
        if (!id) return { error: "Workflow ID required" };
        const dir = await opfs.ensurePath(ctx.userId, "workflows");
        const walked = await opfs.walkFiles(dir);
        const fileEntry = walked.find((f) => f.path === `${id}.json`);
        if (!fileEntry) return { error: "Workflow not found" };
        const file = await fileEntry.handle.getFile();
        const content = await file.text();
        const wf = JSON.parse(content) as {
          id?: string;
          name?: string;
          steps?: Array<{
            type?: string;
            name?: string;
            prompt?: string;
            tool_name?: string;
            tool_args?: Record<string, unknown>;
          }>;
        };

        const steps = Array.isArray(wf.steps) ? wf.steps : [];
        const vars: Record<string, unknown> =
          args.variables && typeof args.variables === "object" && !Array.isArray(args.variables)
            ? { ...(args.variables as Record<string, unknown>) }
            : {};

        const lookupVar = (key: string): unknown => {
          if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key];
          const parts = key.split(".");
          let cur: unknown = vars;
          for (const part of parts) {
            if (cur && typeof cur === "object" && !Array.isArray(cur) && part in (cur as Record<string, unknown>)) {
              cur = (cur as Record<string, unknown>)[part];
            } else {
              return undefined;
            }
          }
          return cur;
        };

        const substitute = (val: unknown): unknown => {
          if (typeof val === "string") {
            const exact = /^\{\{([a-zA-Z0-9_.-]+)\}\}$/.exec(val.trim());
            if (exact) {
              const resolved = lookupVar(exact[1]!);
              if (resolved !== undefined) return resolved;
            }
            return val.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (match, key: string) => {
              const resolved = lookupVar(key);
              if (resolved === undefined) return match;
              return typeof resolved === "string" ? resolved : JSON.stringify(resolved);
            });
          }
          if (Array.isArray(val)) return val.map((item) => substitute(item));
          if (val && typeof val === "object") {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
              out[k] = substitute(v);
            }
            return out;
          }
          return val;
        };

        const { getTool } = await import("./registry");
        const results: Array<Record<string, unknown>> = [];
        let anyFailed = false;
        let toolCount = 0;
        let aiCount = 0;

        for (let i = 0; i < steps.length; i++) {
          const step = steps[i] ?? {};
          const stepNum = i + 1;
          const stepName = typeof step.name === "string" && step.name.trim() ? step.name.trim() : null;

          if (step.type === "tool") {
            toolCount += 1;
            const toolName = typeof step.tool_name === "string" ? step.tool_name.trim() : "";
            if (!toolName) {
              anyFailed = true;
              results.push({ step: stepNum, name: stepName, type: "tool", status: "failed", error: "Missing tool_name on step" });
              continue;
            }
            if (toolName === "workflow") {
              anyFailed = true;
              results.push({ step: stepNum, name: stepName, type: "tool", tool_name: toolName, status: "failed", error: "Recursive workflow calls are not supported inside workflow.run" });
              continue;
            }
            const tool = getTool(toolName);
            if (!tool) {
              anyFailed = true;
              results.push({ step: stepNum, name: stepName, type: "tool", tool_name: toolName, status: "failed", error: `Unknown tool: ${toolName}` });
              continue;
            }
            const resolvedArgs = substitute(step.tool_args ?? {});
            const argObj =
              resolvedArgs && typeof resolvedArgs === "object" && !Array.isArray(resolvedArgs)
                ? (resolvedArgs as Record<string, unknown>)
                : {};
            try {
              const output = await tool.handler(argObj, ctx);
              vars[`output_${stepNum}`] = output;
              if (stepName) vars[stepName] = output;
              const rec = output && typeof output === "object" ? (output as Record<string, unknown>) : null;
              const stepFailed =
                Boolean(rec && (rec.error || rec.success === false)) ||
                (typeof output === "string" && output.startsWith("error:"));
              if (stepFailed) anyFailed = true;
              results.push({
                step: stepNum,
                name: stepName,
                type: "tool",
                tool_name: toolName,
                status: stepFailed ? "failed" : "completed",
                output,
              });
            } catch (stepErr) {
              anyFailed = true;
              const message = stepErr instanceof Error ? stepErr.message : String(stepErr);
              results.push({
                step: stepNum,
                name: stepName,
                type: "tool",
                tool_name: toolName,
                status: "failed",
                error: message,
              });
            }
          } else if (step.type === "ai") {
            aiCount += 1;
            const resolvedPrompt = String(substitute(step.prompt ?? ""));
            results.push({
              step: stepNum,
              name: stepName,
              type: "ai",
              prompt: resolvedPrompt,
              status: "pending_model_turn",
              note: "AI prompt step cannot invoke the LLM directly inside a tool call; run this resolved prompt in your turn.",
            });
          } else {
            anyFailed = true;
            results.push({
              step: stepNum,
              name: stepName,
              type: step.type ?? "unknown",
              status: "failed",
              error: `Unsupported workflow step type: ${String(step.type ?? "")}`,
            });
          }
        }

        const status = anyFailed
          ? "failed"
          : aiCount > 0
            ? "partial_ai_steps"
            : "completed";
        return {
          id,
          name: wf.name,
          status,
          executed_tool_steps: toolCount,
          pending_ai_steps: aiCount,
          results,
          outputs: vars,
          message:
            status === "completed"
              ? `Workflow '${wf.name}' completed (${toolCount} tool step(s) executed).`
              : status === "partial_ai_steps"
                ? `Workflow '${wf.name}' executed ${toolCount} tool step(s); ${aiCount} AI prompt step(s) require model execution.`
                : `Workflow '${wf.name}' finished with errors across ${steps.length} step(s).`,
        };
      }

      return { error: `Unknown action: ${action}` };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  },
  false,
  "workflow",
);
