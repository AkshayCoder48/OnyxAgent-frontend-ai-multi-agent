/**
 * Extract HEADLESS_RUNNER_PY (the String.raw template inside
 * headless-agent.ts) to a file and syntax-check it with python3.
 * Guards the runner before deploy: a syntax error would break every
 * background run the moment it lands in a sandbox.
 *
 * Usage: node scripts/check-runner.mjs <output.py>
 */
import { readFileSync, writeFileSync } from "node:fs";

const [out] = process.argv.slice(2);
if (!out) {
  console.error("usage: node scripts/check-runner.mjs <output.py>");
  process.exit(2);
}
const src = readFileSync("src/lib/e2b/headless-agent.ts", "utf8");
const open = "export const HEADLESS_RUNNER_PY = String.raw`";
const start = src.indexOf(open);
if (start < 0) throw new Error("HEADLESS_RUNNER_PY opener not found");
const from = start + open.length;
const close = src.indexOf("`;", from);
if (close < 0) throw new Error("HEADLESS_RUNNER_PY closer not found");
writeFileSync(out, src.slice(from, close), "utf8");
console.log(`extracted ${close - from} chars to ${out}`);
