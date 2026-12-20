"use client";

import { ChatWorkspace } from "@/components/chat/chat-workspace";

/**
 * OnyxCode — /code tab. The full agent workspace (sidebar, panels, runtime):
 * Code Mode was removed, so this is the SAME agent workspace as /chat (the
 * legacy guard in ChatWorkspace redirects stale "code" conversations) with
 * all agent capabilities (providers, tools, skills, MCP, sub-agents,
 * sandbox); the Database/Preview deep links dock their panels over it.
 */
export default function CodePage() {
  return <ChatWorkspace />;
}
