package dev.polyforge.android

import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslCertificate
import android.net.http.SslError
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.MotionEvent
import android.view.ViewGroup
import android.webkit.GeolocationPermissions
import android.webkit.HttpAuthHandler
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ScriptHandler
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebViewCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayInputStream
import java.net.URI
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import kotlin.concurrent.thread

/**
 * The one WebView that shows the active host's page (plan §2.2): policies, the origin-restricted bridge (§2.3), the
 * back button's question to the page, the file chooser, renderer crashes and the blank-page check. Main thread only.
 */
class WebShell(private val activity: ComponentActivity, private val events: Events) {
    interface Events {
        /** The page lost its login (R401): log the device in again; `reply` exactly once. */
        fun reauth(reply: (Boolean) -> Unit)
        /** setThemeSource: `canvas` the page's canvas for a palette it picked (Bridge.Message.Theme), null when none. */
        fun theme(value: String, canvas: Int?)
        /**
         * The main frame did not load: `httpStatus` > 0 for an HTTP error page (403 on a tailnet host = D2), 0 for a
         * network/TLS error (`tls` true for a certificate refusal).
         */
        fun mainFrameFailed(message: String, httpStatus: Int, tls: Boolean)
        /** The main frame finished without an error (AND4: the recovery's reload budget ends). */
        fun pageLoaded()
        /** ANDLOAD: navigation `gen` of the page was issued (load, reload, a renderer restart, the page's own reload). */
        fun pageNavigation(gen: Int)
        /** The document of navigation `gen` exists: the bridge's hello, sent at document start by the shim. */
        fun pageDocument(gen: Int)
        /** The page's script runs: it registered the back button, the first thing the host page does (main.tsx). */
        fun pageScript()
        /** CONN-BAR: 「立即重试」 on the page's connection bar: check the way to the host now. */
        fun retryConnection()
        /** onBottomInset: the page pads its own bottom (PageEdge). */
        fun pageEdge()
        /** onKeyboard: the page makes room for the keyboard itself (PageEdge). */
        fun pageKeyboard()
        fun chooseFiles(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean
        fun openExternal(url: String)
        /** A preview of the active host (Origins.isPreviewPage), opened in the app's preview screen. */
        fun openPreview(url: String)
        fun renderGoneTooOften()
        /** M-BRIDGE: saveFile's and share's ends in the shell (the hint with 「打开」, the share sheet, a permission). */
        val saveUi: Saves.Ui
        /** The page's host switcher (「乙」): the saved hosts (HostSwitch.list). */
        fun listHosts(): org.json.JSONArray
        /** Switches to saved host `id` (a login first; the page stays on a failure); `reply` exactly once, on the main thread. */
        fun switchHost(id: String, reply: (org.json.JSONObject) -> Unit)
        /** Back to the app's own host list (adding a host is done there). */
        fun openHostList()
    }

    val container = FrameLayout(activity)
    lateinit var view: WebView; private set
    /** The host whose page is loaded (its origin is the only one the bridge and navigation allow). */
    var hostId: String? = null; private set
    var activeOrigin: String? = null; private set
    /** The active host's own certificate, pinned at pairing (PinnedCa); null = the system's roots alone. */
    private var activeCa: X509Certificate? = null
    /**
     * Pinned verdicts on the active host's certificates, by the served certificate's SHA-256, and the callbacks
     * waiting on one being read (main thread only). After a refusal WebView asks again for every request; a new
     * certificate asks once.
     */
    private val verdicts = HashMap<String, PinnedCa.Verdict>()
    private val checking = HashMap<String, MutableList<(PinnedCa.Verdict?) -> Unit>>()

