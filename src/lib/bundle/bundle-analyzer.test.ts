import { describe, expect, it } from "vitest";
import {
  identifyBundle,
  detectFrameworks,
  detectSourceMapRef,
  parseSourceMap,
  findWebpackModules,
  findRoutes,
  findApiEndpoints,
  findAssetRefs,
  scanSecrets,
  analyzeBundle,
} from "./analyzer";
import { planTask } from "../planning/task-planner";
import { deploymentChecklist, parseInspectResult } from "../planning/fullstack-inspect";

const enc = (s: string) => new TextEncoder().encode(s);

describe("bundle inventory", () => {
  it("identifies javascript + minification", () => {
    const longLine = "var a=1;" + "x".repeat(900);
    const inv = identifyBundle(enc(longLine), longLine);
    expect(inv.looksLike).toBe("javascript");
    expect(inv.minified).toBe(true);
  });

  it("identifies gzip and wasm containers by magic bytes", () => {
    const gz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
    expect(identifyBundle(gz, "").looksLike).toBe("gzip");
    const wasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01]);
    expect(identifyBundle(wasm, "").looksLike).toBe("wasm");
  });
});

describe("framework + source map detection", () => {
  it("detects react + webpack from signatures", () => {
    const hits = detectFrameworks('var r=React.createElement("div");__webpack_require__(0);');
    const names = hits.map((h) => h.name);
    expect(names).toContain("react");
    expect(names).toContain("webpack");
  });

  it("detects the sourceMappingURL comment", () => {
    expect(detectSourceMapRef("//# sourceMappingURL=app.js.map")).toBe("app.js.map");
    expect(detectSourceMapRef("no map here")).toBeNull();
  });

  it("parses source maps and reports sourcesContent honestly", () => {
    const withContent = JSON.stringify({ version: 3, sources: ["src/app.tsx", "src/lib/util.ts"], sourcesContent: ["x", "y"] });
    expect(parseSourceMap(withContent).hasSourcesContent).toBe(true);
    const namesOnly = JSON.stringify({ version: 3, sources: ["src/app.tsx"], sourcesContent: [] });
    expect(parseSourceMap(namesOnly).hasSourcesContent).toBe(false);
  });
});

describe("module boundaries, routes, endpoints, assets, secrets", () => {
  const bundle = [
    'var __webpack_require__=function(r){return r};',
    '(window.webpackJsonp=window.webpackJsonp||[]).push([[1],{',
    "0:function(e,t,n){e.exports='src/components/App.tsx'},",
    "1:function(e,t,n){e.exports='node_modules/react-dom/index.js'},",
    "2:function(e,t){return e}}]);",
    'createApp({template:"<div class=\\"flex items-center gap-4\\">"})',
    'fetch("/api/users",{method:"POST"});axios.get("/api/v2/items");',
    'var img="/static/logo.8f3a.png";var f="/fonts/inter.woff2";',
    'AKIAIOSFODNN7EXAMPLE',
    'ghp_AAAAABBBBBCCCCCDDDDDEEEEEFFFFFGGGGGHH',
    'path:"/dashboard",to:"/settings"',
    '//# sourceMappingURL=app.js.map',
  ].join("\n");

  it("counts webpack modules and hints names", () => {
    const mods = findWebpackModules(bundle);
    expect(mods.count).toBeGreaterThanOrEqual(2);
    expect(mods.sample.some((s) => s.hint.includes("src/"))).toBe(true);
  });

  it("finds routes and API endpoints", () => {
    expect(findRoutes(bundle)).toContain("/dashboard");
    expect(findApiEndpoints(bundle)).toContain("/api/users");
  });

  it("maps asset references", () => {
    expect(findAssetRefs(bundle)).toContain("/static/logo.8f3a.png");
  });

  it("DETECTS but REDACTS secrets", () => {
    const secrets = scanSecrets(bundle);
    const types = secrets.map((s) => s.type);
    expect(types).toContain("aws-access-key");
    expect(types).toContain("github-token");
    for (const s of secrets) {
      expect(s.location).toContain("redacted");
      expect(JSON.stringify(s)).not.toContain("AKIAIOSFODNN7EXAMPLE");
    }
  });

  it("assembles the report with the honesty block", () => {
    const report = analyzeBundle({ file: "app.js", bytes: enc(bundle), text: bundle });
    expect(report.honesty.source_recovered).toBe(false);
    expect(report.honesty.reconstruction).toBe("approximate-behavior");
    const recovered = analyzeBundle({
      file: "app.js",
      bytes: enc(bundle),
      text: bundle,
      sourceMapJson: JSON.stringify({ version: 3, sources: ["a.ts"], sourcesContent: ["x"] }),
    });
    expect(recovered.honesty.source_recovered).toBe(true);
    expect(recovered.honesty.reconstruction).toBe("original-source");
    expect(report.security.authorization_note).toMatch(/authorized/i);
  });
});

describe("task planning (PRD §6.1)", () => {
  it("classifies a screenshot reconstruction with full verification criteria", () => {
    const plan = planTask("recreate this dashboard screenshot as a working website and fix visual differences");
    expect(plan.category).toBe("visual-reconstruction");
    expect(plan.requiredTools).toContain("visual_intelligence");
    expect(plan.verificationCriteria.length).toBeGreaterThan(0);
    expect(plan.executionPlan).not.toBeNull();
    expect(plan.executionPlan!.length).toBeGreaterThanOrEqual(5);
  });

  it("complex full-stack tasks get an execution plan; simple ones do not", () => {
    expect(planTask("fix the typo in index.html").executionPlan).toBeNull();
    expect(planTask("Build a complete full-stack app with frontend, API, database, then deploy it end-to-end and test it").executionPlan).not.toBeNull();
  });

  it("deployment checklist keeps the four states distinct", () => {
    const cl = deploymentChecklist();
    expect(Object.keys(cl.states)).toEqual(["localSuccess", "buildSuccess", "deploymentSuccess", "verifiedProduction"]);
    expect(cl.rule).toContain("Never report a later state");
  });

  it("parses project inspection output with all sections", () => {
    const out = {
      root: "/home/user", structure: { dirs: ["src"], fileCount: 10, topFiles: ["package.json"] },
      frameworks: { frontend: ["react"], backend: [], styling: ["tailwindcss"] },
      dependencies: { react: "18" },
      boundaries: { frontendPaths: ["src/app/page.tsx"], backendPaths: ["src/app/api/route.ts"], note: "x" },
      apiContracts: [{ path: "/api", hint: "GET" }],
      database: { detected: ["prisma"], schemaFiles: ["prisma/schema.prisma"], migrationsDir: null },
      envVars: { names: ["DATABASE_URL"], note: "names only" },
      build: { commands: { build: "next build" }, packageManager: "npm" },
      testCommands: ["npm run test"], observedAt: "",
    };
    const parsed = parseInspectResult(JSON.stringify(out));
    expect(parsed.database.detected).toEqual(["prisma"]);
    expect(() => parseInspectResult('{"structure": null}')).toThrow();
  });
});
