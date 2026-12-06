package dev.polyforge.android

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.GeolocationPermissions
import android.webkit.HttpAuthHandler
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.browser.customtabs.CustomTabsIntent
import java.security.cert.X509Certificate
import java.util.concurrent.atomic.AtomicReference

/**
 * B4 (#307): a host's preview (dev.31 PREVIEW: the station forwards /preview/<port>/ to a dev server inside it) in the
 * app's own screen, as the Mac app opens one in a window of its own (client/src/main/index.ts openPreview). A Custom Tab
 * had no login (the host asked for one again) and, through the embedded Tailscale node, no way to the host at all.
 *
 * Its own WebView: the global CookieManager gives it the host page's login, and the embedded node's proxy override
 * applies process-wide. No bridge is attached (the dev server's page is not the host's page), no file access, no
 * permission, no new window. It stays on that host's /preview/ pages (Origins.isPreviewPage); another http(s) link goes
 * to a Custom Tab, anything else is refused. A host paired with its own CA is verified as the host page is
 * (WebShell.verifyPinned). Back goes back in its history, then closes it. Not exported: only MainActivity starts it, and
 * the request travels in memory (`pending`), never in the intent.
 */
class PreviewActivity : ComponentActivity() {
    /** What MainActivity.openPreview hands over: the preview's URL, its host's origin and that host's pinned CA. */
    class Request(val url: String, val origin: String, val ca: X509Certificate?)

    private var view: WebView? = null
    private lateinit var origin: String
    private var ca: X509Certificate? = null
    private val main = Handler(Looper.getMainLooper())
    /** 407s of the embedded node's proxy answered for this screen (a wrong credential must not loop). */
    private var proxyAuths = 0

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val r = pending.getAndSet(null) ?: run { finish(); return } // recreated after the process died: nothing to show
        origin = r.origin; ca = r.ca
        val w = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.setSupportMultipleWindows(false)
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setGeolocationEnabled(false)
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.mediaPlaybackRequiresUserGesture = true
            webViewClient = Client()
            webChromeClient = Chrome()
        }
        view = w
        setContentView(FrameLayout(this).apply {
            fitsSystemWindows = true
            addView(w, ViewGroup.LayoutParams(-1, -1))
        })
        onBackPressedDispatcher.addCallback(this) { if (w.canGoBack()) w.goBack() else finish() }
        Log.i(TAG, "preview opened")
        w.loadUrl(r.url)
    }

    override fun onDestroy() {
        view?.destroy()
        view = null
        super.onDestroy()
    }

    inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (Origins.isPreviewPage(origin, url)) return false
            if (request.isForMainFrame && Origins.externalAllowed(url)) openExternalLink(this@PreviewActivity, url)
            Log.i(TAG, "preview: navigation kept out")
            return true
        }

        override fun onReceivedSslError(v: WebView, handler: SslErrorHandler, error: SslError) {
            val pinned = ca
            val leaf = if (pinned != null && Origins.origin(WebShell.httpForm(error.url)) == origin) WebShell.leafOf(error) else null
            if (pinned == null || leaf == null) { handler.cancel(); return }
            WebShell.verifyPinned(origin, leaf, pinned, main) { verdict ->
                if (verdict == PinnedCa.Verdict.TRUSTED) handler.proceed() else handler.cancel()
            }
        }

        /**
         * The app's WebViews share one render process: when it goes (the preview ran out of memory, the system reclaimed
         * it) a client answering false takes the whole app down, WebShell's recovery of the host page included. The
         * preview is not restored: this screen lets go of its WebView and closes.
         */
        override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.i(TAG, "preview: render process gone (crash=${detail.didCrash()}), closed")
            (v.parent as? ViewGroup)?.removeView(v)
            v.destroy()
            if (view === v) view = null
            finish()
            return true
        }

        /** The embedded node's local proxy (realm "polyforge" on 127.0.0.1), as WebShell answers it; nothing else. */
        override fun onReceivedHttpAuthRequest(v: WebView, handler: HttpAuthHandler, host: String, realm: String) {
            val cred = EmbeddedTs.webProxyCredential(host, realm)
            if (cred != null && proxyAuths++ < 3) handler.proceed(cred.first, cred.second) else handler.cancel()
        }
    }

    inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) = request.deny()

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) =
            callback.invoke(origin, false, false)
    }

    companion object {
        const val TAG = "PF-SHELL"
        private val pending = AtomicReference<Request?>(null)

        /** Opens `r` in a new preview screen over `from`. */
        fun open(from: Activity, r: Request) {
            pending.set(r)
            from.startActivity(Intent(from, PreviewActivity::class.java))
        }
    }
}

/** A link the app does not keep (the host page's, a preview's): a Custom Tab, else any browser. */
fun openExternalLink(from: Activity, url: String) {
    val uri = Uri.parse(url)
    try { CustomTabsIntent.Builder().build().launchUrl(from, uri) } catch (_: ActivityNotFoundException) {
        try { from.startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: ActivityNotFoundException) { }
    }
}
