/**
 * Runtime assembly — builds the whole OAR service as one object graph.
 * `buildOar` is what tests boot in-process; `src/server/index.ts` is the
 * production entrypoint around it.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { loadConfig, type OarConfig } from "../config.js";
import { openDb, type OarDb } from "../persistence/db.js";
import { EventStore } from "../streaming/event-store.js";
import { JobManager, SessionManager } from "../orchestrator/job-manager.js";
import { ExecutionEngine } from "../orchestrator/execution-engine.js";
import { SubagentManager } from "../orchestrator/subagent-manager.js";
import { E2bSandboxProvider } from "../bridge/e2b-provider.js";
import type { SandboxProvider } from "../bridge/sandbox-bridge.js";
import { registerRoutes, type OarDeps } from "./routes.js";

export interface OarRuntime {
  app: FastifyInstance;
  deps: OarDeps;
  db: OarDb;
  engine: ExecutionEngine;
  close(): Promise<void>;
}

export function buildOar(opts?: {
  cfg?: OarConfig;
  provider?: SandboxProvider;
  dataDir?: string;
}): OarRuntime {
  const cfg = opts?.cfg ?? loadConfig();
  const dataDir = opts?.dataDir ?? cfg.dataDir;
  const db = openDb(dataDir);
  const events = new EventStore(db.sqlite);
  const jobs = new JobManager(db.sqlite);
  const sessions = new SessionManager(db.sqlite);
  const provider = opts?.provider ?? new E2bSandboxProvider();
  const engine = new ExecutionEngine(cfg, jobs, sessions, events, provider);
  const subagents = new SubagentManager(db.sqlite, jobs, engine, events);
  // TLS (optional): when OAR_TLS_CERT + OAR_TLS_KEY are set the server
  // speaks HTTPS directly — needed when an HTTPS Onyx page connects to a
  // remotely reachable OAR (plain http would be mixed content).
  let https: { key: Buffer; cert: Buffer } | undefined;
  if (cfg.tlsCert && cfg.tlsKey) {
    https = {
      key: readFileSync(cfg.tlsKey),
      cert: readFileSync(cfg.tlsCert),
    };
  }
  const app = Fastify({ logger: false, disableRequestLogging: true, ...(https ? { https } : {}) });
  const deps: OarDeps = {
    cfg,
    jobs,
    sessions,
    events,
    engine,
    subagents,
    startedAt: Date.now(),
  };
  registerRoutes(app, deps);
  return {
    app,
    deps,
    db,
    engine,
    async close() {
      engine.shutdown();
      await app.close();
      db.close();
    },
  };
}
