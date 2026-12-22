/**
 * INTELLIGENT TASK PLANNING (PRD §6.1) — classify a task BEFORE execution:
 * category, required capabilities/tools/files, dependencies, expected
 * outputs and verification criteria; large tasks get an actionable
 * execution plan instead of a single prompt-and-pray attempt.
 */

import { suggestRoles } from "@/lib/agent/subagent-roles";
import type { SkillCapabilityCategory } from "@/lib/skills/retrieval-engine";

export interface RecommendedRole {
  role: string;
  specialty: string;
  reason: string;
}

export type TaskCategory =
  | "visual-reconstruction" | "bundle-analysis" | "fullstack-development"
  | "frontend" | "backend" | "database" | "infrastructure" | "qa"
  | "browser-testing" | "workspace-recovery" | "research" | "general";

export interface TaskPlan {
  category: TaskCategory;
  complexity: "simple" | "moderate" | "complex";
  requiredCapabilities: string[];
  relevantSkillCategories: string[];
  requiredTools: string[];
  requiredFiles: string[];
  dependencies: string[];
  expectedOutputs: string[];
  verificationCriteria: string[];
  /** Populated for complex tasks — the actionable execution plan. */
  executionPlan: PlanStep[] | null;
  /** Specialist subagent roles worth considering (never for simple tasks). */
  recommendedRoles: RecommendedRole[];
}

export interface PlanStep {
  step: number;
  action: string;
  detail: string;
  verification: string;
}

const CATEGORY_RULES: ReadonlyArray<{ re: RegExp; category: TaskCategory; caps: string[]; skills: string[] }> = [
  { re: /screenshot|mockup|recreate (the )?(page|site|website)|clone (the )?(site|website)|reconstruct/i, category: "visual-reconstruction", caps: ["visual-analysis", "frontend", "browser", "comparison"], skills: ["design", "frontend", "visual"] },
  { re: /bundle|webpack|vite|minified|sourcemap|source map|decompil/i, category: "bundle-analysis", caps: ["bundle-analysis", "reverse-engineering"], skills: ["reverse-engineering", "bundle"] },
  { re: /full[- ]stack|frontend and backend|complete (app|application|website)|end[- ]to[- ]end/i, category: "fullstack-development", caps: ["frontend", "backend", "database", "deployment", "qa"], skills: ["frontend", "backend", "cicd"] },
  { re: /component|page|ui|landing|dashboard|react|vue|svelte|next\.?js|css|animat/i, category: "frontend", caps: ["frontend", "visual"], skills: ["frontend", "design"] },
  { re: /api|endpoint|rest|graphql|webhook|auth|session|middleware/i, category: "backend", caps: ["backend", "api"], skills: ["api", "backend"] },
  { re: /database|schema|migration|postgres|sqlite|mysql|redis|index|query/i, category: "database", caps: ["database"], skills: ["database"] },
  { re: /deploy|docker|proxy|nginx|ci\/cd|pipeline|build system|production/i, category: "infrastructure", caps: ["infrastructure", "deployment"], skills: ["deployment", "infrastructure"] },
  { re: /test|qa|regression|bug|broken|failing|error/i, category: "qa", caps: ["qa", "testing"], skills: ["testing"] },
  { re: /browser|e2e|playwright|click through|navigate.*pages?/i, category: "browser-testing", caps: ["browser", "qa"], skills: ["browser-automation", "testing"] },
  { re: /snapshot|restore|rollback|recover|time machine|previous version/i, category: "workspace-recovery", caps: ["workspace-time-machine"], skills: ["recovery"] },
  { re: /research|find (out|information)|compare options|investigate/i, category: "research", caps: ["web"], skills: [] },
];

const TOOL_BY_CAPABILITY: Readonly<Record<string, string[]>> = {
  "visual-analysis": ["visual_intelligence"],
  comparison: ["visual_intelligence"],
  frontend: ["files", "code_exec"],
  backend: ["files", "code_exec"],
  database: ["code_exec", "files"],
  deployment: ["code_exec", "workspace"],
  qa: ["autonomous_qa"],
  testing: ["autonomous_qa", "code_exec"],
  browser: ["use_browser", "browser_intelligence"],
  "workspace-time-machine": ["workspace_time_machine"],
  "bundle-analysis": ["analyze_js_bundle"],
  web: ["web"],
  api: ["web_fetch", "code_exec"],
  "reverse-engineering": ["analyze_js_bundle", "skill_intelligence"],
};

