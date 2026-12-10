// Realistic conversation seeder — sizes: 100 / 500 / 1000 / 2500 / 5000.
// Content mix mirrors real agent chats: markdown, code blocks, tool calls
// WITH results, reasoning traces, parts timelines. Run via agent-browser eval.
(async () => {
  const SIZES = [100, 500, 1000, 2500, 5000];
  const DB_NAME = "agent-chat-app";
  const open = (name) => new Promise((res, rej) => {
    const r = indexedDB.open(name);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const db = await open(DB_NAME);
  const uid = await new Promise((res) => {
    const r2 = indexedDB.open(DB_NAME);
    r2.onsuccess = () => {
      const t2 = r2.result.transaction(["users"], "readonly");
      const rq = t2.objectStore("users").getAll();
      rq.onsuccess = () => res(rq.result[0]?.id ?? "perf_user");
    };
  });
  const tx = db.transaction(["conversations", "messages", "tool_calls"], "readwrite");
  const convs = tx.objectStore("conversations");
  const msgs = tx.objectStore("messages");
  const tools = tx.objectStore("tool_calls");
  const now = Date.now();
  const rid = (p) => p + "_" + Math.random().toString(36).slice(2, 8);

  const USER_PROMPTS = [
    "Explain how the windowed hydration path works in this repo",
    "Find all callers of conversationService.getMessages",
    "Why does the sidebar lag when a huge chat is open?",
    "Write a Python script that seeds a Dexie table",
    "Review the last commit for perf regressions",
    "Summarize the PRD sections about background executions",
  ];
  const mdBody = (i) => [
    "## Analysis " + i,
    "",
    "The **load path** fetches every row, then joins tool calls over `" + (100 + i % 50) + "` ids:",
    "",
    "1. Full-table `where+sortBy` materialization",
    "2. Three `anyOf` joins across all message ids",
    "3. N conversions into the store",
    "",
    "> The runtime only ever consumes the last 80 messages of history.",
    "",
    "Some inline `code` and a table:",
    "",
    "| Path | Cost |",
    "| --- | --- |",
    "| open | O(N) |",
    "| send | O(N) |",
  ].join("\n");
  const codeBody = (i) => [
    "```ts",
    "// query " + i,
    "const rows = await db.messages",
    "  .where(\"[conversation_id+created_at]\")",
    "  .between([convId, Dexie.minKey], [convId, Dexie.maxKey])",
    "  .reverse()",
    "  .limit(300)",
    "  .toArray();",
    "```",
    "",
    "Result: **300 rows** mounted, not " + (1000 + i) + ".",
  ].join("\n");
  const TOOL_NAMES = ["run_terminal", "read_file", "web_search", "run_terminal", "write_file"];
  const toolResult = (i) => ({
    output: "ls -la\nsrc lib node_modules\n" + i + " files listed in " + (i % 7 + 1) + "s",
    exitCode: 0,
  });

  const created = [];
  for (const N of SIZES) {
    const convId = "perfconv_" + N + "_v4";
    await new Promise((res) => { const q = convs.put({ id: convId, user_id: uid, title: "Stress " + String(N).padStart(5, "0"), created_at: new Date(now - N * 60000).toISOString(), updated_at: new Date(now - 60000).toISOString(), is_archived: false, is_demo: false, project_id: null, last_message_preview: "seeded " + N, last_message_at: new Date(now - 60000).toISOString() }); q.onsuccess = () => res(); });
    for (let k = 0; k < N; k++) {
      const created = new Date(now - (N - k) * 60000).toISOString();
      const id = rid("u" + convId);
      await new Promise((res) => { const q = msgs.put({ id, conversation_id: convId, role: "user", content: USER_PROMPTS[k % USER_PROMPTS.length], created_at: created, model_name: null, tokens_used: null, tool_calls: [], files: [], thinking: null, reasoning: null, parts: null }); q.onsuccess = () => res(); });
      const flavor = k % 5;
      const content = flavor === 1 ? codeBody(k) : mdBody(k);
      const aId = rid("a" + convId);
      const tc = flavor === 2 ? { toolCallId: rid("call"), name: TOOL_NAMES[k % TOOL_NAMES.length], args: { command: "ls -la src" }, result: toolResult(k), status: "completed", startedAt: now - (N - k) * 60000, endedAt: now - (N - k) * 60000 + 4000 } : null;
      const parts = flavor === 2 ? [
        { id: rid("p"), type: "reasoning", content: "The user wants the repo layout; I should list files then summarize. Considering which tool fits — run_terminal for a plain ls.", round: 1, roundStartedAt: now - (N - k) * 60000, reasoningEndedAt: now - (N - k) * 60000 + 1500 },
        { id: rid("p"), type: "tool", toolCall: { id: rid("t"), name: tc.name, args: tc.args, status: "completed", result: tc.result }, round: 1 },
        { id: rid("p"), type: "text", content: content, round: 1 },
      ] : null;
      const reasoning = flavor === 2 ? "Plan: list files, read the key one, summarize findings for the user." : null;
      await new Promise((res) => { const q = msgs.put({ id: aId, conversation_id: convId, role: "assistant", content, created_at: new Date(now - (N - k) * 60000 + 20000).toISOString(), model_name: "zgo/glm-5.3", tokens_used: 500 + (k % 9) * 900, tool_calls: [], files: [], thinking: null, reasoning, parts }); q.onsuccess = () => res(); });
      if (tc) {
        await new Promise((res) => { const q = tools.put({ id: rid("tc"), message_id: aId, tool_call_id: tc.toolCallId, tool_name: tc.name, args: tc.args, result: tc.result, status: "completed", started_at: new Date(now - (N - k) * 60000).toISOString(), completed_at: new Date(now - (N - k) * 60000 + 4000).toISOString(), duration_ms: 4000 }); q.onsuccess = () => res(); });
      }
    }
    created.push({ convId, N });
  }
  await new Promise((res) => { tx.oncomplete = () => res(); });
  return JSON.stringify({ seeded: created, uid });
})()
