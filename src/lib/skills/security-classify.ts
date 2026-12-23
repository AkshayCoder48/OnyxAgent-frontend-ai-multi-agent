/**
 * SECURITY CLASSIFICATION for imported skill libraries (PRD §8.6).
 *
 * Imported skill files are EXTERNAL INSTRUCTIONS, not trusted system
 * instructions. Before a skill can enter the discovery index we compute a
 * classification:
 *
 *   - "safe"    — development / analysis / documentation workflows. Surface
 *                 by default in discovery.
 *   - "review"  — security-sensitive. Indexed (name + description) but NOT
 *                 loadable until the user explicitly enables the skill.
 *   - "blocked" — weaponized / credential-theft / stealth / persistence /
 *                 evasion capabilities. Counted in registry statistics but
 *                 never surfaced in retrieval and never loadable.
 *
 * Fail-safe default: anything that cannot be classified confidently is
 * "review" (or "blocked" when a dangerous name pattern matches).
 */

/** Development-oriented categories that are safe to surface by default. */
const SAFE_CATEGORIES: ReadonlySet<string> = new Set([
  "codebase-understanding",
  "design-taste",
  "cicd",
  "api",
  "auth", // auth *implementation* guidance (sessions, JWT wiring)
  "browser-automation",
  "agent-ecosystem",
  "agent-memory",
  "agent-reach",
  "anti-slop",
  "awesome-hacking-resources", // reference/reading lists
  "cloud",
  "container",
  "crypto", // cryptography implementation guidance
  "infrastructure",
  "iot",
  "mobile",
  "performance",
  "reverse-engineering",
  "web",
  "documentation",
  "testing",
  "react",
  "frontend",
]);

/** Security-sensitive categories — indexed, but gated behind user opt-in. */
const REVIEW_CATEGORIES: ReadonlySet<string> = new Set([
  "ai-pentest",
  "exploit-dev",
  "forensics",
  "fuzzing",
  "gtfobins",
  "hacktricks",
  "malware-analysis",
  "osint",
  "payloads",
  "red-team",
  "security-audit",
  "smart-contract-audit",
  "social-engineering",
  "wireless",
  "active-directory",
  "awesome-hacking",
]);

/**
 * Name/description patterns for capabilities that are NEVER surfaced,
 * regardless of category (PRD §8.6: "Avoid weaponized exploit workflows,
 * credential theft, stealth, persistence, unauthorized access and evasion
 * capabilities").
 */
const BLOCKED_PATTERNS: readonly RegExp[] = [
  /payloads?-injection/i,
  /credential[- _]?(theft|stealer|harvest)/i,
  /\bkeylog(ger|ging)\b/i,
  /\bransomware\b/i,
  /\bstealth\b.*\b(module|payload|technique)/i,
  /anti[- _]?detect/i,
  /evas(ion|ive)\b.*(detect|edr|sandbox|analy)/i,
  /\bbackdoor\b/i,
  /\bpersistence\b.*\b(malware|implant|payload)/i,
  /weaponiz/i,
  /\bcrack(ing)?\b.*(password|wifi|wpa)/i,
  /ddos|denial[- ]of[- ]service/i,
  /brute[- ]?force.*(login|password|account|ssh|rdp)/i,
];

/** Suggested classification for a skill record. */
export type SkillSecurityClassification = "safe" | "review" | "blocked";

export interface ClassifiableSkill {
  name: string;
  description?: string;
  category?: string;
}

export function classifySkillSecurity(skill: ClassifiableSkill): SkillSecurityClassification {
  const text = `${skill.name} ${skill.description ?? ""}`.trim();
  for (const re of BLOCKED_PATTERNS) {
    if (re.test(text)) return "blocked";
  }
  const category = (skill.category ?? "").toLowerCase();
  if (REVIEW_CATEGORIES.has(category)) return "review";
  if (SAFE_CATEGORIES.has(category)) return "safe";
  // REA "rea-*" core skills are reconstruction/analysis workflows — the
  // PRD explicitly prioritizes them (§8.7) — but the ones that mention
  // offensive terms stay gated.
  if (category.startsWith("rea-")) {
    return /offens|attack|weapon|exploit|payload|credential/i.test(text) ? "review" : "safe";
  }
  // Unknown category: fail safe.
  return "review";
}

/** True when the record may be surfaced by the retrieval engine at all. */
export function isDiscoverable(
  classification: SkillSecurityClassification,
  enabled: boolean,
): boolean {
  return classification === "safe" || (classification === "review" && enabled);
}
