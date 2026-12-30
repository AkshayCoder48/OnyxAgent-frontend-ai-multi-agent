"use client";

import { useLocale } from "next-intl";
import { defaultLocale, locales, type Locale } from "../i18n";

/**
 * Provider-safe locale hook (2026-12-21 locale fix).
 *
 * next-intl's useLocale() throws when a component renders OUTSIDE
 * NextIntlClientProvider — which is exactly what happens in unit tests
 * (vitest renders ChatContainer bare) and in any edge mount. Every
 * hardcoded "/en/…" route in the app is being migrated to
 * `/${locale}/…`; this hook keeps those mounts working and defaults
 * gracefully instead of crashing the tree.
 */
export function useAppLocale(): Locale {
  try {
    const l = useLocale();
    if (l && (locales as readonly string[]).includes(l)) return l as Locale;
    return defaultLocale;
  } catch {
    return defaultLocale;
  }
}
