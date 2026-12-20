// PERF EXPERIMENT — in-page seeding (run via agent-browser eval).
// Seeds ONE synthetic conversation with __N__ messages into the app's REAL
// Dexie database (raw IndexedDB — same store "agent-chat-app", same row
// shapes conversationService.addMessage writes), so the app's genuine
// hydration path (sidebar click → load conversation → render) is exercised.
// Sets window.__PERF_SEED = { status: "done", convId, count } when finished.
(async () => {
  const N = __N__;
  try {
    window.__PERF_SEED = { status: "running" };

    // ── Deterministic RNG (mulberry32) — same mix at every N. ────────────
    let s = 1234567;
    const rnd = () => {
      s |= 0; s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

    // ── Realistic content pools (modeled on a real 3-hour agent session). ─
    const USER_PROMPTS = [
      "hey can you check the api response format for the courses endpoint",
      "now fetch the full course list and save it to courses.json",
      "why is the sidebar laggy when the chat gets long? investigate",
      "run the tests and show me what fails",
      "deploy this and watch the logs for 2 minutes",
      "compare the two payloads and tell me which fields changed",
      "write a script to batch download all the m3u8 links",
      "summarize everything we did in this session so far",
      "the build failed again — read the error and fix it",
      "show me the diff of the last 3 files you edited",
    ];
    const TERMINAL_RESULTS = [
      "HTTP/200 size 43252 src=\"/_next/static/chunks/app/layout-5fc3d3bb4cfe65952.js\"\n  rendering pages (38/38)\n  ✓ Generating static pages\n  First Load JS shared by all: 214 kB\n  Route (app): 12.4 kB\n+ shipping 105 batches tracked\n+ resolved 105 course ids with titles",
      "265 5341042_125_abhay%209th%20banner%20app%202026.png\n 264 7275359_125_abhay%2010th%20banner%20app%202026.png\n 249 5778662_161_Class%2012th%20Science%20Plus.png\n 248 4322557_161_Class%2012th%20Commerce.png",
      "PASS src/lib/agent/detached-run.test.ts\nPASS src/lib/onyxbase/kv-client.test.ts\nTest Files  113 passed (114)\n     Tests  1410 passed | 1 skipped (1411)\n  Duration  48.2s",
      "warning: no common commits\nremotes/origin/main 0749118 fix(bg-recovery): the overnight double-completion\nM src/app/api/sandbox/route.ts\n?? android-gradle/\n?? android-jdk17/",
    ];
    const TOOL_NAMES = ["run_terminal", "run_terminal", "run_terminal", "create_file", "web_search", "read_file", "push_workspace"];
    const LOREM_WORDS = "the model streams tool calls and reasoning into the timeline which renders markdown code blocks with syntax highlighting plus collapsible tool cards that keep listeners and intervals for live updates while the conversation grows over hours of work".split(" ");
    const para = (words) => {
      const out = [];
      for (let i = 0; i < words; i++) out.push(LOREM_WORDS[ri(0, LOREM_WORDS.length - 1)]);
      return out.join(" ");
    };
    const codeBlock = () => "```ts\n" + Array.from({ length: ri(8, 30) }, (_, i) =>
      `export function handler${i}(req: Request): Response {\n  const url = new URL(req.url);\n  if (url.searchParams.get("stream") === "1") {\n    return streamEvents(req);\n  }\n  return NextResponse.json({ ok: true, items: [] });\n}`).join("\n\n") + "\n```";
    const answerText = () => {
      const n = ri(2, 5);
      return Array.from({ length: n }, (_, i) =>
        i === 0 ? `**Summary**\n\n${para(ri(40, 90))}\n` :
        i % 2 === 1 ? `\n### Details ${i}\n\n${para(ri(30, 70))}\n` :
        `\n${codeBlock()}\n\n${para(ri(20, 50))}\n- ${para(6)}\n- ${para(8)}\n- ${para(5)}\n`).join("\n");
    };
    const thinkingText = () => para(ri(60, 160));

    // ── Timestamps: spread over ~3 hours, ascending. ──────────────────────
    const t0 = Date.now() - 3 * 3600 * 1000;
    const step = (3 * 3600 * 1000) / N;
    const iso = (i) => new Date(t0 + i * step).toISOString();

    // ── Build the rows. ──────────────────────────────────────────────────
    const id = (p, i) => `${convId}_${p}_${i}_${Math.floor(rnd() * 1e6)}`;
    const convId = `perfconv_${N}_${Date.now()}`;
    const conv = {
      id: convId,
      user_id: null, // patched below once the guest id is known
      title: `Perf Test N=${N}`,
      created_at: iso(0),
      updated_at: iso(N - 1),
      is_archived: false,
      is_demo: false,
      mode: "agent",
      project_id: null,
      last_message_preview: "Last seeded message",
      last_message_at: iso(N - 1),
    };
    const messages = [];
    const toolRows = [];
    let m = 0;
    while (messages.length < N) {
      const created = iso(messages.length);
      // ~45% user prompts, ~55% assistant turns.
      if (rnd() < 0.45 || messages.length === 0) {
        const text = rnd() < 0.2 ? para(ri(80, 200)) : pick(USER_PROMPTS);
        messages.push({
          id: id("u", m++), conversation_id: convId, role: "user",
          content: text, created_at: created, model_name: null, tokens_used: null,
          tool_calls: [], files: [], thinking: null, reasoning: null, parts: null, generation: null,
        });
        continue;
      }
      // Assistant turn: thinking part → 0-4 tool parts → final text answer.
      const parts = [];
      const roundAt = Date.parse(created);
      parts.push({
        id: id("p", m), type: "thinking", content: thinkingText(),
        round: 1, roundStartedAt: roundAt, reasoningEndedAt: roundAt + ri(2000, 9000),
      });
      const toolCount = rnd() < 0.55 ? ri(1, 4) : 0;
      let contentText = "";
      for (let t = 0; t < toolCount; t++) {
        const toolName = pick(TOOL_NAMES);
        const toolCallId = id("tc", m);
        const args = toolName === "create_file"
          ? { path: `src/gen/file${m}_${t}.ts`, content: Array.from({ length: ri(30, 120) }, (_, l) => `export const line${l} = ${l}; // ${para(8)}`).join("\n") }
          : toolName === "web_search"
            ? { query: para(5) }
            : { command: pick(["ls -la", "curl -s https://api.example.com/courses | head -c 4000", "cat /home/user/agent_events.jsonl | wc -l", "git log --oneline -10", "bun test src/lib --silent 2>&1 | tail -20"]) };
        const result = toolName === "run_terminal" ? pick(TERMINAL_RESULTS) :
          toolName === "web_search" ? JSON.stringify({ results: Array.from({ length: 5 }, (_, r) => ({ title: para(6), url: `https://example.com/${r}`, snippet: para(12) })) }) :
            toolName === "create_file" ? "File created successfully" : "OK";
        parts.push({
          id: id("p", m), type: "tool",
          toolCall: {
            id: toolCallId, name: toolName, args,
            result: { output: result },
            status: "completed",
            startedAt: roundAt + t * 1500, endedAt: roundAt + t * 1500 + ri(300, 8000),
          },
          round: 1, roundStartedAt: roundAt + t * 1500,
        });
        // Tool-call row (mirrors addMessage's separate tool_calls table).
        toolRows.push({
          id: id("tr", m), message_id: id("msg", m), tool_call_id: toolCallId,
          tool_name: toolName, args, result: result,
          status: "completed", started_at: created, completed_at: created, duration_ms: ri(300, 8000),
        });
      }
      const answer = answerText();
      parts.push({ id: id("p", m), type: "text", content: answer, round: 1 });
      contentText = answer;
      messages.push({
        id: id("msg", m), conversation_id: convId, role: "assistant",
        content: contentText, created_at: created,
        model_name: "zgo/glm-5.3", tokens_used: ri(500, 9000),
        tool_calls: [], files: [], thinking: null, reasoning: null,
        parts, generation: null,
      });
    }
    // The tool rows need their message ids — rebuild from parts (1:1 with
    // the message we just pushed: message_id must match the parent message).
    const lastMsg = messages[messages.length - 1];

    // ── Raw IndexedDB writes (Dexie's own store). ────────────────────────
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
    for (const msg of messages) if (msg.role !== "user") msg.user_id = userId;
    tx.objectStore("conversations").put(conv);
    const msgStore = tx.objectStore("messages");
    const tcStore = tx.objectStore("tool_calls");
    let toolIdx = 0;
    for (const msg of messages) {
      msgStore.put(msg);
      if (msg.parts && Array.isArray(msg.parts)) {
        for (const p of msg.parts) {
          if (p.type === "tool" && p.toolCall) {
            const row = toolRows[toolIdx++] || toolRows[toolRows.length - 1];
            if (row) tcStore.put({ ...row, message_id: msg.id });
          }
        }
      }
    }
    await new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
    db.close();
    window.__PERF_SEED = { status: "done", convId, count: messages.length, userId, toolRows: toolIdx };
    return window.__PERF_SEED;
  } catch (e) {
    window.__PERF_SEED = { status: "error", error: String(e) };
    return window.__PERF_SEED;
  }
})()
