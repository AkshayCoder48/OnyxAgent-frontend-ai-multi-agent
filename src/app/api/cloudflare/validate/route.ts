// The connect route's POST handler with its OWN literal segment config.
// Next.js (Turbopack) statically analyzes `runtime` / `dynamic` and cannot
// follow re-exports — the Vercel build failed on the previous
// `export { POST, runtime, dynamic } from "../connect/route"` line
// (2026-12-24). Config literals mirror ../connect/route exactly.
export { POST } from "../connect/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
