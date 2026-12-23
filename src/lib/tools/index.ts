"use client";

/**
 * Tool index — side-effect imports that register every tool with the
 * central registry. Imported once at app boot (e.g. from the chat
 * container's `useEffect`) so the agent runtime sees the full toolset.
 *
 * Split into its own file so `registry.ts` (which the tool files import
 * `registerTool` from) doesn't form a circular dependency with them.
 *
 * ORDER MATTERS at the tail:
 *   - "./consolidated" registers the UMBRELLA tools and hides the granular
 *     tools they absorb — it MUST come after every granular registration
 *     above so the umbrellas can dispatch to them.
 *
 * TOOL CONSOLIDATION (2026-12-23): the redundant standalone intelligence
 * tools (workspace_time_machine, visual_intelligence, skill_intelligence,
 * browser_intelligence, analyze_js_bundle, autonomous_qa, verify_evidence,
 * video_to_frames, cloud_toolbox, manage_mcp, workflow, the scheduled-task
 * tools, start/manage_web_session, local_ocr, video_tools, image_tools,
 * route_tool, plan_task and clear_todo) are REMOVED — the agent performs
 * those operations directly through run_terminal / run_python and the
 * remaining file/web/snapshot/skill infrastructure. Do not re-import them.
 *
 * NOTE: MCP tools are registered per-turn by `loadMCPTools()` (called from
 * `runtime.ts` before each agent turn) — they're NOT side-effect-imported
 * here because the set of active MCP servers is user-specific. Their
 * meta-tools (mcp_search_tools / mcp_call_tool) are hidden by name under
 * the `integrations` umbrella regardless of when they register.
 */

import "./datetime";
import "./chart";
import "./ask_user";
import "./e2b_files";
import "./e2b_exec";
import "./e2b_rag";
import "./file_writer";
import "./local_chats";
import "./todos";
import "./dynamic_tools";
import "./mcp_tools";
import "./env_vars";
import "./skill_tools";
import "./search";
import "./web_fetch";
import "./security_audit";
import "./memory";
import "./project_memory";
import "./subagents";
import "./chat_inspect";
import "./workspace_analysis";
import "./workspace_sync";
import "./image_preview";
import "./ocr";
import "./composio_tools";
import "./uploaded_files";
import "./media_generation";
import "./workspace_sync";
import "./consolidated";

export {};
