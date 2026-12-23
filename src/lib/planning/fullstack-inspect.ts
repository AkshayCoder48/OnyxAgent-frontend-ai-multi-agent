/**
 * FULL-STACK PROJECT UNDERSTANDING (PRD §3.5 + §3.4) — inspect the ACTUAL
 * project before major changes: directory structure, frameworks and
 * dependencies, frontend/backend boundaries, API contracts, database
 * architecture, env var NAMES (never values), build/test process. Runs as
 * one Python scan in the sandbox; the TS layer types + enriches it.
 *
 * The deployment checklist (§3.4) keeps four states strictly separate:
 * local success / successful build / successful deployment / verified
 * production availability — never interchangeable.
 */

export interface ProjectUnderstanding {
  root: string;
  structure: { dirs: string[]; fileCount: number; topFiles: string[] };
  frameworks: { frontend: string[]; backend: string[]; styling: string[] };
  dependencies: Record<string, string>;
  boundaries: { frontendPaths: string[]; backendPaths: string[]; note: string };
  apiContracts: { path: string; hint: string }[];
  database: { detected: string[]; schemaFiles: string[]; migrationsDir: string | null };
  envVars: { names: string[]; note: string };
  build: { commands: Record<string, string>; packageManager: string };
  testCommands: string[];
  observedAt: string;
}

export function buildInspectScript(root = "/home/user"): string {
  const R = JSON.stringify(root);
  return `import json, os, re, glob

ROOT = ${R}
out = {
    "root": ROOT,
    "structure": {"dirs": [], "fileCount": 0, "topFiles": []},
    "frameworks": {"frontend": [], "backend": [], "styling": []},
    "dependencies": {},
    "boundaries": {"frontendPaths": [], "backendPaths": [], "note": ""},
    "apiContracts": [],
    "database": {"detected": [], "schemaFiles": [], "migrationsDir": None},
    "envVars": {"names": [], "note": "names only — values never read"},
    "build": {"commands": {}, "packageManager": "npm"},
    "testCommands": [],
    "observedAt": "",
}

def read_json(p):
    try:
        with open(p, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None

pkg = read_json(os.path.join(ROOT, "package.json"))
if pkg:
    scripts = pkg.get("scripts") or {}
    out["build"]["commands"] = {k: str(v) for k, v in scripts.items() if any(t in k for t in ("build", "dev", "start", "test", "lint"))}
    out["dependencies"] = {k: str(v) for k, v in (pkg.get("dependencies") or {}).items()}
    deps = set(out["dependencies"]) | set((pkg.get("devDependencies") or {}).keys())
    for name, bucket in [
        ("react", "frontend"), ("next", "frontend"), ("vue", "frontend"), ("svelte", "frontend"),
        ("astro", "frontend"), ("three", "frontend"),
        ("express", "backend"), ("fastify", "backend"), ("koa", "backend"), ("hono", "backend"),
        ("prisma", "backend"), ("@prisma/client", "backend"), ("drizzle-orm", "backend"),
        ("tailwindcss", "styling"), ("sass", "styling"), ("styled-components", "styling"),
    ]:
        if name in deps:
            out["frameworks"][bucket].append(name)
    if "next" in deps:
        out["boundaries"]["note"] = "Next.js — app/ pages may colocate API routes (route.ts) with frontend; API boundary is the route handler layer."
    elif "express" in deps or "fastify" in deps or "koa" in deps or "hono" in deps:
        out["boundaries"]["note"] = "Separate server package detected — frontend and backend live in distinct entry points."
    else:
        out["boundaries"]["note"] = "No explicit server framework detected — static or client-only project unless a workspace build produces one."
    for k, v in out["build"]["commands"].items():
        if "test" in k:
            out["testCommands"].append("npm run " + k)
    if "bun.lock" in os.listdir(ROOT):
        out["build"]["packageManager"] = "bun"
    elif "pnpm-lock.yaml" in os.listdir(ROOT):
        out["build"]["packageManager"] = "pnpm"
    elif "yarn.lock" in os.listdir(ROOT):
        out["build"]["packageManager"] = "yarn"

# structure walk (bounded)
file_count = 0
top_dirs = set()
top_files = []
SKIP = {".git", "node_modules", ".next", "dist", "build", ".cache", "__pycache__", ".onyx", ".venv"}
for dirpath, dirs, files in os.walk(ROOT):
    dirs[:] = [d for d in dirs if d not in SKIP]
    rel = os.path.relpath(dirpath, ROOT)
    if rel.startswith(".") or rel.count(os.sep) > 3:
        dirs[:] = []
        continue
    for d in dirs:
        if rel == ".":
            top_dirs.add(d)
    for f in files:
        file_count += 1
        if rel == "." and len(top_files) < 30:
            top_files.append(f)
    if file_count > 5000:
        break
out["structure"] = {"dirs": sorted(top_dirs)[:40], "fileCount": file_count, "topFiles": top_files}

# boundaries
for pat, bucket in [
    ("src/app/**/route.ts", "backend"), ("src/app/api/**", "backend"), ("src/pages/api/**", "backend"),
    ("server/**/*.ts", "backend"), ("app/api/**", "backend"),
    ("src/components/**", "frontend"), ("src/app/**/page.tsx", "frontend"), ("src/pages/**", "frontend"),
    ("src/views/**", "frontend"), ("app/**", "frontend"),
]:
    hits = glob.glob(os.path.join(ROOT, pat), recursive=True)[:10]
    for h in hits:
        out["boundaries"][bucket + "Paths"].append(os.path.relpath(h, ROOT))

# API contracts — route files + REST-looking patterns in source
route_files = []
for pat in ("src/app/**/route.ts", "src/app/api/**/route.ts", "src/pages/api/**/*.ts", "server/**/*.ts", "app/api/**/route.ts"):
    route_files.extend(glob.glob(os.path.join(ROOT, pat), recursive=True)[:25])
for rf in route_files[:25]:
    rel = os.path.relpath(rf, ROOT)
    methods = []
    try:
        src = open(rf, encoding="utf-8", errors="replace").read(4000)
        for m in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            if re.search(r"export\\s+async\\s+function\\s+%s|^%s\\b|['\\"]%s['\\"]" % (m, m, m), src, re.M):
                methods.append(m)
    except OSError:
        pass
    out["apiContracts"].append({"path": "/" + rel.replace(os.sep, "/").replace("src/app/", "").replace("/route.ts", "").replace("route.ts", ""), "hint": ",".join(methods) or "handler"})

# database
for pat, name in [("prisma/schema.prisma", "prisma"), ("**/schema.prisma", "prisma"), ("drizzle.config.ts", "drizzle"), ("**/*.sql", "sql"), ("db/**/*.db", "sqlite"), ("**/migrations/**", "migrations")]:
    for hit in glob.glob(os.path.join(ROOT, pat), recursive=True)[:5]:
        out["database"]["detected"].append(name)
        out["database"]["schemaFiles"].append(os.path.relpath(hit, ROOT))
        if "migrations" in hit and not out["database"]["migrationsDir"]:
            out["database"]["migrationsDir"] = os.path.relpath(os.path.dirname(hit), ROOT)
out["database"]["detected"] = sorted(set(out["database"]["detected"]))
out["database"]["schemaFiles"] = sorted(set(out["database"]["schemaFiles"]))[:10]

# env var NAMES only
for envf in (".env", ".env.local", ".env.example", ".env.production"):
    p = os.path.join(ROOT, envf)
    if os.path.exists(p):
        for line in open(p, encoding="utf-8", errors="replace"):
            m = re.match(r"^[A-Z0-9_]+=", line)
            if m:
                out["envVars"]["names"].append(m.group(0)[:-1])
out["envVars"]["names"] = sorted(set(out["envVars"]["names"]))[:40]

import datetime
out["observedAt"] = datetime.datetime.utcnow().isoformat() + "Z"
print(json.dumps(out))
`;
}

