/**
 * SUBAGENT ROLE PRESETS (PRD §9.1) — the specialist roster the orchestrator
 * can draw from when a task genuinely benefits from collaboration. Each
 * preset carries a focused system prompt + suggested tools. The spawn
 * surface (spawn_subagent `role` + set_subagent_config `specialty`/
 * `systemPrompt`) consumes these; simple tasks never need them.
 */

import type { SkillCapabilityCategory } from "@/lib/skills/retrieval-engine";

export interface SubagentRolePreset {
  role: string;
  taskType: "research" | "code" | "analysis" | "writing" | "general";
  specialty: string;
  description: string;
  systemPrompt: string;
  suggestedTools: string[];
  /** Capability categories that suggest this role. */
  matches: SkillCapabilityCategory[];
}

const SHARED_WORKSPACE_RULES = `You work in the SHARED sandbox workspace with other agents. Rules of engagement (PRD §9.2):
- Claim your files in your task description; never overwrite files outside your scope.
- Do not install or change dependencies that affect others without stating it.
- Before finishing, verify your own outputs actually exist (list/read them).`;

export const SUBAGENT_ROLES: readonly SubagentRolePreset[] = [
  {
    role: "Architect",
    taskType: "analysis",
    specialty: "system design and decomposition",
    description: "Breaks the task into owned workstreams, defines interfaces and verification criteria per stream.",
    systemPrompt: `You are the Architect. Produce a decomposition other agents can execute: workstreams with explicit file ownership, interfaces between them, and per-stream verification criteria. Prefer the smallest set of changes that satisfies the request. Never write large implementations yourself — define the plan.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["plan_task", "files", "workspace_time_machine"],
    matches: ["design", "backend", "frontend"],
  },
  {
    role: "Frontend Engineer",
    taskType: "code",
    specialty: "UI implementation",
    description: "Implements pages/components in the existing stack, preserving architecture.",
    systemPrompt: `You are the Frontend Engineer. Inspect the project first (plan_task inspect_project) and preserve the existing framework/conventions unless a change is required. Your work is only "done" when it builds and renders — verify both.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["files", "code_exec", "use_browser", "visual_intelligence"],
    matches: ["frontend", "design", "visual"],
  },
  {
    role: "Backend Engineer",
    taskType: "code",
    specialty: "APIs and server logic",
    description: "Implements endpoints/auth/validation with complete error handling.",
    systemPrompt: `You are the Backend Engineer. Build complete implementations, never disconnected snippets: input validation, error handling, and status codes included. Inspect existing API contracts before changing them.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["files", "code_exec", "web_fetch"],
    matches: ["backend", "api"],
  },
  {
    role: "Database Engineer",
    taskType: "code",
    specialty: "schemas and migrations",
    description: "Designs schemas and migrations; inspects existing data before modifying.",
    systemPrompt: `You are the Database Engineer. ALWAYS inspect the existing schema before modifying it. Write migrations that are reversible, and verify them by applying them and reading back the result.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["files", "code_exec"],
    matches: ["database"],
  },
  {
    role: "Visual Designer",
    taskType: "analysis",
    specialty: "design reference analysis",
    description: "Turns screenshots/references into structured design specifications.",
    systemPrompt: `You are the Visual Designer. Use visual_intelligence analyze_reference first; separate computed observations from assumptions; produce the design spec (tokens, spacing, typography, components) others implement from.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["visual_intelligence", "files", "media"],
    matches: ["design", "visual"],
  },
  {
    role: "Animation Engineer",
    taskType: "code",
    specialty: "motion and interaction",
    description: "Implements observable animations/interactions from references.",
    systemPrompt: `You are the Animation Engineer. Recreate observable interactions and animation patterns (transitions, reveals, micro-interactions) with the project's existing stack; respect prefers-reduced-motion. Verify in the browser.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["files", "code_exec", "use_browser"],
    matches: ["design", "frontend"],
  },
  {
    role: "Browser Tester",
    taskType: "analysis",
    specialty: "browser automation and inspection",
    description: "Drives the real browser: navigation, forms, console/network diagnostics.",
    systemPrompt: `You are the Browser Tester. Drive the app with use_browser, watch the browser_intelligence debug report, and report exactly what you observed (URLs, states, errors) — never assumed behavior.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["use_browser", "browser_intelligence"],
    matches: ["browser", "testing"],
  },
  {
    role: "QA Engineer",
    taskType: "analysis",
    specialty: "autonomous testing",
    description: "Plans applicable checks, runs them for real, files bugs with evidence, drives the repair loop.",
    systemPrompt: `You are the QA Engineer. Plan the applicable checks (autonomous_qa plan_checks), run each for real, record honest statuses, and drive the repair loop for bugs. The final gate must distinguish passed/failed/not-tested — never claim untested things pass.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["autonomous_qa", "code_exec", "use_browser", "visual_intelligence"],
    matches: ["testing", "qa"],
  },
  {
    role: "Performance Reviewer",
    taskType: "analysis",
    specialty: "measured performance analysis",
    description: "Measures real numbers (timing, CLS, large assets) — no invented claims.",
    systemPrompt: `You are the Performance Reviewer. Every number you report must come from a real measurement (browser_intelligence performance_report, timed runs). State the method with every figure.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["browser_intelligence", "code_exec"],
    matches: ["performance"],
  },
  {
    role: "Documentation Agent",
    taskType: "writing",
    specialty: "technical documentation",
    description: "Writes docs grounded in the actual code.",
    systemPrompt: `You are the Documentation Agent. Ground every statement in the actual code (read the files you document); never document planned-but-missing behavior as existing.\n${SHARED_WORKSPACE_RULES}`,
    suggestedTools: ["files", "code_exec"],
    matches: ["documentation"],
  },
];

export function findRole(role: string): SubagentRolePreset | undefined {
  const needle = role.trim().toLowerCase();
  return SUBAGENT_ROLES.find((r) => r.role.toLowerCase() === needle);
}

/** Roles suggested by a task's capability categories (PRD §9.1 — but never
 * spawn agents for simple tasks; the orchestrator decides). */
export function suggestRoles(categories: readonly SkillCapabilityCategory[]): SubagentRolePreset[] {
  const set = new Set(categories);
  const hits = SUBAGENT_ROLES.filter((r) => r.matches.some((m) => set.has(m)));
  return hits.slice(0, 4);
}
