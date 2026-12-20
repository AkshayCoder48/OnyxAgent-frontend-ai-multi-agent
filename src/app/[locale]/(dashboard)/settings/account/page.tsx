import { redirect } from "next/navigation";

export default async function AccountPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  // (2026-12-21) Locale-aware redirect — the hardcoded /en yanked Polish
  // users onto the English tree.
  const { locale } = await params;
  redirect(`/${locale}/settings/config`);
}
