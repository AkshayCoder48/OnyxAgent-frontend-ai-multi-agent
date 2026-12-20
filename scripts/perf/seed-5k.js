// Seeds one realistic 5000-message conversation directly into the app's
// Dexie store (run from the browser console or agent-browser eval).
(async () => {
  const N = 5000;
  let s = 1234567;
  const rnd = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const USER_PROMPTS = ["hey can you check the api response format for the courses endpoint", "now fetch the full course list and save it to courses.json", "why is the sidebar laggy when the chat gets long? investigate", "run the tests and show me what fails", "deploy this and watch the logs for 2 minutes", "compare the two payloads and tell me which fields changed", "write a script to batch download all the m3u8 links", "summarize everything we did in this session so far", "the build failed again — read the error and fix it", "show me the diff of the last 3 files you edited"];
  const TERMINAL_RESULTS = ["HTTP/200 size 43252 src=\"/_next/static/chunks/app/layout-5fc3d3bb4cfe65952.js\"\n  rendering pages (38/38)\n  First Load JS shared by all: 214 kB", "265 5341042_125_abhay%209th%20banner%20app%202026.png\n  264 7275359_125_abhay%2010th%20banner%20app%202026.png", "PASS src/lib/agent/detached-run.test.ts\nTest Files  113 passed (114)\n     Tests  1410 passed | 1 skipped (1411)", "M src/app/api/sandbox/route.ts\n?? android-gradle/\n?? android-jdk17/"];
  const TOOL_NAMES = ["run_terminal", "run_terminal", "run_terminal", "create_file", "web_search", "read_file", "push_workspace"];
  const LOREM_WORDS = "the model streams tool calls and reasoning into the timeline which renders markdown code blocks with syntax highlighting plus collapsible tool cards that keep listeners and intervals for live updates while the conversation grows over hours of work".split(" ");
  const para = (words) => { const out = []; for (let i = 0; i < words; i++) out.push(LOREM_WORDS[ri(0, LOREM_WORDS.length - 1)]); return out.join(" "); };
  const codeBlock = () => "```ts\n" + Array.from({ length: ri(8, 30) }, (_, i) => `export function handler${i}(req: Request): Response {\n  const url = new URL(req.url);\n  return NextResponse.json({ ok: true, items: [] });\n}`).join("\n\n") + "\n```";
  const answerText = () => { const n = ri(2, 5); return Array.from({ length: n }, (_, i) => i === 0 ? `**Summary**\n\n${para(ri(40, 90))}\n` : i % 2 === 1 ? `\n### Details ${i}\n\n${para(ri(30, 70))}\n` : `\n${codeBlock()}\n\n${para(ri(20, 50))}\n- ${para(6)}\n- ${para(8)}\n- ${para(5)}\n`).join("\n"); };
  const thinkingText = () => para(ri(60, 160));
  const t0 = Date.now() - 3 * 3600 * 1000;
  const step = (3 * 3600 * 1000) / N;
  const iso = (i) => new Date(t0 + i * step).toISOString();
  const convId = "perfconv_5000_v3";
  const id = (p, i) => `${convId}_${p}_${i}_${Math.floor(rnd() * 1e6)}`;
  const conv = { id: convId, user_id: null, title: "Stress 05000", created_at: iso(0), updated_at: iso(N - 1), is_archived: false, is_demo: false, mode: "agent", project_id: null, last_message_preview: "Last seeded message", last_message_at: iso(N - 1) };
  const messages = [];
  let m = 0;
  while (messages.length < N) {
    const created = iso(messages.length);
    if (rnd() < 0.45 || messages.length === 0) {
      messages.push({ id: id("u", m++), conversation_id: convId, role: "user", content: rnd() < 0.2 ? para(ri(80, 200)) : pick(USER_PROMPTS), created_at: created, model_name: null, tokens_used: null, tool_calls: [], files: [], thinking: null, reasoning: null, parts: null, generation: null });
      continue;
    }
    const parts = [{ id: id("p", m), type: "thinking", content: thinkingText(), round: 1, roundStartedAt: Date.parse(created), reasoningEndedAt: Date.parse(created) + ri(2000, 9000) }];
    const toolCount = rnd() < 0.55 ? ri(1, 4) : 0;
    for (let t = 0; t < toolCount; t++) {
      const toolName = pick(TOOL_NAMES);
      const args = toolName === "create_file" ? { path: `src/gen/file${m}_${t}.ts`, content: "export const x = 1;" } : { command: "ls -la" };
      parts.push({ id: id("p", m), type: "tool", toolCall: { id: id("tc", m), name: toolName, args, result: { output: pick(TERMINAL_RESULTS) }, status: "completed" }, round: 1 });
    }
    const answer = answerText();
    parts.push({ id: id("p", m), type: "text", content: answer, round: 1 });
    messages.push({ id: id("msg", m++), conversation_id: convId, role: "assistant", content: answer, created_at: created, model_name: "zgo/glm-5.3", tokens_used: ri(500, 9000), tool_calls: [], files: [], thinking: null, reasoning: null, parts, generation: null });
  }
  const db = await new Promise((res) => { const r = indexedDB.open("agent-chat-app"); r.onsuccess = () => res(r.result); });
  const userId = await new Promise((res) => { const q = db.transaction(["users"], "readonly").objectStore("users").getAll(); q.onsuccess = () => res((q.result || [])[0]?.id ?? "default-user"); });
  conv.user_id = userId;
  const tx = db.transaction(["conversations", "messages"], "readwrite");
  tx.objectStore("conversations").put(conv);
  for (const msg of messages) tx.objectStore("messages").put(msg);
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  db.close();
  return JSON.stringify({ convId, n: messages.length });
})()
