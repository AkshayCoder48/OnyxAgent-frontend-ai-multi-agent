"use client";

import { SectionSecurity } from "@/components/settings/section-security";
import { OarRuntimeSection } from "@/components/settings/oar-runtime-section";
import { E2bRunnerSection } from "@/components/settings/e2b-runner-section";
import { SectionCard } from "@/components/settings/settings-section";

/**
 * Security & Privacy settings (2026-12-21) — the canonical route for the
 * app's protection posture and privacy controls: server-key gate status,
 * credential storage posture, the privacy lock screen, hidden-chat
 * overview and the factory-reset danger zone.
 *
 * 2026-12-28: the Onyx Agent Runtime (OAR) configuration lives here too —
 * it is a privacy decision (the agent runs on the user's OWN device, not
 * in the cloud), so its URL/token/architecture controls belong with the
 * other security surfaces, not under Sandbox & Workers.
 */
export default function SecuritySettingsPage() {
  return (
    <div className="space-y-6">
      <SectionCard
        title="Security & privacy"
        description="Protection status for this deployment, the privacy lock screen, and local data controls."
      >
        <SectionSecurity />
      </SectionCard>
      <OarRuntimeSection />
      <E2bRunnerSection />
    </div>
  );
}
