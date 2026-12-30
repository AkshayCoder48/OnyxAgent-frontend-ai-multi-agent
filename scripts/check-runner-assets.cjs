#!/usr/bin/env node
/* Extract embedded runner assets from the TS sources and `node --check`
 * them. Plain node (no TS loader needed). */
const { writeFileSync, mkdirSync } = require("fs");
const { execSync } = require("child_process");
const { join } = require("path");

function extractRaw(tsPath) {
  const src = require("fs").readFileSync(tsPath, "utf8");
  const start = src.indexOf("String.raw`");
  if (start < 0) throw new Error("String.raw not found in " + tsPath);
  let i = start + "String.raw`".length;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      out += ch + src[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") return out;
    out += ch;
    i += 1;
  }
  throw new Error("unterminated String.raw in " + tsPath);
}

const out = "/tmp/onyx-runner-check";
mkdirSync(out, { recursive: true });
const daemon = extractRaw("src/lib/vps/runner-daemon.ts").replace("__VERSION__", "1.0.0");
const worker = extractRaw("src/lib/vps/runner-worker.ts");
const supervisor = extractRaw("src/lib/vps/runner-assets.ts");
writeFileSync(join(out, "daemon.js"), daemon);
writeFileSync(join(out, "agent-worker.js"), worker);
writeFileSync(join(out, "supervisor.js"), supervisor);
for (const f of ["daemon.js", "agent-worker.js", "supervisor.js"]) {
  execSync("node --check " + join(out, f), { stdio: "inherit" });
  console.log("OK", f, "(" + (f === "daemon.js" ? daemon : f === "agent-worker.js" ? worker : supervisor).length + " bytes)");
}
