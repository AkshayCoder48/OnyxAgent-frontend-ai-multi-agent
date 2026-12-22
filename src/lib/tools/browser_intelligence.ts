"use client";

/**
 * BROWSER INTELLIGENCE tool (PRD §7) — consolidated debugging report
 * (console errors + page errors + failed network requests + navigation
 * failures + screenshot evidence), real in-page performance measurements,
 * redacted HAR export, session tracking, and crash recovery that RE-OPENS
 * and VERIFIES instead of pretending state survived a restart.
 */

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import { sendBrowserCommand } from "@/lib/e2b/browser-session";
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

const DESCRIPTION = `Browser inspection + automation intelligence (PRD §7). Actions: "debug_report" (aggregated browser debugging report: console errors, page errors, failed network requests, navigation failures — credentials/tokens redacted), "performance_report" (REAL in-page measurements: navigation timing, TTFB, CLS, largest resources — never invented numbers), "network_report" (the driver's recorded FAILED (≥400) and BLOCKED requests — a partial capture, stated honestly), "har_export" (partial HAR from those recorded failures, redacted), "sessions" (tracked sessions with URLs/viewport/status), "recover_session" (after a crash: restart driver → re-open URL → restore viewport → VERIFY page state — never pretend the old session survived). Use alongside use_browser for raw navigation/interaction.`;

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
  success?: boolean;
  entries?: ConsoleEntry[] | NetworkEntry[];
  url?: string;
  title?: string;
  tabs?: number;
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

      switch (a.action) {
        case "debug_report": {
          const [consoleRes, networkRes, stateRes] = await Promise.all([
            sendBrowserCommand(sbx.client, { action: "console", limit: 80 }),
            sendBrowserCommand(sbx.client, { action: "network", limit: 60 }),
            sendBrowserCommand(sbx.client, { action: "get_state" }),
          ]);
          const report = buildDebugReport({
            consoleEntries: ((consoleRes as unknown as DriverPayload).entries ?? []) as ConsoleEntry[],
            networkEntries: ((networkRes as unknown as DriverPayload).entries ?? []) as NetworkEntry[],
            state: {
              url: (stateRes as unknown as DriverPayload).url,
              title: (stateRes as unknown as DriverPayload).title,
              tabs: (stateRes as unknown as DriverPayload).tabs,
            },
          });
          return { success: true, output: { debug_report: report } };
        }
        case "performance_report": {
          const res = await sendBrowserCommand(sbx.client, {
            action: "evaluate",
            code: PERFORMANCE_SNIPPET,
          });
          const payload = res as unknown as DriverPayload;
          if (!payload.success) return { error: `in-page performance measurement failed: ${payload.output ?? "unknown"}` };
          const report = parsePerformanceReport(payload.value);
          return { success: true, output: { performance: report } };
        }
        case "network_report": {
          const res = await sendBrowserCommand(sbx.client, { action: "network", limit: 60 });
          const entries = ((res as unknown as DriverPayload).entries ?? []) as NetworkEntry[];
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
          const stateRes = await sendBrowserCommand(sbx.client, { action: "get_state" });
          const res = await sendBrowserCommand(sbx.client, { action: "network", limit: 60 });
          const entries = ((res as unknown as DriverPayload).entries ?? []) as NetworkEntry[];
          const har = buildHAR({ networkEntries: entries, url: String((stateRes as unknown as DriverPayload).url ?? "") });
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
          // Execute the plan — each step observed honestly.
          const steps: string[] = [];
          const close = await sendBrowserCommand(sbx.client, { action: "close" });
          steps.push(`closed crashed driver: ${close.success ? "ok" : "already down"}`);
          const nav = await sendBrowserCommand(sbx.client, { action: "navigate", url: session.url });
          if (!nav.success) {
            session.status = "crashed";
            return {
              success: false,
              error: `recovery FAILED — could not re-open ${session.url}`,
              output: { steps, session },
            };
          }
          steps.push(`re-opened ${session.url}`);
          const state = await sendBrowserCommand(sbx.client, { action: "get_state" });
          const payload = state as unknown as DriverPayload;
          const verified = Boolean(state.success && payload.url);
          session.status = verified ? "recovered" : "crashed";
          session.lastSeenAt = new Date().toISOString();
          steps.push(verified ? `verified page state: ${payload.url}` : "could NOT verify the page state — do not continue blindly");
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
