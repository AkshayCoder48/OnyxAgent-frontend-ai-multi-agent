// AUTO-GENERATED from /Onyx.md — DO NOT EDIT BY HAND.
// Regenerate with: bun run scripts/gen-onyx-md.ts
//
// The TOOL DIGEST — a compact (<8192 bytes) always-injected
// block listing EVERY MODEL-VISIBLE tool by exact name + one-line capability.
// This is the anti-hallucination companion to the full manual (onyx-md.ts /
// the /home/user/Onyx.md sandbox file): models that skip reading Onyx.md still
// know their complete tool surface, and the availability rules make
// "I don't have that tool" claims about registered tools a prompt violation.
//
// UMBRELLA CONSOLIDATION: the surface is 38 tools — 11 action-based
// umbrella tools + 27 standalone keepers. Each umbrella takes ONE
// required `action` argument whose value is the exact granular operation
// name. The granular tools remain REGISTERED + callable (umbrella dispatch,
// legacy calls) but are hidden from the model-visible list. The generator
// maps the granular Onyx.md compendium onto the umbrella surface using the
// UMBRELLAS map inlined in scripts/gen-onyx-md.ts (mirrors
// src/lib/agent/tool-umbrella.ts).
//
// Parity with the live registry's VISIBLE tools (listTools()) is enforced by
// src/lib/agent/onyx-md-digest.test.ts — every visible registry tool must be
// in the digest and vice versa. After adding/removing/renaming a tool:
// update the Onyx.md compendium AND (if the umbrella surface changed) the
// UMBRELLAS map + src/lib/agent/tool-umbrella.ts, then re-run the generator.

