/**
 * Subagent manager (PRD §11) — parent-child job relationships on the SAME
 * event protocol and the SAME execution engine.
 *
 * Context from Phase 1: the existing Onyx subagent architecture
 * (src/lib/agent/subagent-runtime.ts) is BROWSER-side — it streams from
 * the provider directly in the page and persists to chat sessions. The
 * in-sandbox background runner has no subagent support of its own. OAR
 * therefore provides the SERVER-side execution lane the PRD asks for:
 * a subagent is a child JOB (own exec id, own events) whose lifecycle is
 * mirrored onto the parent job's stream via subagent.* events, so the
 * existing Onyx subagent UI (fed from those events) keeps rendering
 * unchanged. Tool execution stays the single-copy in-sandbox engine.
 */
import type { DatabaseSync } from "node:sqlite";
import type { JobManager } from "./job-manager.js";
import type { ExecutionEngine } from "./execution-engine.js";
import type { EventStore } from "../streaming/event-store.js";
import type { OarJob, OarSession } from "../protocol.js";

export interface SubagentSpec {
  name: string;
  prompt: string;
  systemPrompt?: string;
  model?: string | null;
  maxToolCalls?: number;
}

export class SubagentManager {
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly jobs: JobManager,
    private readonly engine: ExecutionEngine,
    private readonly events: EventStore,
  ) {}

  /** Spawn a subagent of `parent`. The child is a full job — it runs on
   * the same sandbox (session-bound) with its own exec dir, counts toward
   * the same concurrency caps, and can be cancelled independently. */
  async create(
    parent: OarJob,
    session: OarSession,
    spec: SubagentSpec,
    baseRunConfig: Record<string, unknown>,
  ): Promise<OarJob> {
    const execId = `sx_${parent.execId.replace(/^x_/, "")}_${this.shortId()}`;
    const runConfig: Record<string, unknown> = {
      ...baseRunConfig,
      prompt: spec.prompt,
      ...(spec.systemPrompt ? { system_prompt: spec.systemPrompt } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(typeof spec.maxToolCalls === "number" ? { max_tool_calls: spec.maxToolCalls } : {}),
      exec_type: "background",
    };
    const child = this.jobs.insert({
      sessionId: session.sessionId,
      userId: parent.userId,
      projectId: parent.projectId,
      conversationId: parent.conversationId,
      parentJobId: parent.jobId,
      isSubagent: true,
      execId,
      prompt: spec.prompt,
      runConfig,
      idempotencyKey: null,
    });
    this.sqlite
      .prepare("UPDATE jobs SET prompt = ? WHERE job_id = ?")
      .run(spec.prompt, child.jobId);
    // Mirror the subagent lifecycle onto the PARENT stream: the frontend's
    // single SSE subscription for the parent sees child progress too.
    this.events.append(parent, "subagent.created", {
      subagentJobId: child.jobId,
      name: spec.name,
      promptPreview: spec.prompt.slice(0, 160),
    });
    this.engine.submit(child, session);
    return child;
  }

  /** Engine hook: when a subagent job reaches terminal, emit the mirrored
   * event on the parent stream. */
  onSubagentTerminal(child: OarJob): void {
    if (!child.parentJobId || !child.isSubagent) return;
    const parent = this.jobs.get(child.parentJobId);
    if (!parent) return;
    if (child.status === "COMPLETED") {
      this.events.append(parent, "subagent.completed", {
        subagentJobId: child.jobId,
        success: true,
      });
    } else {
      this.events.append(parent, "subagent.completed", {
        subagentJobId: child.jobId,
        success: false,
        status: child.status,
        error: child.error,
      });
    }
  }

  listForParent(parentJobId: string): Array<{ jobId: string; status: string }> {
    const rows = this.sqlite
      .prepare("SELECT job_id, status FROM jobs WHERE parent_job_id = ? ORDER BY created_at ASC")
      .all(parentJobId) as Array<{ job_id: string; status: string }>;
    return rows.map((r) => ({ jobId: r.job_id, status: r.status }));
  }

  private shortId(): string {
    return Math.random().toString(36).slice(2, 8);
  }
}
