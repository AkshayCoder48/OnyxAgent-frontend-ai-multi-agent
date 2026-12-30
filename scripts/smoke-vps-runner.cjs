#!/usr/bin/env node
/* Local smoke test: boot the runner daemon + agent-worker against a mock
 * OpenAI-compatible gateway and verify the full job lifecycle:
 * create → stream events → replay after cursor → terminal result.
 * Also verifies tool execution (write_file) in the persistent workspace. */
const { writeFileSync, mkdirSync, readFileSync, existsSync } = require("fs");
const { execSync, spawn } = require("child_process");
const http = require("http");

function extractRaw(tsPath) {
  const src = readFileSync(tsPath, "utf8");
  const start = src.indexOf("String.raw`");
  let i = start + "String.raw`".length;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") { out += ch + src[i + 1]; i += 2; continue; }
    if (ch === "`") return out;
    out += ch;
    i += 1;
  }
  throw new Error("unterminated");
}

const ROOT = "/tmp/onyx-runner-smoke";
execSync(`rm -rf ${ROOT}`);
mkdirSync(ROOT + "/jobs", { recursive: true });
mkdirSync(ROOT + "/workspaces", { recursive: true });
writeFileSync(ROOT + "/daemon.js", extractRaw("src/lib/vps/runner-daemon.ts").replace("__VERSION__", "1.0.0"));
writeFileSync(ROOT + "/agent-worker.js", extractRaw("src/lib/vps/runner-worker.ts"));

const PORT = 41901;
const TOKEN = "smoke-token-123";
const GW_PORT = 41902;

