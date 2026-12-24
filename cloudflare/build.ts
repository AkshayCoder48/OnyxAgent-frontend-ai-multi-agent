import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as esbuild from "esbuild";

const entry = resolve("cloudflare", "worker.ts");
const outFile = resolve("cloudflare", "dist", "worker-bundle.js");
const metaFile = resolve("cloudflare", "dist", "worker-meta.json");

mkdirSync(dirname(outFile), { recursive: true });

await esbuild.build({
  entryPoints: [entry],
  outfile: outFile,
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  mainFields: ["worker", "browser", "module", "main"],
  minify: false,
  logLevel: "warning",
});

const bundleText = readFileSync(outFile, "utf8");
const buildId = createHash("sha256").update(bundleText).digest("hex").slice(0, 12);
const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version?: string };

writeFileSync(
  metaFile,
  JSON.stringify(
    {
      version: pkg.version || "1.0.0",
      buildId,
      builtAt: new Date().toISOString(),
      bytes: Buffer.byteLength(bundleText, "utf8"),
    },
    null,
    2,
  ) + "\n",
);

console.log(
  `[cloudflare-build] built ${outFile} (${Buffer.byteLength(bundleText, "utf8")} bytes, buildId=${buildId})`,
);
