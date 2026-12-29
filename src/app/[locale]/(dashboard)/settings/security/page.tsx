"use client";

import { SectionSecurity } from "@/components/settings/section-security";
import { SectionCard } from "@/components/settings/settings-section";

/**
 * Security & Privacy settings (2026-12-21) — the canonical route for the
 * app's protection posture and privacy controls: server-key gate status,
 * credential storage posture, the privacy lock screen, hidden-chat
 * overview and the factory-reset danger zone.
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
    </div>
  );
}
