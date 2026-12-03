# Preview signing keystore

`onyx-preview.jks` signs the preview APKs built by `.github/workflows/build-apk.yml`,
so every CI build upgrades cleanly over the previous one (same signature).
Password: `keystore-password.txt` (alias `onyx`).

> **Task 40 note:** the ORIGINAL preview keystore was lost to a sandbox
> recycle, so this one was regenerated (2026-12-03, same alias + password).
> It starts a NEW signature chain — Android refuses cross-signature
> upgrades, so **uninstall any older APK (≤ v3 / 1.1.0, the retired Expo
> port) before installing v4**. From v4 on, upgrades are clean again.

This is a PREVIEW keystore committed for convenience in a private repo.
For Google Play, generate your own upload key and keep it OUT of the repo.
