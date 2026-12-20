<div align="center">

<img src="screenshots/logo.svg" alt="OnyxAgent" width="300">

### Frontend-Only AI Multi-Agent Chat Application

A fully client-side AI assistant with 50+ tools, multi-agent orchestration, real-time letter-by-letter streaming, sandboxed code execution, generative tool UI, and an adaptive glassmorphic UI — no backend database: conversations, files and keys persist in your browser, and every AI call is BYOK.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FAkshayCoder48%2FOnyxAgent-frontend-ai-multi-agent&env=E2B_API_KEY%2CE2B_TEMPLATE_ID%2CDATABASE_URL%2CAPP_URL%2CNEXT_PUBLIC_APP_URL%2CTAVILY_API_KEY%2CDDG_PROXY_BASE%2CDDG_RELAY_TOKEN%2CDDG_FORWARD_CLIENT_IP%3Dtrue%2CTRIGGER_CLOUD_KEY%2CTRIGGER_CLOUD_TASK_SLUG%2CTRIGGER_CLOUD_API_URL%2CTASKS_CLOUD_MASTER_KEY%2CTRIGGER_PROJECT_REF%2CTRIGGER_ACCESS_TOKEN&envDescription=All%20optional%20%E2%80%94%20OnyxAgent%20is%20BYOK-first%20%28add%20keys%20later%20in%20Settings%29.%20Pair%20DDG_PROXY_BASE%20with%20DDG_RELAY_TOKEN%20after%20running%20scripts%2Fddg-relay.mjs%20on%20any%20non-Vercel%20box%3B%20see%20DEPLOY.md.&envLink=https%3A%2F%2Fgithub.com%2FAkshayCoder48%2FOnyxAgent-frontend-ai-multi-agent%2Fblob%2Fmain%2FDEPLOY.md&project-name=onyxagent&repository-name=onyxagent&demo-title=OnyxAgent&demo-description=Frontend-only%20AI%20multi-agent%20chat%20%E2%80%94%2050%2B%20tools%2C%20subagent%20orchestration%2C%20streaming%2C%20sandboxed%20execution%2C%20BYOK.&demo-url=https%3A%2F%2Fonyx-agent-frontend-ai-multi-agent-wine.vercel.app&demo-image=https%3A%2F%2Fraw.githubusercontent.com%2FAkshayCoder48%2FOnyxAgent-frontend-ai-multi-agent%2Fmain%2Fscreenshots%2Freadme%2Fchat-empty.png)

