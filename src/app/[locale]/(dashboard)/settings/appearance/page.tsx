"use client";

import { SectionAppearance } from "@/components/settings/section-appearance";
import { SectionCard } from "@/components/settings/settings-section";

/**
 * Appearance settings — the canonical route for the app's appearance
 * (PRD §1 + 2026-12-23 §7/§8). One surface, shared with the in-app settings
 * tab: the contrast-safe background colour picker (the THEME follows the
 * background's luminance automatically — no theme picker), the glow colour,
 * the orb glow intensity slider, reset and font size.
 */
export default function AppearanceSettingsPage() {
  return (
    <div className="space-y-6">
      <SectionCard
        title="Appearance"
        description="Background colour, glow, orb intensity and interface scaling — components adapt automatically."
      >
        <SectionAppearance />
      </SectionCard>
    </div>
  );
}