/** Must start with this heading — injection sites use it as the idempotency marker. */
export const ONYX_MD_DIGEST = `## TOOL DIGEST — every model-visible tool (38 total)

Ground truth for what you can do. Your ACTIVE TOOL DEFINITIONS are the final word on what is callable THIS turn.

### Umbrella tools — one name, one \`action\` parameter (the action value is the exact operation)
- files [list_folder / read_file / read_file_section / create_file / write_file / edit_file / delete_file / delete_folder / create_folder / move_file / send_file / send_folder / verify_path / create_file_chunk / list_uploaded_files / read_uploaded_file / search_documents / ocr_document] — Everything file-shaped in the workspace (E2B sandbox /home/user) + uploads + OCR. Pass the operation's parameters alongside \`action\`.
- web [web_search / image_search / video_search / web_fetch] — Search and read the web. web_fetch is the DEFAULT reader (try /llms.txt for docs).
- subagents [spawn_subagent / list_subagents / set_subagent_config / query_subagent / poll_subagent / steer_subagent / complete_subagent / cancel_subagent / manage_subagent_chat] — Delegate work to subagents. query_subagent delivers fire-and-forget; poll_subagent checks progress non-blockingly.
- schedule [schedule_agent_task / list_scheduled_tasks / remove_scheduled_task] — Cron-schedule sandbox scripts; output lands in /home/user/cron_output.log.
- integrations [mcp_search_tools / mcp_call_tool / composio_search_tools / composio_connect_platform / composio_execute_tool / composio_upload_file] — External integrations: the user's MCP servers + Composio (250+ platforms). Search FIRST, then call. composio_upload_file stages a workspace/inline file and returns the REAL { name, mimetype, s3key } descriptor for file-taking tools (never fabricate an s3key).
- chats [read_chat / manage_chats] — Recall past conversations; read_chat also inspects a subagent's live reply.
- memory [manage_memory / project_memory] — Persistent facts: user-level (survives chats) and current-project.
- todos [manage_todo / show_todo] — Plan multi-step work. create returns a stable ID like todo_8f42 — quote it later. ALWAYS call show_todo (all: true) right after creating or updating the full list so the user sees the live todo panel.
- media [media_generation / create_chart / preview_image] — Generate media (Pollinations; chargeable generations need explicit two-step confirmation), charts, inline images.
- workspace [security_audit / manage_env_var / push_workspace / git_commit / retrieve_workspace / git_pull / list_snapshots / get_snapshot_details / list_snapshot_files / read_snapshot_file / read_snapshot_files / compare_snapshots / restore_snapshot_files / get_snapshot_manifest / search_snapshots / fuse_snapshots] — Security scan, env vars AND the full snapshot suite: push/commit (MANDATORY SAVE RULE — checkpoint after ANY file work), pull/restore, snapshot search and fusing.
- custom_tools [create_custom_tool / manage_custom_tool] — Build reusable tools: http_webhook or python_snippet.

### Single-purpose tools
- clear_todo — One-shot wipe of the ENTIRE todo list — every todo vanishes from the user's panel with an animation. Takes NO arguments. Use it when the user says "clear the todos", when the plan…
- manage_skill [list / read / create / edit / delete / catalog / search_marketplace / install_from_marketplace] — Skills — list shows ALL (55-skill library + user's); search_marketplace/install_from_marketplace = live SkillsMP directory.
- manage_mcp [list / create / edit / delete / market] — Remote MCP server configs (HTTP/SSE — via mcp_search_tools; sandbox stdio: run its CLI there). market = MCPMarket catalog.
- workflow [create / list / get / edit / delete / run] — Multi-step pipelines where each step is an AI prompt or a tool call.
- analyze_workspace — Workspace-wide analysis — structure, architecture, key files, dependencies. Run FIRST on new tasks; NEVER list_folder "." instead.
- list_skill — List available skills by name (manage_skill's list action).
- local_ocr — Extract text from images/PDFs locally in the sandbox.
- video_to_frames — Extract frames from a video file for inspection.
- video_tools — Video processing utilities (trim, convert, extract audio).
- image_tools — Image processing utilities (resize, convert, filters).
- control_scheduled_task — Create/manage the sandbox's scheduled (cron) tasks.
- run_python — Python 3: data analysis, calculations, file processing, ML. 60s timeout, live streaming output.
- run_terminal — Shell with |, &&, ;, >: git, npm/pip, grep, system queries. 120s timeout, 256 KB cap. Pass background=true to run a command DETACHED (log file, survives app close).
- cloud_toolbox — Cloud environment toolbox (ONE tool, one action): check = inventory the sandbox (OS, runtimes, preinstalled BROWSER ENGINE, utilities present/missing); ensure_tools = idempotently…
- start_web_session — Boot a real headless Chromium (Playwright) inside the sandbox and navigate to a URL — the session other Code tools share. Use http://localhost:PORT to inspect your own previews.
- manage_web_session — Drive an active web session: navigate, click, type, press, screenshot, extract, title, content, eval (run JavaScript in the page), els (interactive-element inventory), console…
- ask_user — When the user says "ask me …", "quiz me" or wants ANY questions (MCQ, survey, checklist), ALWAYS call ask_user and GENERATE the questions yourself — never as plain text. Supply…
- current_datetime — Current UTC date/time in ISO 8601 — whenever time matters.
- skill_intelligence — Progressive skill discovery over the unified registry (master + user + imported REA skills): discover (classify task → ranked candidates → selected), load (selected skills'…
- plan_task — Classify a task BEFORE executing (category, required tools, expected outputs, verification criteria; complex tasks get a step-by-step execution plan + specialist roles) ·…
- visual_intelligence — Screenshot-to-website engine: analyze_reference (computed design facts — palette, layout bands, density, theme — + a spec skeleton you complete BEFORE writing code) · compare…
- analyze_js_bundle — Inspect an authorized bundle in the workspace: inventory, frameworks, source-map detection/parsing, module boundaries, routes, API endpoints, assets, styling, redacted secret…
- workspace_time_machine — Workspace snapshots: create (manual/pre_change/post_change/checkpoint) · list / get / verify (re-hash stored files — only then "verified") · diff (added/modified/deleted/renamed +…
- autonomous_qa — QA engine: plan_checks (which checks APPLY) · record_check (REAL results only — passed/failed/not_tested/blocked/partially_verified + evidence) · bug_report (with reproduction…
- browser_intelligence — Browser inspection: debug_report (console + page errors + failed network, redacted) · performance_report (REAL in-page measurements: timing, CLS, largest assets) · network_report…
- verify_evidence — Evidence-based completion: claim (record a completion claim — starts UNVERIFIED) · verify / verify_file (attach the OBSERVED evidence: exit codes, listings) · report…
- route_tool — Universal capability router: name the capability (web_search, file_write, visual_compare…), pass the arguments — picks the best available tool, falls back on failure, reports…

### Availability rules (anti-hallucination)
- EVERY tool listed above is REAL and CALLABLE. If a tool is in your tool definitions, you HAVE it — NEVER say "I don't have access to that tool" or "I forgot I had those tools" without trying the call first.
- Tool availability is defined ONLY by your active tool definitions this turn — not by your memory, not by this digest alone, not by Onyx.md alone. Dynamic tools (MCP \`mcp_<server>__<tool>\`, custom tools) appear in your definitions when they are active.
- Be honest BOTH ways: never deny a tool you have; never claim or call a tool that is absent from your definitions this turn.
- Detailed usage, execution policies and the full GenUI reference: \`/home/user/Onyx.md\` — read it (the files umbrella's read_file action) when you need more than this digest.`;

/** Every model-visible tool name: the 11 umbrellas + 27 keepers
 * (digest ⇄ registry parity is test-enforced against listTools() — hidden
 * granular tools are excluded by design). */
export const ONYX_MD_DIGEST_TOOLS: readonly string[] = ["files","web","subagents","schedule","integrations","chats","memory","todos","media","workspace","custom_tools","clear_todo","manage_skill","manage_mcp","workflow","analyze_workspace","list_skill","local_ocr","video_to_frames","video_tools","image_tools","control_scheduled_task","run_python","run_terminal","cloud_toolbox","start_web_session","manage_web_session","ask_user","current_datetime","skill_intelligence","plan_task","visual_intelligence","analyze_js_bundle","workspace_time_machine","autonomous_qa","browser_intelligence","verify_evidence","route_tool"];