export function planTask(request: string): TaskPlan {
  const matched = CATEGORY_RULES.filter((r) => r.re.test(request));
  const category = matched[0]?.category ?? "general";
  const capabilities = [...new Set(matched.flatMap((m) => m.caps))];
  const skillCategories = [...new Set(matched.flatMap((m) => m.skills))];
  const words = request.trim().split(/\s+/).length;
  // Whole-project workflows are inherently multi-step (screenshot→website,
  // full-stack builds, bundle-driven reconstruction) — they get plans.
  const complexByCategory =
    category === "visual-reconstruction" || category === "fullstack-development" || category === "bundle-analysis";
  const complex =
    complexByCategory ||
    /complete|full[- ]stack|end[- ]to[- ]end|multiple pages|whole|entire|and then|after that/i.test(request) ||
    words > 60;
  const complexity = complex ? "complex" : words > 12 ? "moderate" : "simple";

  const expectedOutputs: string[] = [];
  const verificationCriteria: string[] = [];
  const requiredFiles: string[] = [];
  const dependencies: string[] = [];
  switch (category) {
    case "visual-reconstruction":
      expectedOutputs.push("design specification", "implemented page(s)", "visual quality report");
      verificationCriteria.push("visual_intelligence compare shows remaining issues listed honestly", "responsive capture at configured viewports");
      requiredFiles.push("reference images (uploads/)");
      break;
    case "bundle-analysis":
      expectedOutputs.push("bundle findings report", "implementation plan informed by findings");
      verificationCriteria.push("honesty block states source_recovered truthfully", "secrets redacted in report");
      break;
    case "fullstack-development":
      expectedOutputs.push("frontend change", "backend change", "database integration (if required)", "passing builds/tests");
      verificationCriteria.push("build exits 0 (observed exit status)", "applicable tests pass (real results)", "final QA gate distinguishes passed/failed/not-tested");
      break;
    case "qa":
    case "browser-testing":
      expectedOutputs.push("test results", "bug reports with reproduction evidence", "fixes with verification");
      verificationCriteria.push("every bug report carries reproduction evidence", "regression tests added for meaningful bugs", "unresolved issues reported honestly");
      break;
    case "workspace-recovery":
      expectedOutputs.push("snapshot list/verification", "restored files");
      verificationCriteria.push("restore preceded by a recovery point", "snapshot integrity verified");
      break;
    default:
      expectedOutputs.push("completed change in the workspace");
      verificationCriteria.push("files verified to exist after writing", "no unsupported completion claims");
  }
  if (complexity === "complex") {
    verificationCriteria.push("evidence-based completion report before finishing (verify_evidence)");
  }

  const requiredTools = [...new Set(capabilities.flatMap((c) => TOOL_BY_CAPABILITY[c] ?? []))];

  const executionPlan: PlanStep[] | null = complex
    ? [
        { step: 1, action: "understand", detail: `Inspect the project (plan_task inspect_project) and discover relevant skills (skill_intelligence discover) before writing anything.`, verification: "project understanding + selected skills recorded" },
        { step: 2, action: "snapshot", detail: "Create a pre-change workspace snapshot (workspace_time_machine create) so changes are reversible.", verification: "snapshot id + integrity verified" },
        { step: 3, action: "implement", detail: "Implement in the smallest verifiable increments; verify each file write.", verification: "files exist (verify_evidence claim/verify)" },
        { step: 4, action: "run", detail: "Run the app/build; observe actual exit statuses.", verification: "build exit code observed" },
        { step: 5, action: "qa", detail: "Run applicable checks (autonomous_qa plan_checks → record → final_gate); fix what fails without repeating failed fixes.", verification: "QA gate report with honest statuses" },
        { step: 6, action: "report", detail: "Evidence-based completion report; distinguish local success / build success / deployment / verified production.", verification: "verify_evidence report" },
      ]
    : null;

  return {
    category,
    complexity,
    requiredCapabilities: capabilities,
    relevantSkillCategories: skillCategories,
    requiredTools,
    requiredFiles,
    dependencies,
    expectedOutputs,
    verificationCriteria,
    executionPlan,
    // Specialist roles (PRD §9.1) — only surfaced for complex tasks; simple
    // tasks never spawn agents. (The capability list is broader than the
    // union; suggestRoles ignores unknown values.)
    recommendedRoles: complex
      ? suggestRoles(capabilities as SkillCapabilityCategory[]).map((r) => ({
          role: r.role,
          specialty: r.specialty,
          reason: `task needs: ${r.matches.filter((m) => capabilities.includes(m)).join(", ")}`,
        }))
      : [],
  };
}