[![Live Demo](https://img.shields.io/badge/Live_Demo-wine-000000?style=for-the-badge&logo=vercel)](https://onyx-agent-frontend-ai-multi-agent-wine.vercel.app)
[![Framework](https://img.shields.io/badge/Next.js-16-000000?style=for-the-badge&logo=next.js)](https://nextjs.org)
[![Language](https://img.shields.io/badge/TypeScript-5-3178C6?style=for-the-badge&logo=typescript)](https://typescriptlang.org)
[![Styling](https://img.shields.io/badge/Tailwind-CSS4-06B6D4?style=for-the-badge&logo=tailwindcss)](https://tailwindcss.com)
[![Icons](https://img.shields.io/badge/Icons-Tabler-316FF5?style=for-the-badge&logo=tabler)](https://tabler.io/icons)

</div>

---

## 📸 Screenshots — Every Area & Tab

### Chat (desktop & mobile)

| Chat — welcome & suggestion cards | Chat — mobile |
| :---: | :---: |
| ![Chat](screenshots/readme/chat-empty.png) | ![Chat mobile](screenshots/readme/chat-mobile.png) |

| Slash command palette (`/`) | Hidden chats management (`/hiddens`) |
| :---: | :---: |
| ![Slash palette](screenshots/readme/slash-palette.png) | ![Hidden chats](screenshots/readme/hiddens.png) |

### Settings — every tab

| Config — AI providers & models | Appearance — canvas, glow & theme |
| :---: | :---: |
| ![Config](screenshots/readme/settings-config.png) | ![Appearance](screenshots/readme/settings-appearance.png) |

| API keys (BYOK) | Pollinations — free image models |
| :---: | :---: |
| ![API keys](screenshots/readme/settings-api-keys.png) | ![Pollinations](screenshots/readme/settings-pollinations.png) |

| Skills library | Custom tools (webhook & Python) |
| :---: | :---: |
| ![Skills](screenshots/readme/settings-skills.png) | ![Tools](screenshots/readme/settings-tools.png) |

| Sandbox environment variables | Composio integrations |
| :---: | :---: |
| ![Env](screenshots/readme/settings-env.png) | ![Integrations](screenshots/readme/settings-integrations.png) |

| Slash commands manager | 
| :---: |
| ![Slash commands](screenshots/readme/settings-slash-commands.png) |

### Other areas

| Onboarding | Knowledge Base (RAG collections) | Pricing |
| :---: | :---: | :---: |
| ![Onboarding](screenshots/readme/onboarding.png) | ![Knowledge Base](screenshots/readme/knowledge-base.png) | ![Pricing](screenshots/readme/pricing.png) |

---

## ✨ All Features

### 🤖 Multi-Agent Orchestration
- **AI-controlled subagent spawning** — the main AI acts as an orchestrator, creating specialized subagents (Researcher, Coder, Analyst, …) for complex tasks
- **Subagent side-chats** — the orchestrator opens fire-and-forget chats with any subagent (`manage_subagent_chat`); each reply streams inside the subagent's own session and lands in the main chat as a tool card
- **Live subagent output** — read a subagent's partial, still-streaming reply at any time (`poll_subagent`); results render as collapsible tool cards in the main timeline
- **Custom tools** — the AI can create custom tools for subagents (meme generator, sentiment analyzer, …)
- **Shared sandbox** — all subagents share the same file system + tools as the main agent
- **Background executions** — runs survive navigation and page reloads; executions continue server-side (E2B) and stream back on return

### 💬 Chat Experience
- **Letter-by-letter streaming** — a buffered character reveal engine (~100 ms/char, adaptive catch-up) instead of chunky paragraph dumps
- **Unified process flow** — every message (live or settled) renders the same compact chronological trace: collapsible thinking bars, grouped tool runs with real names ("Fetched 2 Pages · Created 3 Files") and expandable per-tool detail cards
- **Worked summary bar** — "Worked 2m 14s · 5 actions" collapses the whole process, keeping only the answer visible
- **Full markdown rendering** — tables, task lists, code blocks with syntax highlighting, images, footnotes, `kbd`, definition lists, math (KaTeX)
- **Glass markdown kit** — link-preview cards, numbered citation cards, key-value grids, glass tables and hairline rules on the AI's output — plus raw numbered result lists (the "1. domain / date · description / URL" echo format) automatically rewritten as the same citation cards
- **Thinking & reasoning bars** — live shimmer while reasoning, honest "Thought for Ns" durations
- **Word/letter fade streaming** — revealed text renders at full ink with the pacing as the motion
- **Quote replies** — select any assistant text → quote it into the composer
- **Message actions** — copy, rate, regenerate, edit user messages, delete-from-here
- **Temporary chats** — ephemeral conversations with a discard guard while executions run

### 🧰 Generative Tool UI (visible on expand)
Every completed tool call renders a rich content card inside its expanded row — ONE centralized resolver for both Simple and Technical display modes:
- **Web search** → the website-results rectangle (swipeable LinkPreview card row with favicons)
- **Image search** → swipeable image carousel with dimensions, sources and dots
- **Video search** → video cards with thumbnails, durations, channels and view counts
- **Chart** → interactive Recharts visualizations (bar, line, pie, area, scatter, radar …)
- **Image generation / preview / inspection** → inline images with captions
- **File delivery** (`send_file` / `send_folder`) → download cards with sizes
- **Edit diff** → CodeDiff find/replace presentation
- **Web fetch** → page summary cards (host, title, excerpt)
- **OCR** (`ocr_document`, `local_ocr`) → extracted-text reading cards with per-image blocks
- **Database / workspace sync (GitHub-style)** → structured status cards
- **Shape-driven fallback** — any tool returning a search-family envelope gets the matching card automatically, even renamed or custom-wrapped tools; a **plain-text** result in the raw echo format (numbered domain/description/URL lines) parses too — video-host lists become the clickable video cards, image lists the carousel
- **Card-only expansion** — a tool with a formatted card never repeats the raw JSON/blob beneath it: the expanded event shows the card alone; the raw view renders only for tools without a card (Technical mode keeps a `</>` raw toggle)

### 🗂️ Todo Lifecycle & Work Reports
- **AI-managed todos** — the agent creates, updates and completes todos with a live checklist panel in the chat
- **Smooth removal** — completed todos animate out of the active UI (no abrupt disappearance)
- **Structured work reports** — Objective / Progress / Completed / Tools used / Findings / Remaining / Final status, keyed to the chat, editable by the agent, persisted across refreshes

### 🛠️ 50+ Built-in Tools

| Category | Tools |
|----------|-------|
| **Code Execution** | `run_python`, `run_terminal` (E2B sandbox, live stdout/stderr streaming) |
| **Files** | `create_file`, `write_file`, `read_file`, `read_file_section`, `edit_file`, `delete_file`, `list_folder`, `create_folder`, `delete_folder`, `move_file`, `verify_path`, `create_file_chunk`, `send_file`, `send_folder` |
| **Web & Search** | `web_search`, `image_search`, `video_search`, `web_fetch` |
| **Subagents** | `spawn_subagent`, `query_subagent`, `list_subagents`, `steer_subagent`, `poll_subagent`, `complete_subagent`, `cancel_subagent`, `manage_subagent_chat`, `create_custom_tool` |
| **Visualization** | `create_chart`, `preview_image` |
| **Media** | `media_generation`, `generate_image`, `inspect_image`, `ocr_document` |
| **Memory & Knowledge** | `manage_memory`, `project_memory`, `search_documents` (RAG) |
| **Todos** | `manage_todo`, `show_todo`, `clear_todo` |
| **Workspace & Versioning** | `analyze_workspace`, `security_audit`, `push_workspace`, `retrieve_workspace`, `git_commit`, `git_pull` (GitHub-style semantics) |
| **Scheduling** | `schedule_agent_task`, `list_scheduled_tasks`, `control_scheduled_task`, `remove_scheduled_task` |
| **Integrations** | `mcp_search_tools`, `mcp_call_tool`, `composio_search_tools`, `composio_connect_platform`, `composio_execute_tool`, `composio_upload_file` |
| **Chats** | `read_chat`, `manage_chats` (hide/unhide via `/hide`) |
| **Utilities** | `current_datetime`, `ask_user`, `workflow`, `manage_env_var`, `start_web_session`, `manage_web_session`, skill tools |

### 🎨 Adaptive Glass Appearance
- **Custom canvas backgrounds** — every glass surface (fills, borders, shadows, scrims) re-derives from the chosen canvas: dark, light, warm, cool or vivid — no broken contrast, ever
- **Glow accent picker** — the glow color IS the brand color; buttons, rings and charts retint instantly
- **Typography scale** — adjustable font size, persisted
- **Tabler Icons** on all regular UI surfaces (hand-drawn premium SVG set reserved for tool calls)
- **50+ motion details** — staggered entrances, motion-blur reveals, ripple taps, glow pulses, morphing status glyphs — all `prefers-reduced-motion` safe
- **Streaming cursor choices** — off / caret / custom SVG (Settings → Appearance)

### 🔐 Privacy & Security
- **Vault-encrypted local auth** — AES-GCM 256 + PBKDF2 via Web Crypto; no server account required
- **Hidden chats** — `/hide` a conversation; manage on the Hidden page — no direct one-click hide button
- **Private keyboard mode** for sensitive typing
- **Redacted execution telemetry** — the dev diagnostics pill shows lifecycle/sandbox/latency only, never secrets
- **Sandboxed execution** — code runs in E2B, never in the page

### 📁 Files & Knowledge
- **OPFS storage** — files stored in the browser's Origin Private File System (binary-safe Blob I/O)
- **File sidebar** — browse, upload, preview (images, PDFs, code), rename, delete
- **Workspace sync** — files sync to the E2B sandbox before code execution; snapshots with checksums and empty-folder support
- **Knowledge Base** — RAG collections with upload + semantic search (`search_documents`)

### 🧩 Extensibility
- **Skills** — install from the SkillsMP marketplace or upload custom `.zip` / `.md` skills
- **MCP servers** — connect to Model Context Protocol servers and call their tools from chat
- **Composio integrations** — connect 250+ platforms (GitHub, Slack, …) with real app logos on tool cards
- **Custom tools** — HTTP webhook or Python-snippet tools the AI can call
- **Custom slash commands** — build your own `/` shortcuts
- **Environment variables** — inject secrets into sandbox + tool calls

### 📱 Platform
- **PWA-ready responsive layout** — desktop three-column workspace, mobile drawers + tab bar
- **i18n** — locale-aware routing
- **OnyxAgent CLI** — the full runtime in your terminal (see below)

---

## 🚀 Setup Guide

### 1. Prerequisites
- **Node.js 20+** (or **Bun 1.1+**) and npm/bun
- An **OpenAI-compatible API key** from any provider (OpenAI, OpenRouter, Groq, Together, local Ollama/LM Studio, …) — added in-app, not in files
- Optional: an **E2B API key** for sandboxed Python/terminal execution

### 2. Clone & install
```bash
git clone https://github.com/AkshayCoder48/OnyxAgent-frontend-ai-multi-agent.git
cd OnyxAgent-frontend-ai-multi-agent
bun install        # or: npm install
```

### 3. Run the dev server
```bash
bun run dev        # or: npm run dev
# → http://localhost:3000
```
No `.env` required — OnyxAgent is **BYOK-first**: open the app, sign in locally (or continue as guest), then add keys in **Settings**.

### 4. First-run configuration (in-app, 2 minutes)
1. **Settings → Config** — add your AI provider (base URL + API key + model IDs). Pollinations free image models are preconfigured.
2. **Settings → API Keys** — optionally add your E2B sandbox key (enables `run_python`, `run_terminal`, sandboxed searches).
3. **Settings → Appearance** — pick your canvas background, glow accent and streaming cursor.
4. **Settings → Skills / Tools / Integrations** — install skills, connect MCP servers or Composio platforms.
5. Return to **Chat**, pick a suggestion card or type `/` for the command palette — done.

### 5. Production build
```bash
bun run build      # or: npm run build
bun run start      # or: npm start
```

### 6. Run the tests
```bash
bunx vitest run    # or: npx vitest run
```

---

## ▲ Deploy to Vercel (one click)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FAkshayCoder48%2FOnyxAgent-frontend-ai-multi-agent&env=E2B_API_KEY%2CE2B_TEMPLATE_ID%2CDATABASE_URL%2CAPP_URL%2CNEXT_PUBLIC_APP_URL%2CTAVILY_API_KEY%2CDDG_PROXY_BASE%2CDDG_RELAY_TOKEN%2CDDG_FORWARD_CLIENT_IP%3Dtrue%2CTRIGGER_CLOUD_KEY%2CTRIGGER_CLOUD_TASK_SLUG%2CTRIGGER_CLOUD_API_URL%2CTASKS_CLOUD_MASTER_KEY%2CTRIGGER_PROJECT_REF%2CTRIGGER_ACCESS_TOKEN&envDescription=All%20optional%20%E2%80%94%20OnyxAgent%20is%20BYOK-first%20%28add%20keys%20later%20in%20Settings%29.%20Pair%20DDG_PROXY_BASE%20with%20DDG_RELAY_TOKEN%20after%20running%20scripts%2Fddg-relay.mjs%20on%20any%20non-Vercel%20box%3B%20see%20DEPLOY.md.&envLink=https%3A%2F%2Fgithub.com%2FAkshayCoder48%2FOnyxAgent-frontend-ai-multi-agent%2Fblob%2Fmain%2FDEPLOY.md&project-name=onyxagent&repository-name=onyxagent&demo-title=OnyxAgent&demo-description=Frontend-only%20AI%20multi-agent%20chat%20%E2%80%94%2050%2B%20tools%2C%20subagent%20orchestration%2C%20streaming%2C%20sandboxed%20execution%2C%20BYOK.&demo-url=https%3A%2F%2Fonyx-agent-frontend-ai-multi-agent-wine.vercel.app&demo-image=https%3A%2F%2Fraw.githubusercontent.com%2FAkshayCoder48%2FOnyxAgent-frontend-ai-multi-agent%2Fmain%2Fscreenshots%2Freadme%2Fchat-empty.png)

The button clones the repo into your GitHub, creates the Vercel project, and prompts for **every** environment variable — all optional (BYOK-first). `E2B_API_KEY` (or each user's own sandbox key in Settings) runs DuckDuckGo image/video search **inside the acquired E2B sandbox**; the rest covers sandboxes, background tasks and fallbacks.

Prefer the CLI?
```bash
npm i -g vercel
vercel        # link the project
vercel --prod # ship it
```
Full walkthrough, env table and the DDG relay setup: **[DEPLOY.md](DEPLOY.md)**.

---

## 🛠️ Tech Stack

| Layer | Technology |
|-------|-----------|
| **Framework** | Next.js 16 (App Router, Turbopack) |
| **Language** | TypeScript 5 (strict mode) |
| **Styling** | Tailwind CSS 4 + shadcn/ui (New York) + adaptive glass tokens |
| **Icons** | Tabler Icons (UI) + premium hand-drawn SVG set (tool calls) |
| **State** | Zustand (client) + TanStack Query (server) |
| **Database** | Dexie (IndexedDB) — backendless |
| **File Storage** | OPFS (Origin Private File System) |
| **Code Sandbox** | E2B (via server-side API route) |
| **AI** | Any OpenAI-compatible provider (BYOK) |
| **Auth** | Client-side (vault-encrypted, no server) |
| **Crypto** | AES-GCM 256 + PBKDF2 (Web Crypto API) |
| **Charts** | Recharts |
| **Tests** | Vitest + Testing Library |

---

## 🏗️ Architecture

```
┌─────────────────────────────────────────────────┐
│                  Browser (Client)                 │
│                                                   │
│  ┌──────────┐  ┌──────────┐  ┌────────────────┐ │
│  │ React UI │  │ Zustand  │  │  TanStack Query│ │
│  │ (Chat,   │  │ (Auth,   │  │  (Conversations│ │
│  │ Settings,│  │  Chat,   │  │   , Settings)  │ │
│  │ Sidebar) │  │  Subagent│  │                │ │
│  │          │  │  Stores) │  │                │ │
│  └────┬─────┘  └────┬─────┘  └───────┬────────┘ │
│       │              │                │           │
│  ┌────▼──────────────▼────────────────▼────────┐ │
│  │              Dexie (IndexedDB)               │ │
│  │  Users · Conversations · Messages · Files   │ │
│  │  Providers · Settings · Skills · MCPs       │ │
│  └───────────────────────┬─────────────────────┘ │
│                          │                        │
│  ┌───────────────────────▼─────────────────────┐ │
│  │              OPFS (File Storage)             │ │
│  │  users/<id>/workspace/  (files)             │ │
│  │  users/<id>/files/     (chat attachments)   │ │
│  │  users/<id>/skills/    (installed skills)   │ │
│  └───────────────────────┬─────────────────────┘ │
│                          │                        │
│  ┌───────────────────────▼─────────────────────┐ │
│  │         E2B Sandbox (via /api/sandbox)       │ │
│  │  Python execution · Terminal · File I/O     │ │
│  └─────────────────────────────────────────────┘ │
│                                                   │
│  ┌─────────────────────────────────────────────┐ │
│  │    AI Provider (OpenAI-compatible API)       │ │
│  │  Streaming SSE · Tool calling · Vision       │ │
│  └─────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────┘
```

---

## 💻 OnyxAgent CLI

A first-class command-line interface that brings OnyxAgent's AI runtime to the terminal.

### Installation

```bash
# From the repository
bun install
bun run cli -- --help

# Or build the CLI
bun run build:cli
./cli/dist/index.js --help
```

### Quick Start

```bash
# Initialize a workspace
onyx init ./my-project --executor local

# Interactive setup (configure provider + model + key)
onyx setup

# Run diagnostics
onyx doctor

# Start interactive REPL
onyx

# Non-interactive chat
onyx chat "Explain this codebase" --json

# Execute commands
onyx exec "ls -la"
onyx python --file script.py
```

### Command Reference

```text
onyx                    Start interactive REPL
onyx init [dir]         Initialize workspace (--executor local|e2b)
onyx setup              Interactive first-run setup
onyx doctor             Run diagnostics
onyx status             Show current status
onyx chat [prompt]      Send a prompt (--json, --jsonl, --prompt-file)
onyx exec <command>     Execute shell command in workspace
onyx python [code]     Execute Python code (--file path)

onyx provider list|add|use|remove|test|models
onyx key list|set|remove|test
onyx config show|get|set|reset|export
onyx files list|read|write|delete|search
onyx workspace list|switch
onyx executor get|use
onyx tool list
onyx data export|reset
```

### Security Model

- **Local executor**: All file operations are confined to the authorized workspace root. Path traversal, symlink escapes, and absolute paths outside the root are rejected.
- **Secret vault**: API keys are encrypted with AES-256-GCM. Secrets never appear in config output, logs, or exports.
- **Permissions**: Workspace initialization requires explicit confirmation. New directories need `--yes` for non-interactive use.
- **Config files**: Restrictive permissions (0600 for secrets, 0700 for state directories).

### Cross-Platform

- **Linux**: XDG Base Directory Specification (`~/.config/onyxagent`, `~/.local/state/onyxagent`)
- **macOS**: Application Support / Caches paths
- **Windows**: `%APPDATA%\OnyxAgent` and `%LOCALAPPDATA%\OnyxAgent`

---

## 📜 License

MIT — free to use, modify, and distribute.

---

<div align="center">

**[Live Demo](https://onyx-agent-frontend-ai-multi-agent-wine.vercel.app)** · **[Deploy Your Own](DEPLOY.md)** · **[GitHub](https://github.com/AkshayCoder48/OnyxAgent-frontend-ai-multi-agent)**

Built with ❤️ using Next.js, Tailwind CSS, and Zustand

</div>
