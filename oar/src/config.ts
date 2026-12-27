/**
 * OAR configuration — every knob is an environment variable so the runtime
 * deploys as a single self-contained Node.js service (no Vercel, no
 * Cloudflare, no Redis). Sensible defaults let the bundled `server`
 * launcher start it with zero configuration for local use.
 */
export interface OarConfig {
  /** TCP port the HTTP + SSE server binds (default 8787 — matches the
   * Onyx settings examples). */
  port: number;
  /** Bind address (default 127.0.0.1 — safe. The `server` launcher sets
   * 0.0.0.0 so other devices on the LAN can reach it; that is only safe
   * because the launcher always provisions a bearer token). */
  host: string;
  /** Shared secret. Presented either as an HMAC-SHA256 signature
   * (server-to-server) or as an `Authorization: Bearer` token (the local
   * streaming proxy model — the Onyx web UI talking to your device).
   * When unset at boot the server GENERATES one, persists it to
   * <dataDir>/auth-token and prints it — OAR never runs unauthenticated
   * by accident (OAR_ALLOW_NO_AUTH=1 is the explicit local-dev opt-out). */
  sharedSecret: string | null;
  /** SQLite file path (OAR's own durable store; independent of any Onyx
   * database — the reference Vercel deployment has none). */
  dataDir: string;
  /** Allowed browser origin for direct connections (the Onyx app's
   * origin, e.g. https://onyx.example.com). When unset, CORS echoes the
   * request origin — safe because auth is token-based, not cookie-based. */
  allowedOrigin: string | null;
  /** Viewer token lifetime in ms (job-scoped browser SSE auth). */
  viewerTokenTtlMs: number;
  /** Sandbox event tail interval in ms — how often OAR reads the runner's
   * append-only events.jsonl. This is a read of real state, never an
   * artificial pacing mechanism; the runner appends every provider chunk. */
  tailIntervalMs: number;
  /** Job heartbeat interval in ms (job.heartbeat events while RUNNING). */
  heartbeatIntervalMs: number;
  /** Max concurrent running jobs (the embedded queue holds the rest). */
  maxConcurrentJobs: number;
  /** E2B API key — server-side default; a per-job key in the submission
   * (the app's browser vault, same BYOK trust model as today) wins. */
  e2bApiKey: string | null;
  /** E2B sandbox template id (matches the app's optional template). */
  e2bTemplateId: string | null;
  /** Runner watchdog: a job whose sandbox produces no event progress for
   * this long AND whose runner heartbeat is stale is reconciled. */
  staleProgressMs: number;
  /** TLS certificate + key (PEM paths). When BOTH are set the server
   * speaks HTTPS — required when the Onyx page itself is served over
   * HTTPS and you connect from another device (plain http:// to a LAN IP
   * is blocked as mixed content; http://localhost is the one exception
   * some browsers allow). */
  tlsCert: string | null;
  tlsKey: string | null;
}

function num(v: string | undefined, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): OarConfig {
  return {
    port: num(env.OAR_PORT, 8787),
    host: env.OAR_HOST?.trim() || "127.0.0.1",
    sharedSecret: env.OAR_SHARED_SECRET?.trim() || env.OAR_TOKEN?.trim() || null,
    dataDir: env.OAR_DATA_DIR?.trim() || "./oar-data",
    allowedOrigin: env.OAR_ALLOWED_ORIGIN?.trim() || null,
    viewerTokenTtlMs: num(env.OAR_VIEWER_TOKEN_TTL_MS, 12 * 60 * 60 * 1000),
    tailIntervalMs: num(env.OAR_TAIL_INTERVAL_MS, 400),
    heartbeatIntervalMs: num(env.OAR_HEARTBEAT_INTERVAL_MS, 10_000),
    maxConcurrentJobs: num(env.OAR_MAX_CONCURRENT_JOBS, 4),
    e2bApiKey: env.E2B_API_KEY?.trim() || null,
    e2bTemplateId: env.E2B_TEMPLATE_ID?.trim() || null,
    staleProgressMs: num(env.OAR_STALE_PROGRESS_MS, 45 * 60 * 1000),
    tlsCert: env.OAR_TLS_CERT?.trim() || null,
    tlsKey: env.OAR_TLS_KEY?.trim() || null,
  };
}

/** The runtime refuses to boot without auth in anything but explicit
 * local-dev mode — see server/index.ts (which auto-generates a token
 * before giving up, so this only fires on real misconfiguration). */
export function authRequired(cfg: OarConfig): boolean {
  return !cfg.sharedSecret && process.env.OAR_ALLOW_NO_AUTH !== "1";
}
