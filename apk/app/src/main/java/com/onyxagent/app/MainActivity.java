package com.onyxagent.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Environment;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * OnyxAgent web shell (Task 40) — the whole native app.
 *
 * One Activity, one WebView, zero dependencies. It loads the deployed web
 * app (R.string.web_app_url) and gets out of the way: the web app IS the
 * app. The shell only handles what a browser tab gives a web app for
 * free: file uploads, downloads, external links, JS dialogs, the back
 * button, offline fallback and renderer-crash recovery.
 *
 * Why not nitro-ui (margelo/nitro-ui): it renders NATIVE UIKit/Android
 * views from React — it has no WebView component, so it cannot host an
 * existing web app. Using it would mean rewriting the UI natively (the
 * retired Expo parity-port approach), which is exactly what this task
 * was told NOT to do.
 */
public class MainActivity extends Activity {

    private static final int FILE_CHOOSER_REQUEST = 40_01;

    private WebView web;
    private ValueCallback<Uri[]> filePathCallback;

    private String appUrl() {
        return getString(R.string.web_app_url);
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        web = new WebView(this);
        web.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.setBackgroundColor(Color.parseColor("#000000"));
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        // IndexedDB + localStorage — the app's entire client store (Dexie).
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        // Security: never expose file/content URIs to remote pages.
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        // STREAMING TRANSPORT MARKER: append OnyxAgentShell to the UA so the
        // web app's streamingFetch() knows to run streaming requests over
        // XHR-onprogress. Android WebView buffers fetch() response bodies —
        // every SSE stream arrived as one final burst ("the completed thing
        // appears at once, no streaming") until this + the XHR lane landed.
        // The mobile layout is unaffected: the marker only extends the UA.
        s.setUserAgentString(s.getUserAgentString() + " OnyxAgentShell/1");
        // The web app is fully responsive — render it like a browser tab.
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        // The UA stays the WebView default (same mobile layout a Chrome tab
        // gets) — plus the OnyxAgentShell marker above, nothing more.

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        // Some auth providers redirect through their own domain — same as
        // a browser, third-party cookies are allowed.
        cookies.setAcceptThirdPartyCookies(web, true);

        web.setWebViewClient(new ShellWebViewClient());
        web.setWebChromeClient(new ShellChromeClient());
        web.setDownloadListener(this::download);

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
            if (web.getUrl() == null) web.loadUrl(appUrl());
        } else {
            web.loadUrl(appUrl());
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    protected void onResume() {
        super.onResume();
        CookieManager.getInstance().flush(); // keep cookies durable across restarts
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    /** Back = web history back; only leave the app at the end of history. */
    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    // ── Navigation ─────────────────────────────────────────────────────

    private class ShellWebViewClient extends WebViewClient {

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme();
            if ("http".equals(scheme) || "https".equals(scheme)) {
                Uri base = Uri.parse(appUrl());
                String host = uri.getHost() == null ? "" : uri.getHost();
                String baseHost = base.getHost() == null ? "" : base.getHost();
                // Same-origin stays in the app; everything else (docs,
                // GitHub, provider logins on other domains) is a browser tab.
                return !host.equals(baseHost);
            }
            // mailto:, tel:, intent:, market: … — hand to the system.
            openExternally(uri);
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            // Only a MAIN FRAME failure means "the app is unreachable";
            // a broken image or failed fetch must not blank the app.
            if (request.isForMainFrame()) {
                showOfflinePage();
            }
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // Never proceed past a bad certificate.
            handler.cancel();
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // The renderer died (OEM memory pressure) — restart the shell
            // instead of showing a dead black view.
            recreate();
            return true;
        }
    }

    private void openExternally(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception e) {
            Toast.makeText(this, "No app can open " + uri.getScheme(), Toast.LENGTH_SHORT).show();
        }
    }

    // ── Uploads, dialogs, permissions ─────────────────────────────────

    private class ShellChromeClient extends WebChromeClient {

        /** The composer's attach button → the system file picker. */
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                          FileChooserParams params) {
            if (filePathCallback != null) {
                filePathCallback.onReceiveValue(null);
            }
            filePathCallback = callback;
            try {
                startActivityForResult(params.createIntent(), FILE_CHOOSER_REQUEST);
            } catch (Exception e) {
                filePathCallback = null;
                return false;
            }
            return true;
        }

        @Override
        public boolean onJsAlert(WebView view, String url, String message, final android.webkit.JsResult result) {
            new AlertDialog.Builder(MainActivity.this)
                    .setMessage(message)
                    .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                    .setOnCancelListener(d -> result.cancel())
                    .show();
            return true;
        }

        @Override
        public boolean onJsConfirm(WebView view, String url, String message, final android.webkit.JsResult result) {
            new AlertDialog.Builder(MainActivity.this)
                    .setMessage(message)
                    .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                    .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                    .setOnCancelListener(d -> result.cancel())
                    .show();
            return true;
        }

        @Override
        public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
            // The web app does not use geolocation; deny quietly.
            cb.invoke(origin, false, false);
        }

        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            runOnUiThread(() -> request.deny());
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST) {
            Uri[] files = null;
            if (resultCode == RESULT_OK && data != null) {
                files = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            }
            if (filePathCallback != null) {
                filePathCallback.onReceiveValue(files);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    // ── Downloads ─────────────────────────────────────────────────────

    private void download(String url, String userAgent, String contentDisposition,
                          String mimeType, long contentLength) {
        try {
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            // Authenticated downloads (send_file and friends) need the
            // session cookie along.
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) req.addRequestHeader("Cookie", cookie);
            DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (dm != null) {
                dm.enqueue(req);
                Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
                return;
            }
        } catch (Exception ignored) {
            // fall through to the browser
        }
        openExternally(Uri.parse(url));
    }

    // ── Offline fallback ──────────────────────────────────────────────

    /**
     * Load the bundled offline page with the app URL baked in, so its Retry
     * button does a real location change back into the app (and history
     * stays clean — the offline page replaces, not stacks).
     */
    private void showOfflinePage() {
        try {
            InputStream in = getAssets().open("offline.html");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            in.close();
            String html = out.toString(StandardCharsets.UTF_8.name())
                    .replace("{{APP_URL}}", appUrl());
            web.loadDataWithBaseURL(appUrl(), html, "text/html", "utf-8", appUrl());
        } catch (IOException e) {
            web.loadUrl("about:blank");
        }
    }
}