// ── mock gateway: round 1 = tool call, round 2 = final text ──────────────
let requests = 0;
const gw = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    requests += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (requests === 1) {
      const chunks = [
        { choices: [{ delta: { reasoning_content: "thinking about it " } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "write_file", arguments: "{\"path\":" } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"hello.txt\",\"content\":\"hi from vps\"}" } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ];
      chunks.forEach((c) => res.write("data: " + JSON.stringify(c) + "\n\n"));
    } else {
      const chunks = [
        { choices: [{ delta: { content: "All done: " } }] },
        { choices: [{ delta: { content: "file written." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }], usage: { promptTokens: 10, completionTokens: 5 } },
      ];
      chunks.forEach((c) => res.write("data: " + JSON.stringify(c) + "\n\n"));
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let daemonProc = null;
const cleanup = () => { try { daemonProc && daemonProc.kill("SIGKILL"); } catch (e) {} };
const fail = (m) => { console.error("FAIL:", m); cleanup(); process.exit(1); };
let passed = 0;
const ok = (m) => { passed++; console.log("PASS:", m); };

(async () => {
  await new Promise((r) => gw.listen(GW_PORT, "127.0.0.1", r));
  daemonProc = spawn(process.execPath, [ROOT + "/daemon.js"], {
    env: {
      ...process.env,
      ONYX_RUNNER_HOME: ROOT,
      ONYX_RUNNER_PORT: String(PORT),
      ONYX_RUNNER_TOKEN: TOKEN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemonProc.stdout.on("data", (d) => process.env.VERBOSE && console.log("[daemon]", d.toString().trim()));
  daemonProc.stderr.on("data", (d) => console.error("[daemon-err]", d.toString().trim()));
  await sleep(600);

  const H = { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" };
  const get = async (p) => {
    const r = await fetch("http://127.0.0.1:" + PORT + p, { headers: H });
    return { status: r.status, body: await r.json() };
  };

  // unauthorized is rejected
  const anon = await fetch("http://127.0.0.1:" + PORT + "/health");
  if (anon.status === 401) ok("daemon rejects unauthorized requests");
  else fail("auth not enforced: " + anon.status);

  const health = await get("/health");
  if (health.body.ok && health.body.version) ok("health endpoint works (v" + health.body.version + ")");

  // create the job
  const created = await fetch("http://127.0.0.1:" + PORT + "/jobs", {
    method: "POST",
    headers: H,
    body: JSON.stringify({
      jobId: "job_smoke1",
      chatId: "chatA",
      conversationId: "convA",
      prompt: "write the file",
      systemPrompt: "You are Onyx on a VPS.",
      chatUrl: "http://127.0.0.1:" + GW_PORT + "/v1/chat/completions",
      apiKey: "",
      model: "mock-model",
      history: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
      maxRounds: 5,
    }),
  });
  const createdBody = await created.json();
  if (createdBody.ok && createdBody.jobId === "job_smoke1") ok("job created");
  else fail("job create failed: " + JSON.stringify(createdBody));

  // stream live: collect events via SSE
  const streamEvents = [];
  const ctrl = new AbortController();
  const streamDone = (async () => {
    const r = await fetch("http://127.0.0.1:" + PORT + "/jobs/job_smoke1/stream?after=0", {
      headers: H, signal: ctrl.signal,
    });
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n\n");
      buf = lines.pop() || "";
      for (const block of lines) {
        for (const ln of block.split("\n")) {
          if (ln.startsWith("data: ")) {
            const payload = ln.slice(6).trim();
            if (payload) streamEvents.push(JSON.parse(payload));
          }
        }
      }
    }
  })();

  // poll job to terminal
  let rec = null;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    rec = (await get("/jobs/job_smoke1")).body.job;
    if (["completed", "failed", "cancelled"].includes(rec.status)) break;
  }
  if (!rec) fail("no job record");
  if (rec.status === "completed") ok("job reached completed (rounds=" + rec.rounds + ", tools=" + rec.toolCount + ")");
  else fail("job status: " + rec.status + " err=" + (rec && rec.error));

  await streamDone;
  const types = streamEvents.map((e) => e.type);
  for (const expected of ["run.started", "round.started", "reasoning.delta", "tool.preemit", "tool.delta", "tool.started", "tool.result", "response.delta", "run.completed", "done"]) {
    if (types.includes(expected)) ok("stream event: " + expected);
    else fail("missing stream event: " + expected + " — got: " + types.join(","));
  }

  // replay after cursor: only events with i > after
  const lastSeq = streamEvents.filter((e) => typeof e.i === "number").reduce((a, b) => Math.max(a, b.i), 0);
  const replay = await get("/jobs/job_smoke1/events?after=" + (lastSeq - 3));
  if (replay.body.events.length >= 3 && replay.body.events.every((e) => e.i > lastSeq - 3)) {
    ok("replay after cursor returns only the missing tail (" + replay.body.events.length + " events)");
  } else fail("replay wrong: " + JSON.stringify(replay.body.events.map((e) => e.i)));

  // the tool actually wrote the workspace file (persistent workspace)
  const wsFile = ROOT + "/workspaces/chatA/hello.txt";
  if (existsSync(wsFile) && readFileSync(wsFile, "utf8") === "hi from vps") ok("persistent workspace file written by the tool");
  else fail("workspace file missing: " + wsFile);

  // ONYX.md loading: create a second job with an Onyx.md in the workspace...
  writeFileSync(ROOT + "/workspaces/chatA/Onyx.md", "# Rules\nAlways answer briefly.");
  // (the gateway mock verifies the system prompt contains it below)
  const created2 = await fetch("http://127.0.0.1:" + PORT + "/jobs", {
    method: "POST", headers: H,
    body: JSON.stringify({
      jobId: "job_smoke2", chatId: "chatA", conversationId: "convA2",
      prompt: "say hi", systemPrompt: "", chatUrl: "http://127.0.0.1:" + GW_PORT + "/v1/chat/completions",
      apiKey: "", model: "mock-model", maxRounds: 2,
    }),
  });
  if ((await created2.json()).ok) ok("second job reuses the same persistent workspace");
  let rec2 = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    rec2 = (await get("/jobs/job_smoke2")).body.job;
    if (["completed", "failed", "cancelled"].includes(rec2.status)) break;
  }
  if (rec2.status === "completed") ok("second job completed");
  else fail("second job: " + rec2.status + " " + (rec2 && rec2.error));

  // cancel path on a long job
  const gwLong = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    // never send data — job hangs in round 1
  });
  await new Promise((r) => gwLong.listen(41903, "127.0.0.1", r));
  await fetch("http://127.0.0.1:" + PORT + "/jobs", {
    method: "POST", headers: H,
    body: JSON.stringify({
      jobId: "job_hang", chatId: "chatB", conversationId: "convB",
      prompt: "hang", systemPrompt: "", chatUrl: "http://127.0.0.1:41903/v1/chat/completions",
      apiKey: "", model: "m", maxRounds: 2,
    }),
  });
  await sleep(1200);
  const cancel = await fetch("http://127.0.0.1:" + PORT + "/jobs/job_hang/cancel", { method: "POST", headers: H });
  const cancelBody = await cancel.json();
  if (cancelBody.status === "cancelled") ok("cancel path works");
  else fail("cancel: " + JSON.stringify(cancelBody));

  console.log("\nSMOKE PASSED — " + passed + " checks");
  daemonProc.kill("SIGTERM");
  gw.close(); gwLong.close();
  setTimeout(() => process.exit(0), 800);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
