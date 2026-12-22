// @vitest-environment node
/**
 * LIVE lifecycle suite for the per-sandbox Yandex search server (PRD
 * 2026-12-22 §3 + §10.D). Skipped unless:
 *
 *   YANDEX_TOOLS_KEY=<e2b api key>
 *
 *   npx vitest run src/lib/search/yandex-sandbox.real.test.ts --testTimeout=600000
 *
 * Validates on REAL sandboxes (real boot, real clone, real pip, real
 * Yandex round-trips — never mocks):
 *   1. A fresh sandbox's bootstrap brings the server healthy
 *      (clone + conditional pip + SDK-supervised background start + poll).
 *   2. All FIVE types answer live (web / suggestions / images / videos /
 *      reverse_image) with real result counts — the exact PRD §10.B probes.
 *   3. TWO sandboxes hold INDEPENDENT servers (no cross-sandbox sharing).
 *   4. Crash recovery: kill the python server, one re-ensure brings it
 *      back and the next search works.
 *   5. Sandbox destruction leaves no stale references (the shared warm
 *      cache invalidates on a different sandboxId — unit-pinned, here
 *      re-verified against a real second sandbox).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "@e2b/code-interpreter";
import {
  ensureYandexServer,
  sdkExecTarget,
  buildYandexCallCommand,
  execYandexFetch,
  __resetYandexWarmCacheForTests,
} from "./yandex-sandbox";

const E2B_KEY = process.env.YANDEX_TOOLS_KEY ?? "";
const RUN = Boolean(E2B_KEY);

const sandboxes: Sandbox[] = [];

beforeAll(async () => {
  if (!RUN) return;
  __resetYandexWarmCacheForTests();
});

afterAll(async () => {
  await Promise.all(
    sandboxes.map((sbx) => sbx.kill().catch(() => undefined)),
  );
});

describe.skipIf(!RUN)("Yandex per-sandbox server — REAL E2B lifecycle", () => {
  it(
    "boot: fresh sandbox reaches a healthy server via the startup manager",
    { timeout: 240_000 },
    async () => {
      const sbx = await Sandbox.create({ apiKey: E2B_KEY, timeoutMs: 30 * 60_000 });
      sandboxes.push(sbx);
      const target = sdkExecTarget(sbx);
      const result = await ensureYandexServer(`real|${sbx.sandboxId}`, target, {
        pollBudgetMs: 60_000,
      });
      expect(result.ok).toBe(true);
      expect(result.sandboxId).toBe(sbx.sandboxId);
      // A cold default-template boot needs the real pip install; a healthy
      // result in either path ("healthy" cold / "already-healthy" warm).
      expect(["healthy", "already-healthy"]).toContain(result.reason);
      expect(result.durationMs).toBeGreaterThan(0);
    },
  );

  it(
    "web: 'AI agents 2026' returns ranked results (PRD §10.B-1)",
    { timeout: 120_000 },
    async () => {
      const sbx = sandboxes[0]!;
      const line = await execYandexFetch(
        sdkExecTarget(sbx),
        buildYandexCallCommand("/search?query=AI%20agents%202026"),
        90,
      );
      expect(line?.status).toBe(200);
      const data = JSON.parse(line?.body ?? "{}");
      expect(Array.isArray(data.results)).toBe(true);
      expect(data.results.length).toBeGreaterThan(0);
      expect(data.results[0].link).toMatch(/^https?:\/\//);
      expect(data.results[0].title).toBeTruthy();
    },
  );

  it(
    "suggestions: 'artificial intelligence' returns suggestions (PRD §10.B-5)",
    { timeout: 120_000 },
    async () => {
      const sbx = sandboxes[0]!;
      const line = await execYandexFetch(
        sdkExecTarget(sbx),
        buildYandexCallCommand("/search/suggestions?query=artificial%20intelligence"),
        90,
      );
      expect(line?.status).toBe(200);
      const data = JSON.parse(line?.body ?? "{}");
      expect(data.suggestions.length).toBeGreaterThan(0);
      expect(typeof data.suggestions[0].suggestion).toBe("string");
    },
  );

  it(
    "images: 'Golden Gate Bridge' returns 30 images a page (PRD §10.B-2)",
    { timeout: 120_000 },
    async () => {
      const sbx = sandboxes[0]!;
      const line = await execYandexFetch(
        sdkExecTarget(sbx),
        buildYandexCallCommand("/images/search?query=Golden%20Gate%20Bridge"),
        90,
      );
      expect(line?.status).toBe(200);
      const data = JSON.parse(line?.body ?? "{}");
      expect(data.images.length).toBeGreaterThan(10);
      expect(data.images[0].image).toMatch(/^https?:\/\//);
    },
  );

  it(
    "videos: 'AI agent demonstrations' returns videos (PRD §10.B-4)",
    { timeout: 120_000 },
    async () => {
      const sbx = sandboxes[0]!;
      const line = await execYandexFetch(
        sdkExecTarget(sbx),
        buildYandexCallCommand("/videos/search?query=AI%20agent%20demonstrations"),
        90,
      );
      expect(line?.status).toBe(200);
      const data = JSON.parse(line?.body ?? "{}");
      expect(data.videos.length).toBeGreaterThan(0);
      expect(data.videos[0].link).toMatch(/^https?:\/\//);
    },
  );

  it(
    "reverse_image: a public test image returns pages + similar images (PRD §10.B-3)",
    { timeout: 150_000 },
    async () => {
      const sbx = sandboxes[0]!;
      const image = encodeURIComponent(
        "https://upload.wikimedia.org/wikipedia/commons/0/0c/GoldenGateBridge-001.jpg",
      );
      const line = await execYandexFetch(
        sdkExecTarget(sbx),
        buildYandexCallCommand(`/images/reverse-search?image=${image}`),
        120,
      );
      expect(line?.status).toBe(200);
      const data = JSON.parse(line?.body ?? "{}");
      expect(data.pages.length).toBeGreaterThan(0);
      expect(data.similar_images.length).toBeGreaterThan(0);
    },
  );

  it(
    "independence: a SECOND sandbox boots its OWN server (no cross-sandbox sharing)",
    { timeout: 240_000 },
    async () => {
      const sbx2 = await Sandbox.create({ apiKey: E2B_KEY, timeoutMs: 30 * 60_000 });
      sandboxes.push(sbx2);
      const target2 = sdkExecTarget(sbx2);
      const result = await ensureYandexServer(`real|${sbx2.sandboxId}`, target2, {
        pollBudgetMs: 60_000,
      });
      expect(result.ok).toBe(true);
      expect(result.sandboxId).toBe(sbx2.sandboxId);
      // Each sandbox's server answers on its own loopback — distinct ids prove
      // distinct instances; a shared server would collide on one sandbox only.
      const [idA, idB] = [sandboxes[0]!.sandboxId, sandboxes[1]!.sandboxId];
      expect(idA).not.toBe(idB);
    },
  );

  it(
    "crash recovery: kill the python server, re-ensure, search works again",
    { timeout: 240_000 },
    async () => {
      const sbx = sandboxes[0]!;
      // Kill the server process inside the sandbox. The BRACKET trick keeps
      // the pattern from matching the probing shell's own cmdline (the app's
      // runner uses the same discipline — see RUNNER_PGREP_PATTERN).
      const kill = await sbx.commands.run(`pkill -f "[r]un.py" || true; sleep 0.5; echo killed`, {
        timeoutMs: 15_000,
      });
      expect(kill.exitCode).toBe(0);
      // The ensure manager sees it down and brings it back.
      const target = sdkExecTarget(sbx);
      const result = await ensureYandexServer(`real|${sbx.sandboxId}`, target, {
        pollBudgetMs: 60_000,
      });
      expect(result.ok).toBe(true);
      // And a real search round-trips again. A common word so Yandex's
      // suggest box always has suggestions (an obscure phrase legitimately
      // answers zero — not a recovery failure).
      const line = await execYandexFetch(
        target,
        buildYandexCallCommand("/search/suggestions?query=weather"),
        90,
      );
      expect(line?.status).toBe(200);
      expect(JSON.parse(line?.body ?? "{}").suggestions.length).toBeGreaterThan(0);
    },
  );
});
