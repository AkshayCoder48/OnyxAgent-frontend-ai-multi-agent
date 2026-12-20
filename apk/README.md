# OnyxAgent — Android APK (the web app, wrapped)

This directory ships the SAME web app as an Android APK — **without
touching the web app's code**. It is a ~400-line, zero-dependency Android
shell (one `Activity`, one `WebView`) that loads the deployed web app, so
the APK is always exactly what the live deployment serves. The web app IS
the app; the shell only provides what a browser tab gives it for free:

- JavaScript + IndexedDB/localStorage (the app's Dexie store), cookies incl. third-party (provider logins)
- file uploads (the composer's attach button → system file picker), downloads (DownloadManager, session cookie forwarded)
- external links open in the browser; the app's own origin stays in the shell
- back button = web history back; JS `alert`/`confirm` dialogs
- an offline page with a working Retry, renderer-crash recovery, and a black launch chrome matching the app's canvas

## Why not nitro-ui?

[margelo/nitro-ui](https://github.com/margelo/nitro-ui) builds **native**
iOS/Android apps — it renders real UIKit/Android views from React via
Nitro bindings. It has **no WebView component and no web-hosting story**
(checked: its 18 packages contain no web/webview/browser package, and its
docs describe only native screens). "Converting" the web app with
nitro-ui would mean rewriting the UI natively — the retired Expo
parity-port approach that permanently lagged the web app. The WebView
shell is the route that truly keeps the web app untouched.

## Build

GitHub Actions builds it — **Actions → "Android APK (web shell)" → Run
workflow** (or push a change under `apk/`). The workflow produces the
signed artifact `OnyxAgent-<version>-android-v<n>.apk`.

Locally:

```sh
cd apk
gradle assembleRelease          # needs JDK 17 + ANDROID_HOME
adb install app/build/outputs/apk/release/app-release.apk
```

## Point it at your own deployment

The default URL is the reference deployment. Override it at build time —
no code edits:

```sh
gradle assembleRelease -PwebAppUrl=https://your-deployment.vercel.app
```

or pass it as the `web_app_url` input on the workflow's Run page.

## Notes

- `applicationId` `com.onyxagent.app`, continuing the old Expo port's
  numbering (v4 / 1.2.0). The old port (≤ v3) was a separate React Native
  rewrite that had to be kept up by hand; this shell replaces it.
- The preview keystore under `android-signing/` was regenerated for v4
  (the original was lost) — uninstall ≤ v3 first; from v4 on upgrades are
  clean. See `android-signing/README.md`.
- minSdk 26 (Android 8.0): WebView auto-updates via Play, so the runtime
  tracks Chrome's engine without shipping one.
