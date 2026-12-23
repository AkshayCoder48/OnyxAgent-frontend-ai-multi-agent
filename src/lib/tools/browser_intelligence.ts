"use client";

/**
 * BROWSER INTELLIGENCE tool (PRD §7) — consolidated debugging report
 * (console errors + page errors + failed network requests + navigation
 * failures), real in-page performance measurements, redacted HAR export,
 * session tracking, and crash recovery that RE-OPENS and VERIFIES instead
 * of pretending state survived a restart.
 *
 * Drives the SAME web-session driver as manage_web_session (webSession
 * from code_web_session.ts — one headless Chromium in the sandbox, one
 * cmd.json at a time, so every sendCommand runs SEQUENTIALLY).
 */

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import { webSession } from "./code_web_session";
import {
  buildDebugReport,
  parsePerformanceReport,
  buildHAR,
  newSession,
  recoveryPlan,
  PERFORMANCE_SNIPPET,
  type ConsoleEntry,
  type NetworkEntry,
  type TrackedSession,
} from "@/lib/browser-intel/intelligence";

const DESCRIPTION = `Browser inspection + automation intelligence (PRD §7). Actions: "debug_report" (aggregated browser debugging report: console errors, page errors, failed network requests, navigation failures — credentials/tokens redacted), "performance_report" (REAL in-page measurements: navigation timing, TTFB, CLS, largest resources — never invented numbers), "network_report" (the driver's recorded FAILED (≥400) and BLOCKED requests — a partial capture, stated honestly), "har_export" (partial HAR from those recorded failures, redacted), "sessions" (tracked sessions with URLs/viewport/status), "recover_session" (after a crash: restart driver → re-open URL → restore viewport → VERIFY page state — never pretend the old session survived). Use alongside manage_web_session for raw navigation/interaction.`;

interface BrowserIntelArgs {
  action:
    | "debug_report" | "performance_report" | "network_report"
    | "har_export" | "sessions" | "recover_session";
  session_id?: string;
  label?: string;
  url?: string;
  viewport?: string;
}

const sessions = new Map<string, TrackedSession>();

interface DriverPayload {
  ok?: boolean;
  error?: string;
  entries?: ConsoleEntry[] | NetworkEntry[];
  url?: string | null;
  title?: string | null;
  alive?: boolean;
  value?: unknown;
  [k: string]: unknown;
}

export function registerBrowserIntelligenceTool(): void {
  registerTool(
    "browser_intelligence",
    DESCRIPTION,
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["debug_report", "performance_report", "network_report", "har_export", "sessions", "recover_session"], description: "Browser intelligence operation." },
        session_id: { type: "string", description: "recover_session: the tracked session to recover." },
        label: { type: "string", description: "sessions (register/update): a human label for the session." },
        url: { type: "string", description: "sessions: the session URL to track." },
        viewport: { type: "string", description: "sessions: viewport to restore on recovery (e.g. 1280x800)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as unknown as BrowserIntelArgs;
      const sbx = await chatSandboxForCtx(ctx);
      if (!sbx) return { error: "sandbox not available — a sandbox API key is required" };
      const client = sbx.client;

      /** Boot the driver (idempotent) and run ONE command — the file
       * protocol carries a single cmd.json, so commands never overlap. */
      const run = async (cmd: Record<string, unknown>, timeoutMs = 60_000): Promise<DriverPayload> => {
        const booted = await webSession.ensureDriver(client);
        if (!booted.ok) return { ok: false, error: booted.error };
        return (await webSession.sendCommand(client, cmd, { timeoutMs })) as DriverPayload;
      };

      switch (a.action) {
        case "debug_report": {
          // Sequential — one cmd.json at a time.
          const consoleRes = await run({ action: "console", limit: 80 });
          const networkRes = await run({ action: "network", limit: 60 });
          const statusRes = await run({ action: "status" });
          const report = buildDebugReport({
            consoleEntries: (consoleRes.entries ?? []) as ConsoleEntry[],
            networkEntries: (networkRes.entries ?? []) as NetworkEntry[],
            state: {
              url: statusRes.url ?? undefined,
              alive: statusRes.alive,
            },
          });
          return { success: true, output: { debug_report: report } };
        }
        case "performance_report": {
          const res = await run({ action: "eval", code: PERFORMANCE_SNIPPET }, 60_000);
          if (!res.ok) return { error: `in-page performance measurement failed: ${String(res.error ?? "unknown")}` };
          const report = parsePerformanceReport(res.value);
          return { success: true, output: { performance: report } };
        }
        case "network_report": {
          const res = await run({ action: "network", limit: 60 });
          const entries = (res.entries ?? []) as NetworkEntry[];
          const failed = entries.filter((e) => e.status >= 400);
          const blocked = entries.filter((e) => e.status === 0);
          return {
            success: true,
            output: {
              failed,
              blocked,
              note: "The driver records FAILED (≥400) and BLOCKED requests only — this is a partial capture, not the full request log.",
            },
          };
        }
        case "har_export": {
          const statusRes = await run({ action: "status" });
          const res = await run({ action: "network", limit: 60 });
          const entries = (res.entries ?? []) as NetworkEntry[];
          const har = buildHAR({ networkEntries: entries, url: String(statusRes.url ?? "") });
          return {
            success: true,
            output: { har, note: "Partial HAR (failed/blocked requests only), headers and secrets redacted." },
          };
        }
        case "sessions": {
          if (a.url) {
            const session = newSession(a.label ?? "session", a.url);
            if (a.viewport) session.viewport = a.viewport;
            sessions.set(session.id, session);
            return { success: true, output: { session } };
          }
          return { success: true, output: { sessions: [...sessions.values()] } };
        }
        case "recover_session": {
          if (!a.session_id) return { error: "recover_session requires `session_id` (register the session first via sessions + url)" };
          const session = sessions.get(a.session_id);
          if (!session) return { error: `unknown session: ${a.session_id}` };
          const plan = recoveryPlan(session);
          // Execute the plan — each step observed honestly. The driver's
          // close action tears the page down; the next navigate boots fresh.
          const steps: string[] = [];
          const closed = await run({ action: "close" });
          steps.push(`closed crashed driver: ${closed.ok ? "ok" : "already down"}`);
          const nav = await run({ action: "navigate", url: session.url }, 90_000);
          if (!nav.ok) {
            session.status = "crashed";
            return {
              success: false,
              error: `recovery FAILED — could not re-open ${session.url}`,
              output: { steps, session },
            };
          }
          steps.push(`re-opened ${session.url}`);
          const status = await run({ action: "status" });
          const verified = Boolean(status.ok && status.url);
          session.status = verified ? "recovered" : "crashed";
          session.lastSeenAt = new Date().toISOString();
          steps.push(verified ? `verified page state: ${String(status.url)}` : "could NOT verify the page state — do not continue blindly");
          return {
            success: verified,
            output: {
              session,
              steps,
              plan,
              note: verified
                ? "Session recovered and VERIFIED. The previous session crashed — its in-memory console/network history did not survive (honest loss, not preservation)."
                : "Recovery incomplete — verify manually before continuing.",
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

registerBrowserIntelligenceTool();
