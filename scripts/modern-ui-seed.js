// MODERN TOOL UI — visual seed (run via agent-browser eval).
// Injects ONE conversation whose assistant turn tells the PRD §6 story:
//   thinking → 4 tools → text → 3 tools → text → 1 tool → final text
// so the Modern mode must render THREE Worked sections around TWO normal
// text bubbles (plus the trailing answer), with mixed tool families,
// a failure, and ask_user — everything the visual check needs.
(async () => {
  try {
    window.__MODERN_SEED = { status: "running" };
    const convId = `modernseed_${Date.now()}`;
    const now = Date.now() - 3600_000;
    const iso = (ms) => new Date(now + ms).toISOString();
    const at = (ms) => now + ms;

    const conv = {
      id: convId,
      user_id: null,
      title: "Modern UI — Worked sections story",
      created_at: iso(0),
      updated_at: iso(120_000),
      is_archived: false,
      is_demo: false,
      mode: "agent",
      project_id: null,
      last_message_preview: "All three phases are wired.",
      last_message_at: iso(120_000),
    };

    const toolPart = (i, name, args, result, status, s, e) => ({
      id: `mt_p_${i}`,
      type: "tool",
      toolCall: {
        id: `mt_tc_${i}`,
        name,
        args,
        result,
        status: status || "completed",
        startedAt: at(s),
        endedAt: at(e),
      },
      round: 1,
      roundStartedAt: at(s),
    });

    const parts = [
      // ── Section 1: thinking + 4 consecutive tools (no text between) ──
      {
        id: "mt_p_think1", type: "thinking",
        content: "The user wants a server. No context about which kind — I should look at the workspace first, then decide. Let me list the folder and read the README before asking anything.",
        round: 1, roundStartedAt: at(1000), reasoningEndedAt: at(5000),
      },
      toolPart(1, "list_folder", { path: "projects" }, { output: "server-ideas/\nnotes.md\nREADME.md" }, "completed", 5000, 5400),
      toolPart(2, "read_file", { path: "README.md" }, { output: "# Projects\nStatic file server scaffold lives here." }, "completed", 5400, 5450),
      toolPart(3, "run_terminal", { command: "node --version && npm ls --depth=0" }, { ok: true, exit_code: 0, stdout: "v20.11.0\nexpress@4.19.2" }, "completed", 5500, 9700),
      toolPart(4, "run_python", { code: "import platform; print(platform.python_version())" }, { ok: false, exit_code: 1, stderr: "ModuleNotFoundError: No module named 'platform'" }, "error", 9700, 10200),
      // ── Normal assistant text — ends section 1 ──
      { id: "mt_p_txt1", type: "text", content: "I explored the workspace and found the scaffold. The environment check mostly passed — Node 20 with Express is available, but the Python probe failed, so I'll build the static file server on Node.", round: 1 },
      // ── Section 2: 3 consecutive tools ──
      {
        id: "mt_p_think2", type: "reasoning",
        content: "Create server.js with a catch-all static handler, install nothing new (express is present), then run it on a test port and verify with curl.",
        round: 2, roundStartedAt: at(11_000), reasoningEndedAt: at(14_000),
      },
      toolPart(5, "create_file", { path: "server.js", content: "const express=require('express');const app=express();app.use(express.static('public'));app.listen(3000);" }, { output: "File created successfully" }, "completed", 14_000, 14_400),
      toolPart(6, "run_terminal", { command: "chmod +x server.js && node server.js & sleep 1 && curl -s -o /dev/null -w '%{http_code}' http://localhost:3000" }, { ok: true, exit_code: 0, stdout: "200" }, "completed", 14_500, 22_000),
      toolPart(7, "web_search", { query: "express static caching best practices" }, { output: JSON.stringify({ results: [{ title: "Serving static files in Express", url: "https://expressjs.com/en/starter/static-files.html", snippet: "To serve static files use the built-in express.static middleware." }] }) }, "completed", 22_000, 25_500),
      // ── Normal assistant text — ends section 2 ──
      { id: "mt_p_txt2", type: "text", content: "The server is running and answers with HTTP 200. I also checked the official docs for caching practices so the configuration follows the recommended shape.", round: 2 },
      // ── Section 3: one more tool, then the final answer ──
      toolPart(8, "git_commit", { message: "feat: static file server on express" }, { output: "[main 3f2a1b] feat: static file server on express" }, "completed", 26_000, 27_800),
      { id: "mt_p_txt3", type: "text", content: "All three phases are wired: the workspace was explored, the static file server is live on port 3000 (verified with a real request), and the work is committed. The Python probe failed early on, but nothing depended on it — the whole path runs on Node.", round: 3 },
    ];

    const userMsg = {
      id: `mu_${convId}`, conversation_id: convId, role: "user",
      content: "Make me a static file server and verify it works end to end",
      created_at: iso(0), model_name: null, tokens_used: null,
      tool_calls: [], files: [], thinking: null, reasoning: null, parts: null, generation: null,
    };
    const assistantMsg = {
      id: `ma_${convId}`, conversation_id: convId, role: "assistant",
      content: "All three phases are wired: the workspace was explored, the static file server is live on port 3000 (verified with a real request), and the work is committed. The Python probe failed early on, but nothing depended on it — the whole path runs on Node.",
      created_at: iso(28_000), model_name: "zgo/glm-5.3", tokens_used: 4200,
      tool_calls: [], files: [], thinking: null, reasoning: null,
      parts,
      generation: { durationMs: 27_800, model: "zgo/glm-5.3" },
    };

    const openDb = () => new Promise((res, rej) => {
      const r = indexedDB.open("agent-chat-app");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const db = await openDb();
    const tx = db.transaction(["users", "conversations", "messages", "tool_calls"], "readwrite");
    const reqAll = tx.objectStore("users").getAll();
    await new Promise((res, rej) => { reqAll.onsuccess = () => res(); reqAll.onerror = () => rej(reqAll.error); });
    const users = reqAll.result || [];
    const userId = users[0]?.id ?? "default-user";
    conv.user_id = userId;
    assistantMsg.user_id = userId;
    tx.objectStore("conversations").put(conv);
    const msgStore = tx.objectStore("messages");
    const tcStore = tx.objectStore("tool_calls");
    msgStore.put(userMsg);
    msgStore.put(assistantMsg);
    let tcIdx = 0;
    for (const p of parts) {
      if (p.type === "tool" && p.toolCall) {
        tcStore.put({
          id: `mtr_${tcIdx}`, message_id: assistantMsg.id, tool_call_id: p.toolCall.id,
          tool_name: p.toolCall.name, args: p.toolCall.args, result: p.toolCall.result,
          status: p.toolCall.status, started_at: iso(p.toolCall.startedAt - now),
          completed_at: iso(p.toolCall.endedAt - now),
          duration_ms: p.toolCall.endedAt - p.toolCall.startedAt,
        });
        tcIdx++;
      }
    }
    await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
    db.close();
    window.__MODERN_SEED = { status: "done", convId, userId, sections: 3 };
    return window.__MODERN_SEED;
  } catch (e) {
    window.__MODERN_SEED = { status: "error", error: String(e) };
    return window.__MODERN_SEED;
  }
})()
