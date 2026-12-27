/**
 * OAR production entrypoint — `node dist/oar.mjs` (or the `server`
 * launcher, which is the intended way to start it on Android/Linux).
 *
 * Startup order matters (PRD §14): bind the HTTP surface FIRST (so the
 * Onyx app can submit + test connectivity), then reconcile interrupted
 * jobs from the persisted store. A restart never silently loses completed
 * work — recovery re-attaches to sandboxes by id and reads only persisted
 * sandbox state (events.jsonl after the last sequence + result.json), so
 * a job that finished while OAR was down lands with its real outcome,
 * and one that died is reported as failed — never guessed.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, authRequired } from "../config.js";
import { buildOar } from "./build-oar.js";
import { OAR_VERSION } from "./routes.js";
import { lanAddresses, runtimePlatform } from "./runtime-info.js";

/** Provision a token: env → persisted <dataDir>/auth-token → generate.
 * OAR never runs unauthenticated by accident. */
function provisionSecret(dataDir: string, envSecret: string | null): { secret: string; generated: boolean } {
  if (envSecret) return { secret: envSecret, generated: false };
  mkdirSync(dataDir, { recursive: true });
  const tokenPath = join(dataDir, "auth-token");
  try {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing) return { secret: existing, generated: false };
  } catch {
    /* not provisioned yet */
  }
  const token = randomBytes(24).toString("base64url");
  writeFileSync(tokenPath, token, { mode: 0o600 });
  return { secret: token, generated: true };
}

function printBanner(opts: { port: number; host: string; secret: string; tls: boolean; dataDir: string }): void {
  const scheme = opts.tls ? "https" : "http";
  const rt = runtimePlatform();
  const urls = [`${scheme}://localhost:${opts.port}`];
  if (opts.host === "0.0.0.0" || opts.host === "::") {
    for (const ip of lanAddresses()) urls.push(`${scheme}://${ip}:${opts.port}`);
  } else if (opts.host !== "localhost" && opts.host !== "127.0.0.1") {
    urls.push(`${scheme}://${opts.host}:${opts.port}`);
  }
  console.log("");
  console.log("════════════════════════════════════════════════════════════");
  console.log(`  ONYX AGENT RUNTIME (OAR) v${OAR_VERSION}`);
  console.log(`  platform: ${rt.label} · Node ${rt.node}`);
  console.log("════════════════════════════════════════════════════════════");
  console.log("Reachable at:");
  for (const u of urls) console.log(`  ${u}`);
  console.log("");
  console.log("  Auth token (paste into Onyx → Settings → Onyx Agent Runtime):");
  console.log(`  ${opts.secret}`);
  console.log("");
  console.log(`  Local persistence: ${resolve(opts.dataDir)}`);
  if (opts.tls) {
    console.log("  TLS: enabled");
  } else {
    console.log("  TLS: disabled — an HTTPS Onyx page cannot call a plain-http LAN");
    console.log("  address (mixed content). Use localhost on the same device, or set");
    console.log("  OAR_TLS_CERT / OAR_TLS_KEY for remote access.");
  }
  console.log("");
  console.log("  Keep this process running — it IS the execution server. Closing");
  console.log("  the browser does not stop jobs; killing this process does");
  console.log("  (Android force-stop included).");
  console.log("");
}

async function main(): Promise<void> {
  const base = loadConfig();
  const { secret, generated } = provisionSecret(base.dataDir, base.sharedSecret);
  if (authRequired({ ...base, sharedSecret: secret })) {
    console.error("[oar] refusing to start without authentication (set OAR_SHARED_SECRET)");
    process.exit(1);
  }
  const cfg = { ...base, sharedSecret: secret };
  const runtime = buildOar({ cfg });

  await runtime.app.listen({ port: cfg.port, host: cfg.host });
  printBanner({
    port: cfg.port,
    host: cfg.host,
    secret,
    tls: Boolean(cfg.tlsCert && cfg.tlsKey),
    dataDir: cfg.dataDir,
  });
  if (generated) {
    console.log("  (no token was configured — generated and saved to oar-data/auth-token)");
  }
  console.log("[oar] recovery reconciliation…");
  await runtime.engine.reconcile();
  console.log("[oar] recovery reconciliation complete — interrupted jobs re-attached");

  const shutdown = async (signal: string) => {
    console.log(`[oar] ${signal} — shutting down`);
    runtime.engine.shutdown(); // loops stop; sandbox work is detached and persists
    await runtime.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[oar] fatal:", err);
  process.exit(1);
});
