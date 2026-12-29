
"use client";

import { E2BSandboxPanel } from "@/components/settings/e2b-sandbox-panel";

/**
 * The Sandbox tab — the E2B sandbox: the Linux execution engine behind the
 * terminal, code and file tools. All agent orchestration executes in the
 * browser (frontend-only architecture); the sandbox is a tool-execution
 * environment, nothing more.
 */
export function SectionSandbox() {
  return (
    <div className="space-y-6">
      <E2BSandboxPanel />
    </div>
  );
}
