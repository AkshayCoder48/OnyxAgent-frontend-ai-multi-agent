/**
 * LIVE smoke 3 — binary workaround candidates:
 *   (a) base64 payload stored as PLAIN TEXT (.b64 file) — read back, decode, sha.
 *   (b) preupload endpoint uploadMode probe (documenting the LFS/xet flow).
 */
import fs from "node:fs";
import crypto from "node:crypto";

const env = Object.fromEntries(
  fs.readFileSync(".env.local", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const TOKEN = env.HF_TOKEN;
const REPO = "NormieeBroo/onyx-agent-workspaces";
const base = "https://huggingface.co";

async function main() {
  // (a) base64-as-plain-text storage of a 2MB binary
  const big = crypto.randomBytes(2 * 1024 * 1024);
  const b64 = big.toString("base64");
  const t0 = Date.now();
  let r = await fetch(`${base}/api/datasets/${REPO}/commit/main`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/x-ndjson" },
    body: [
      JSON.stringify({ key: "header", value: { summary: "b64 text storage" } }),
      JSON.stringify({ key: "file", value: { content: b64, path: "smoke3/big.b64", encoding: "utf-8" } }),
    ].join("\n"),
  });
  console.log("b64-as-text commit:", r.status, `${Date.now() - t0}ms`, r.status >= 400 ? (await r.text()).slice(0, 150) : "OK");
  if (r.status === 200) {
    const rr = await fetch(`${base}/datasets/${REPO}/resolve/main/smoke3/big.b64`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const text = await rr.text();
    const got = Buffer.from(text.trim(), "base64");
    const expect = crypto.createHash("sha256").update(big).digest("hex");
    const actual = crypto.createHash("sha256").update(got).digest("hex");
    console.log("read+decode:", rr.status, `bytes=${got.length} shaMatch=${expect === actual}`);
  }

  // (b) preupload probe for a binary path
  const sha = crypto.createHash("sha256").update(big).digest("hex");
  const pr = await fetch(`${base}/api/datasets/${REPO}/preupload/main`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ files: [{ path: "smoke3/probe.bin", size: big.length, sha256: sha }] }),
  });
  const pt = await pr.text();
  console.log("preupload:", pr.status, pt.slice(0, 400));
}
main().catch((e) => { console.error("FATAL", e.message); process.exit(1); });
