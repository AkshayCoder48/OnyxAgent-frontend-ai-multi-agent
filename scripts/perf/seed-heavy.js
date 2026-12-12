// Seed with REALISTIC LARGE payloads: tool calls with 50-400KB results,
// big terminal dumps, big JSON — the shape real agent conversations have.
(async () => {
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

  // A big terminal dump (200KB of ls -laR output)
  const bigStdout = Array.from({ length: 2500 }, (_, i) =>
    "-rw-r--r--  1 onyx agent  " + String(1000 + i).padStart(8) + "  Nov " + (1 + i % 28) + " 09:" + String(i % 60).padStart(2, "0") + " file_" + i + ".ts"
  ).join("\n");
  // A big JSON result (nested structure, ~150KB pretty-printed)
  const bigJson = { files: Array.from({ length: 300 }, (_, i) => ({
    path: "src/lib/deep/module_" + i + "/index.ts", size: 2048 * (i % 97 + 1),
    imports: ["react", "dexie", "@/lib/db", "@/types/chat", "nanoid", "zod", "next/link", "lucide-react"],
    exports: ["default", "handler", "getServerSideProps", "metadata", "revalidate"],
    lines: 100 + (i % 400), todos: ["// TODO: refactor", "// FIXME: race on stream close", "// NOTE: see PRD §" + (i % 40)]
  })) };
  // A big write_file content arg (120KB code file)
  const bigCode = Array.from({ length: 400 }, (_, i) =>
    "// Section " + i + " — generated module\nexport function handler_" + i + "(req: Request): Response {\n  const data = parse(req);\n  if (!data.ok) return new Response('err', { status: 400 });\n  return Response.json({ ok: true, id: " + i + " });\n}\n"
  ).join("\n");

  const N = 120; // 120 turns — each with LARGE payloads (this is the real-world shape)
  const convId = "perfconv_big_v1";
  await new Promise((res) => { const q = convs.put({ id: convId, user_id: uid, title: "Heavy Payloads 00120", created_at: new Date(now - N * 60000).toISOString(), updated_at: new Date(now - 60000).toISOString(), is_archived: false, is_demo: false, project_id: null, last_message_preview: "big payloads", last_message_at: new Date(now - 60000).toISOString() }); q.onsuccess = () => res(); });
  for (let k = 0; k < N; k++) {
    const created = new Date(now - (N - k) * 60000).toISOString();
    await new Promise((res) => { const q = msgs.put({ id: rid("u" + convId), conversation_id: convId, role: "user", content: "Analyze module " + k + " and dump the directory tree", created_at: created, model_name: null, tokens_used: null, tool_calls: [], files: [], thinking: null, reasoning: null, parts: null }); q.onsuccess = () => res(); });
    const flavor = k % 3;
    const tcName = flavor === 0 ? "run_terminal" : flavor === 1 ? "workspace_sync" : "read_file";
    const tcArgs = flavor === 0 ? { command: "ls -laR src/" } : flavor === 1 ? { files: bigJson } : { path: "src/generated/big_" + k + ".ts", content: bigCode };
    const tcResult = flavor === 0 ? { output: { stdout: bigStdout, stderr: "", exit_code: 0 } } : flavor === 1 ? bigJson : { content: bigCode, lines: 400 };
    const aId = rid("a" + convId);
    const parts = [
      { id: rid("p"), type: "reasoning", content: "Large payload analysis turn " + k + ". I should list the tree, read the generated module, and summarize the architecture for the user.", round: 1 },
      { id: rid("p"), type: "tool", toolCall: { id: rid("t"), name: tcName, args: tcArgs, status: "completed", result: tcResult }, round: 1 },
      { id: rid("p"), type: "text", content: "## Turn " + k + "\n\nAnalyzed **" + (flavor === 0 ? "the tree" : flavor === 1 ? "workspace sync" : "the module") + "** — 300 entries, ~" + (flavor === 0 ? "200KB" : "150KB") + " of output. The architecture holds: handler-per-module, shared parse layer, response envelope at the boundary.\n\n- " + (k % 5 + 1) + " findings worth acting on\n- No blocking issues in the dependency graph\n", round: 1 },
    ];
    await new Promise((res) => { const q = msgs.put({ id: aId, conversation_id: convId, role: "assistant", content: "## Turn " + k + "\n\nAnalyzed the output — " + (flavor === 0 ? "200KB tree dump" : "large payload") + " processed. Architecture holds.", created_at: new Date(now - (N - k) * 60000 + 20000).toISOString(), model_name: "zgo/glm-5.3", tokens_used: 900 + k, tool_calls: [], files: [], thinking: null, reasoning: null, parts }); q.onsuccess = () => res(); });
    await new Promise((res) => { const q = tools.put({ id: rid("tc"), message_id: aId, tool_call_id: rid("call"), tool_name: tcName, args: tcArgs, result: tcResult, status: "completed", started_at: created, completed_at: new Date(now - (N - k) * 60000 + 5000).toISOString(), duration_ms: 5000 }); q.onsuccess = () => res(); });
  }
  await new Promise((res) => { tx.oncomplete = () => res(); });
  return JSON.stringify({ seeded: [{ convId, N }], uid, payloadKB: [Math.round(bigStdout.length / 1024), Math.round(JSON.stringify(bigJson).length / 1024), Math.round(bigCode.length / 1024)] });
})()