export function parseInspectResult(stdout: string): ProjectUnderstanding {
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error("project inspection produced no JSON");
  const parsed = JSON.parse(stdout.slice(start)) as ProjectUnderstanding;
  for (const key of ["structure", "frameworks", "boundaries", "apiContracts", "database", "envVars", "build"] as const) {
    if (!parsed[key]) throw new Error(`project inspection output missing '${key}'`);
  }
  return parsed;
}

/** The four deployment states — NEVER interchangeable (PRD §3.4). */
export interface DeploymentChecklist {
  states: {
    localSuccess: { label: string; howToVerify: string };
    buildSuccess: { label: string; howToVerify: string };
    deploymentSuccess: { label: string; howToVerify: string };
    verifiedProduction: { label: string; howToVerify: string };
  };
  rule: string;
}

export function deploymentChecklist(): DeploymentChecklist {
  return {
    states: {
      localSuccess: {
        label: "Runs locally (dev server)",
        howToVerify: "the dev server responds and the page renders (browser check), independent of a production build.",
      },
      buildSuccess: {
        label: "Build succeeds",
        howToVerify: "`build` command exits 0 — observe the actual exit code, do not infer from output text.",
      },
      deploymentSuccess: {
        label: "Deployment succeeded",
        howToVerify: "the deploy/preview URL is live and returns 200 — a local build is NOT a deployment.",
      },
      verifiedProduction: {
        label: "Verified in production",
        howToVerify: "the deployed app opened in a browser and key user flows verified against expected states.",
      },
    },
    rule: "Never report a later state when only an earlier one was verified. Report exactly which state you reached.",
  };
}
