/**
 * LIVE smoke test — Hugging Face dataset commit API shape + repo creation.
 * Uses HF_TOKEN from .env.local. Prints only status codes and pass/fail —
 * never the token.
 */
import fs from "node:fs";
import crypto from "node:crypto";

const env = Object.fromEntries(
  fs.readFileSync(".env.local", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const TOKEN = env.HF_TOKEN;
const USER = "NormieeBroo";
const REPO = `${USER}/onyx-agent-workspaces`;
const base = "https://huggingface.co";

async function j(url, opts) {
  const r = await fetch(url, opts);
  const t = await r.text().catch(() => "");
  return { status: r.status, body: t.slice(0, 300) };
}

async function main() {
  // 1. Create the private dataset repo (409 = already exists is fine)
  let create = await j(`${base}/api/repos/create`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "dataset", name: REPO.split("/")[1], private: true }),
  });
  console.log("create repo:", create.status, create.status === 409 ? "(exists)" : create.body);

  // 2. The EXISTING adapter shape (header/file + value wrapper)
  const bin = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb, 0xcc, 0x00]);
  const binB64 = bin.toString("base64");
  const shaBin = crypto.createHash("sha256").update(bin).digest("hex").slice(0, 12);

  const attempts = [];

  attempts.push({ name: "legacy-adapter-shape", ndjson: [
    JSON.stringify({ key: "header", value: { summary: "smoke legacy" } }),
    JSON.stringify({ key: "file", value: { content: "hello legacy", path: "smoke/legacy.txt", encoding: "utf-8" } }),
  ].join("\n") });

  attempts.push({ name: "variantA-summary+content", ndjson: [
    JSON.stringify({ summary: "smoke variant A" }),
    JSON.stringify({ key: "smoke/a-text.txt", type: "file", content: "hello variant A" }),
  ].join("\n") });

  attempts.push({ name: "variantB-binary-field", ndjson: [
    JSON.stringify({ summary: "smoke variant B" }),
    JSON.stringify({ key: "smoke/b-text.txt", type: "file", content: "hello variant B" }),
    JSON.stringify({ key: `smoke/b-bin-${shaBin}.bin`, type: "file", binary: binB64 }),
  ].join("\n") });

  attempts.push({ name: "variantC-content-b64-encoding", ndjson: [
    JSON.stringify({ summary: "smoke variant C" }),
    JSON.stringify({ key: `smoke/c-bin-${shaBin}.bin`, type: "file", content: binB64, encoding: "base64" }),
  ].join("\n") });

  for (const a of attempts) {
    const r = await j(`${base}/api/datasets/${REPO}/commit/main`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/x-ndjson" },
      body: a.ndjson,
    });
    console.log(`commit [${a.name}]:`, r.status, r.status >= 400 ? r.body : "OK");
  }

  // 3. Read back + verify sha for each candidate path
  for (const p of ["smoke/legacy.txt", "smoke/a-text.txt", "smoke/b-text.txt", `smoke/b-bin-${shaBin}.bin`, `smoke/c-bin-${shaBin}.bin`]) {
    const r = await fetch(`${base}/datasets/${REPO}/resolve/main/${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    if (r.status !== 200) { console.log(`read ${p}: HTTP ${r.status}`); continue; }
    const buf = Buffer.from(await r.arrayBuffer());
    const okSha = p.includes("bin") ? crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12) === shaBin : null;
    console.log(`read ${p}: 200 bytes=${buf.length} text="${p.includes("bin") ? "" : buf.toString("utf8").slice(0, 20)}"${okSha !== null ? ` shaMatch=${okSha}` : ""}`);
  }
}

main().catch((e) => { console.error("FATAL", e.message); process.exit(1); });