    private var script: ScriptHandler? = null
    private var listenerOrigin: String? = null
    private var pageProxy: JavaScriptReplyProxy? = null
    private var backTaken = false
    private var backSeq = 0
    private val backWaiters = HashMap<Int, CompletableDeferred<Boolean>>()
    private var clearHistoryAfterLoad = false
    private val crashes = ArrayDeque<Long>()
    private var lastBlankCheck = 0L
    private val main = Handler(Looper.getMainLooper())
    /** ANDLOAD: the page's navigation generation, the one whose document exists, and a count of documents. */
    private var gen = 0
    private var docGen = -1
    private var docSeq = 0
    private val version = BuildConfig.VERSION_NAME
    /** M-BRIDGE: ArrayBuffer messages from the page; without them the shim offers no saveFile or share. */
    private val binary = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)
    private val saves = Saves(activity, events.saveUi)
    /** The last touch on the page lifting (MotionEvent.eventTime, uptime): readClipboard's ClipboardGate. */
    private var lastTouchUp = 0L
    /** 407s answered for the current page load (a wrong credential must not loop). */
    private var proxyAuths = 0
    private var mainFrameError = false
    /** Recent navigation events for 「复制诊断」: the active origin's paths only, other URLs as scheme://host. */
    val nav = ArrayDeque<String>()

    private fun navLog(kind: String, url: String?, extra: String = "") {
        val u = when {
            url == null -> ""
            activeOrigin != null && Origins.origin(url) == activeOrigin -> pathOf(url)
            else -> TsNode.redact(url).substringBefore("/…")
        }
        nav.addLast("${SystemClock.elapsedRealtime()} $kind $u $extra".trimEnd())
        while (nav.size > 80) nav.removeFirst()
    }

    init {
        // From M139 on a WebView shrinks its visual viewport by a keyboard over it, from M144 on it hands the page the
        // navigation bar as its safe area. The page has both from the shell already, as the padding under the WebView or
        // as their heights (PageEdge): they must not come twice.
        ViewCompat.setOnApplyWindowInsetsListener(container) { _, insets ->
            WindowInsetsCompat.Builder(insets).setInsets(WindowInsetsCompat.Type.ime() or WindowInsetsCompat.Type.navigationBars(), Insets.NONE).build()
        }
        create()
    }

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    private fun create() {
        view = WebView(activity).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            @Suppress("DEPRECATION") settings.allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION") settings.allowUniversalAccessFromFileURLs = false
            settings.setSupportMultipleWindows(false)
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setGeolocationEnabled(false)
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.mediaPlaybackRequiresUserGesture = true
            // AS3 §1: the page's fallback detection when the bridge did not arrive.
            settings.userAgentString = WebSettings.getDefaultUserAgent(activity) + " PolyforgeAndroid/" + version
            webViewClient = Client()
            webChromeClient = Chrome()
            setOnTouchListener { _, e -> if (e.actionMasked == MotionEvent.ACTION_UP) lastTouchUp = e.eventTime; false }
            // M-BRIDGE: an <a download> the page did not hand to saveFile (an older host page; the page itself never
            // navigates to one) — the page reads it back itself through the shim, so its login and its way to the host apply.
            setDownloadListener { url, _, disposition, mime, _ -> fallbackDownload(url, disposition, mime) }
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        container.addView(view, ViewGroup.LayoutParams(-1, -1))
        listenerOrigin = null
        script = null
    }

