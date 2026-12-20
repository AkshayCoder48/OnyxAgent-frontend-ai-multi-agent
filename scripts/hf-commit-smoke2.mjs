/**
 * LIVE smoke test 2 — HF commit: multi-file single commit (atomicity),
 * binary integrity, large payload (2MB), read-back sha verification.
 */
import fs from "node:fs";
import crypto from "node:crypto";

const env = Object.fromEntries(
  fs.readFileSync(".env.local", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const TOKEN = env.HF_TOKEN;
const REPO = "NormieeBroo/onyx-agent-workspaces";
const base = "https://huggingface.co";

function fileRecord(path, buf, encoding = "base64") {
  return { key: "file", value: { content: buf.toString(encoding), path, encoding } };
}

async function main() {
  // Multi-file single commit: text + 12-byte binary + 2MB random binary
  const big = crypto.randomBytes(2 * 1024 * 1024);
  const small = Buffer.from([0x1f, 0x8b, 0x00, 0xff]);
  const ndjson = [
    JSON.stringify({ key: "header", value: { summary: "smoke multi atomic" } }),
    JSON.stringify(fileRecord("smoke2/multi.txt", Buffer.from("multi file one", "utf8"), "base64")),
    JSON.stringify(fileRecord("smoke2/small.bin", small)),
    JSON.stringify(fileRecord("smoke2/big.bin", big)),
  ].join("\n");

  const t0 = Date.now();
  const r = await fetch(`${base}/api/datasets/${REPO}/commit/main`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/x-ndjson" },
    body: ndjson,
  });
  console.log("multi-file commit:", r.status, `${Date.now() - t0}ms`, r.status >= 400 ? (await r.text()).slice(0, 200) : "OK");

  const expect = {
    "smoke2/multi.txt": crypto.createHash("sha256").update("multi file one").digest("hex"),
    "smoke2/small.bin": crypto.createHash("sha256").update(small).digest("hex"),
    "smoke2/big.bin": crypto.createHash("sha256").update(big).digest("hex"),
  };
  for (const [p, sha] of Object.entries(expect)) {
    const rr = await fetch(`${base}/datasets/${REPO}/resolve/main/${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    if (rr.status !== 200) { console.log(`read ${p}: HTTP ${rr.status}`); continue; }
    const got = crypto.createHash("sha256").update(Buffer.from(await rr.arrayBuffer())).digest("hex");
    console.log(`read ${p}: 200 shaMatch=${got === sha}`);
  }
}
main().catch((e) => { console.error("FATAL", e.message); process.exit(1); });
