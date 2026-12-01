/**
 * Sandbox env assembly for tool executions (Task 65 — the cloak-browser
 * skill runs the browser through run_python/run_terminal, and the optional
 * CloakBrowser key from Settings → API Keys must reach those executions).
 *
 * Both run_python and run_terminal inject `ctx.envVars` as the execution
 * env, so the single merge point here covers every code execution. The
 * agent runtime calls {@link mergeSandboxEnvVars} when it assembles the
 * tool context.
 */

/** The env var the CloakBrowser library reads for the Pro binary. */
export const CLOAKBROWSER_LICENSE_ENV = "CLOAKBROWSER_LICENSE_KEY";

/**
 * Merge the optional CloakBrowser Pro key into a sandbox env-var dict.
 *
 * Rules:
 * - `base` (the user's Settings → Env vars) ALWAYS wins — an explicitly
 *   set `CLOAKBROWSER_LICENSE_KEY` is never overridden by the stored key.
 * - An empty/whitespace key is ignored (keyless free stealth Chromium —
 *   the default, works with no key at all).
 * - Never mutates `base`; returns a fresh dict.
 */
export function mergeSandboxEnvVars(
  base: Record<string, string> | undefined,
  cloakKey: string | null | undefined,
): Record<string, string> {
  const merged: Record<string, string> = { ...(base ?? {}) };
  const key = (cloakKey ?? "").trim();
  if (key && !merged[CLOAKBROWSER_LICENSE_ENV]) {
    merged[CLOAKBROWSER_LICENSE_ENV] = key;
  }
  return merged;
}