    /** The bridge and its listener exist for exactly one origin, the active host's (A1, plan §2.3). */
    private fun restrictTo(origin: String) {
        if (listenerOrigin == origin) return
        if (listenerOrigin != null) {
            WebViewCompat.removeWebMessageListener(view, Bridge.OBJECT)
            script?.remove()
        }
        WebViewCompat.addWebMessageListener(view, Bridge.OBJECT, setOf(origin)) { _, message, sourceOrigin, isMainFrame, replyProxy ->
            if (!isMainFrame || Origins.origin(sourceOrigin.toString()) != activeOrigin) return@addWebMessageListener
            if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) { saves.bytes(message.arrayBuffer); return@addWebMessageListener }
            when (val m = Bridge.parse(message.data)) {
                Bridge.Message.Hello -> {
                    saves.reset()
                    pageProxy = replyProxy; backTaken = false
                    // A second document for the same navigation is the page's own (location.reload after an update, the
                    // boot guard's 「重新加载」): a navigation of its own, so the loading screen covers it too.
                    if (docGen == gen) { gen++; events.pageNavigation(gen) }
                    docGen = gen; docSeq++
                    navLog("document", null, "gen=$gen")
                    events.pageDocument(gen)
                }
                Bridge.Message.OnBack -> { pageProxy = replyProxy; backTaken = true; Log.i(TAG, "page took the back button"); events.pageScript() }
                is Bridge.Message.Back -> backWaiters.remove(m.id)?.complete(m.handled)
                is Bridge.Message.Call -> if (m.method == "clipboard") {
                    replyProxy.postMessage(Bridge.reply(m.id, readClipboard()))
                } else if (m.method == "hosts") {
                    replyProxy.postMessage(Bridge.reply(m.id, events.listHosts()))
                } else {
                    Log.i(TAG, "page asked for reauth")
                    var answered = false
                    events.reauth { ok ->
                        if (!answered) { answered = true; main.post { replyProxy.postMessage(Bridge.reply(m.id, ok)) } }
                    }
                }
                is Bridge.Message.Begin -> saves.begin(m) { result -> replyProxy.postMessage(Bridge.reply(m.id, result)) }
                is Bridge.Message.End -> saves.end(m)
                is Bridge.Message.Switch -> events.switchHost(m.host) { result -> replyProxy.postMessage(Bridge.reply(m.id, result)) }
                Bridge.Message.HostList -> events.openHostList()
                is Bridge.Message.Theme -> events.theme(m.value, m.canvas)
                Bridge.Message.Edge -> events.pageEdge()
                Bridge.Message.Keyboard -> events.pageKeyboard()
                Bridge.Message.Retry -> events.retryConnection()
                null -> Unit
            }
        }
        script = WebViewCompat.addDocumentStartJavaScript(view, Bridge.shim(version, binary), setOf(origin))
        listenerOrigin = origin
    }

    /** Shows `host`'s page (after the caller logged it in): the bridge moves to its origin, history starts over. */
    fun load(host: Host) {
        hostId = host.id
        activeOrigin = host.origin
        activeCa = host.pinnedCa
        verdicts.clear()
        restrictTo(host.origin)
        clearHistoryAfterLoad = true
        pageProxy = null; backTaken = false
        Log.i(TAG, "load ${host.origin}/app/")
        navLog("load", Origins.appUrl(host.origin))
        events.pageNavigation(++gen)
        view.loadUrl(Origins.appUrl(host.origin))
    }

    fun reload(why: String = "") {
        val origin = activeOrigin ?: return
        navLog("reload", Origins.appUrl(origin), why)
        events.pageNavigation(++gen)
        view.loadUrl(Origins.appUrl(origin))
    }

    /**
     * ANDLOAD: reads the page's boot marker (V/client README「页面启动标记」) in the document of the latest navigation;
     * a reading taken while another document took over (a reload committing meanwhile) is dropped.
     */
    fun readBoot(result: (Int, PageLoad.Marker) -> Unit) {
        if (docGen != gen) return
        val g = gen
        val seq = docSeq
        view.evaluateJavascript(BOOT_PROBE) { r ->
            if (g != gen || seq != docSeq) return@evaluateJavascript
            PageLoad.Marker.parse(r)?.let { result(g, it) }
        }
    }

    /** Ends the load in flight (network change: a tunnel on the old path would hang until the WebView gives up). */
    fun stopLoading() { navLog("stop", view.url); view.stopLoading() }

    /** readClipboard: the clipboard's text, only right after a touch on the page (the tap on 「粘贴」), else null. */
    private fun readClipboard(): org.json.JSONObject? {
        if (!ClipboardGate.allowed(SystemClock.uptimeMillis(), lastTouchUp)) { Log.i(TAG, "clipboard read refused: no touch just before"); return null }
        val clip = (activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip
        val text = if (clip != null && clip.itemCount > 0) clip.getItemAt(0).coerceToText(activity) else null
        Log.i(TAG, "clipboard read for the page (${text?.length ?: 0} chars)")
        return ClipboardGate.value(text)
    }

    /**
     * The DownloadListener (an <a download> the page did not hand to saveFile: an older host page). A host route goes
     * back to the page, which reads it with its own login (Bridge.SAVE_FUNCTION); a data: URL is decoded here; a blob:
     * one cannot be read by anyone (the page's Content-Security-Policy keeps fetch to 'self'); anything else stays out.
     * The page's own file name is gone here (no download attribute): the reply's Content-Disposition, else the type's.
     */
    private fun fallbackDownload(url: String, disposition: String?, mime: String?) {
        val name = if (disposition.isNullOrBlank()) "" else URLUtil.guessFileName(url, disposition, mime)
        val data = DataUrls.decode(url)
        when {
            data != null -> { Log.i(TAG, "download of a data: URL saved natively"); saves.saveBytes(name, data.first.ifEmpty { mime.orEmpty() }, data.second) }
            Origins.hostRoute(activeOrigin, url) && binary -> {
                Log.i(TAG, "download handed back to the page: ${pathOf(url)}")
                view.evaluateJavascript(Bridge.saveCall(url, name, mime.orEmpty()), null)
            }
            Origins.hostRoute(activeOrigin, url) -> events.saveUi.saveFailed("手机上的 WebView 不支持在 App 里保存文件，请更新「Android System WebView」。")
            url.startsWith("blob:") -> events.saveUi.saveFailed("这个文件要在新版主机页面里保存：请把主机更新到 0.3.0-dev.30 或更新版本。")
            else -> { Log.i(TAG, "download kept out of the app: ${pathOf(url)}"); events.saveUi.saveFailed("这个下载无法在 App 里保存。") }
        }
    }

    /** No host page any more (its host was removed or revoked). */
    fun unload() {
        hostId = null; activeOrigin = null; activeCa = null; verdicts.clear(); pageProxy = null; backTaken = false; gen++
        view.loadUrl("about:blank")
        view.clearHistory()
    }

    /**
     * The user removed a host's pinned certificate (设置 → 主机证书): WebView forgets every chain it was told to
     * accept, and the page of that host, if shown, trusts nothing beyond the system's roots from now on.
     */
    fun forgetTrust(id: String) {
        if (hostId == id) activeCa = null
        verdicts.clear()
        view.clearSslPreferences()
    }

    /** A message to the current document's bridge (CONN-BAR's connection state); dropped while no document has one. */
    fun post(message: String) { pageProxy?.postMessage(message) }

    /**
     * The back button (AS3 §1): the page's onBack answers within 300 ms whether it closed something. No answer, no
     * listener (an older page), or false: the shell goes on.
     */
    suspend fun askBack(): Boolean {
        val proxy = pageProxy ?: return false
        if (!backTaken) return false
        val id = ++backSeq
        val wait = CompletableDeferred<Boolean>()
        backWaiters[id] = wait
        proxy.postMessage(Bridge.backRequest(id))
        val handled = withTimeoutOrNull(BackPolicy.PAGE_TIMEOUT_MS) { wait.await() } ?: false
        backWaiters.remove(id)
        return handled
    }

    /** Lody's resume check (plan §2.2): a page whose #root is empty 400 ms after resuming is reloaded, 30 s cool-down. */
    fun checkBlankOnResume() {
        val origin = activeOrigin ?: return
        val now = SystemClock.elapsedRealtime()
        if (now - lastBlankCheck < 30_000) return
        lastBlankCheck = now
        // AND4: a renderer just thawed can answer "empty" for a moment (Redroid bg2: a kept page was reloaded); only a
        // page that is still empty 1.5 s later, with no text at all, is reloaded.
        val probe = "(function(){var r=document.getElementById('root');return (r?r.childElementCount:0)+':'+(document.body?document.body.innerText.length:0)+':'+document.readyState})()"
        main.postDelayed({
            if (activeOrigin != origin) return@postDelayed
            view.evaluateJavascript(probe) { v1 ->
                if (activeOrigin != origin || !v1.startsWith("\"0:0:")) return@evaluateJavascript
                main.postDelayed({
                    view.evaluateJavascript(probe) { v2 ->
                        navLog("blank-check", null, "$v1 $v2")
                        if (v2.startsWith("\"0:0:") && activeOrigin == origin) { Log.i(TAG, "blank page after resume ($v2): reload"); reload("blank after resume") }
                    }
                }, 1_100)
            }
        }, 400)
    }

    fun onResume() { view.onResume() }
    fun onPause() { view.onPause() }

    private fun pathOf(url: String) = try { URI(url).let { (Origins.origin(url) ?: "") + (it.rawPath ?: "") } } catch (_: Exception) { "?" }

    inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (Origins.allowsAppNavigation(activeOrigin, url)) return false
            if (request.isForMainFrame && Origins.isPreviewPage(activeOrigin, url)) { navLog("preview", url); events.openPreview(url); return true }
            if (request.isForMainFrame && Origins.externalAllowed(url)) events.openExternal(url)
            Log.i(TAG, "navigation kept out of the app: ${pathOf(url)}")
            return true
        }

        override fun onPageStarted(v: WebView, url: String, favicon: Bitmap?) {
            if (url == "about:blank") return
            pageProxy = null; backTaken = false; proxyAuths = 0; mainFrameError = false
            navLog("start", url)
            Log.i(TAG, "page started ${pathOf(url)}")
        }

        override fun onPageFinished(v: WebView, url: String) {
            if (url == "about:blank") return
            if (clearHistoryAfterLoad) { clearHistoryAfterLoad = false; v.clearHistory() } // AS3 §1: after a host switch
            navLog("finish", url)
            Log.i(TAG, "page finished ${pathOf(url)}")
            if (!mainFrameError) events.pageLoaded()
        }

        override fun onReceivedError(v: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            Log.i(TAG, "main frame error ${error.errorCode}")
            navLog("error", request.url.toString(), "${error.errorCode} ${error.description}")
            mainFrameError = true
            events.mainFrameFailed("主机页面打不开（${error.description}）。", 0, false)
        }

        override fun onReceivedHttpError(v: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (!request.isForMainFrame) return
            Log.i(TAG, "main frame HTTP ${response.statusCode}")
            navLog("http", request.url.toString(), "${response.statusCode}")
            mainFrameError = true
            events.mainFrameFailed("主机页面打不开（HTTP ${response.statusCode}）。", response.statusCode, false)
        }

        /**
         * TLS must validate end to end. A host paired with its own certificate (it serves HTTPS with the one it
         * signed itself) is the one exception, and only for its own origin (a WebSocket's wss:// counts as https): the
         * certificate WebView received must be the pinned one, valid now (PinnedCa.verify, off the main thread; its
         * hash is the whole decision, the host's name is not asked) — then proceed; WebView remembers it for that
         * host and certificate. Everything else is refused as before.
         */
        override fun onReceivedSslError(v: WebView, handler: SslErrorHandler, error: SslError) {
            val origin = Origins.origin(httpForm(error.url))
            val pinned = activeCa
            navLog("ssl", error.url, "primary=${error.primaryError} pinned=${pinned != null}")
            if (pinned == null || origin == null || origin != activeOrigin) {
                refuse(handler, HostApi.Failure.Tls(activeOrigin ?: origin ?: "").message)
                return
            }
            checkPinned(origin, leafOf(error), pinned) { verdict, fresh ->
                navLog("ssl-pinned", null, "verdict=$verdict")
                when {
                    verdict == PinnedCa.Verdict.TRUSTED -> handler.proceed()
                    !fresh -> handler.cancel() // said once already for this certificate
                    verdict == null -> refuse(handler, "暂时无法核对主机的 HTTPS 证书（连不上主机），已拒绝连接。请重试。")
                    else -> refuse(handler, PinnedCa.message(verdict))
                }
            }
        }

        /**
         * plan §2.7.2 step 4: the local proxy's 407 (realm "polyforge", host 127.0.0.1) gets the per-process credential
         * while the embedded node runs, at most 3 times per page load; anything else (a host's own Basic auth) is refused.
         */
        override fun onReceivedHttpAuthRequest(v: WebView, handler: HttpAuthHandler, host: String, realm: String) {
            val cred = EmbeddedTs.webProxyCredential(host, realm)
            navLog("auth", null, "host=$host realm=$realm answered=${cred != null && proxyAuths < 3}")
            if (cred != null && proxyAuths++ < 3) handler.proceed(cred.first, cred.second) else handler.cancel()
        }

        override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.i(TAG, "render process gone (crash=${detail.didCrash()})")
            val now = SystemClock.elapsedRealtime()
            crashes.addLast(now)
            while (crashes.isNotEmpty() && now - crashes.first() > 60_000) crashes.removeFirst()
            container.removeView(view)
            view.destroy()
            saves.reset()
            create()
            val origin = activeOrigin
            if (crashes.size > 3) { events.renderGoneTooOften(); return true }
            if (origin != null) { restrictTo(origin); reload() } // a reload, never a replay of a write
            return true
        }
    }

    inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(v: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean =
            events.chooseFiles(callback, params)

        override fun onPermissionRequest(request: PermissionRequest) = request.deny()

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) =
            callback.invoke(origin, false, false)
    }

    private fun refuse(handler: SslErrorHandler, message: String) {
        handler.cancel()
        mainFrameError = true
        events.mainFrameFailed(message, 0, true)
    }

    /**
     * PinnedCa's verdict on `leaf` for `origin`, answered on the main thread: a known one at once (`fresh` false),
     * else after the check; a certificate the SslError did not carry is read from the server first, never kept
     * (null = none could be read). Main thread only.
     */
    private fun checkPinned(origin: String, leaf: X509Certificate?, pinned: X509Certificate, done: (PinnedCa.Verdict?, Boolean) -> Unit) {
        val key = leaf?.let(PinnedCa::pin)
        if (key == null) { verifyPinned(origin, null, pinned, main) { v -> done(v, true) }; return }
        verdicts[key]?.let { done(it, false); return }
        checking[key]?.let { waiting -> waiting += { v -> done(v, false) }; return }
        checking[key] = mutableListOf({ v -> done(v, true) })
        verifyPinned(origin, leaf, pinned, main) { verdict ->
            val waiting = checking.remove(key) ?: return@verifyPinned
            if (verdict != null && activeCa == pinned) verdicts[key] = verdict
            waiting.forEach { it(verdict) }
        }
    }

    companion object {
        const val TAG = "PF-SHELL"

        /**
         * PinnedCa's verdict on the certificate the host serves, read off the main thread, answered through `main`;
         * null = no certificate to check. `leaf` is the one the SslError carried; without one (a WebView before API 29)
         * the shell reads the chain the server sends with a handshake of its own. The host page's shell and the preview screen.
         */
        fun verifyPinned(origin: String, leaf: X509Certificate?, pinned: X509Certificate, main: Handler, done: (PinnedCa.Verdict?) -> Unit) {
            val u = URI(origin)
            val port = if (u.port < 0) (if (u.scheme == "https") 443 else 80) else u.port
            thread(name = "pf-pinned-tls", isDaemon = true) {
                val verdict = try { PinnedCa.verify(leaf ?: PinnedCa.readChain(u.host, port).first(), pinned) } catch (_: Exception) { null }
                main.post { done(verdict) }
            }
        }

        /** A WebSocket's URL in the form of the origin it belongs to (wss → https, ws → http). */
        fun httpForm(url: String?): String? = when {
            url == null -> null
            url.startsWith("wss://", ignoreCase = true) -> "https://" + url.substring(6)
            url.startsWith("ws://", ignoreCase = true) -> "http://" + url.substring(5)
            else -> url
        }

        /**
         * The server certificate an SslError carries: getX509Certificate (API 29+); before that the DER SslCertificate
         * keeps in its saved state under "x509-certificate" (AOSP; the same bytes on API 35, Redroid spike).
         */
        fun leafOf(e: SslError): X509Certificate? = try {
            if (Build.VERSION.SDK_INT >= 29) e.certificate.x509Certificate
            else SslCertificate.saveState(e.certificate).getByteArray("x509-certificate")
                ?.let { CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(it)) as X509Certificate }
        } catch (_: Exception) { null }

        /** The boot marker as one object (PageLoad.Marker.parse); `root`: the page's #root (an error page has none). */
        const val BOOT_PROBE = "(function(){var d=document.documentElement,f=window.__pfFatal;return {boot:d.getAttribute('data-pf-boot')," +
            "fatal:d.getAttribute('data-pf-fatal')||(f?f.code:null),message:f?String(f.message):null,guard:typeof window.__pfBoot==='object'," +
            "root:!!document.getElementById('root'),complete:document.readyState==='complete'}})()"
    }
}
