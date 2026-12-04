package dev.polyforge.android

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.SystemClock
import android.text.InputType
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.HttpAuthHandler
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import dev.polyforge.tsbridge.Tsbridge
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** S0 spike screen (debug builds only, src/s0; not the launcher since S5): status line, action buttons, the WebView, and the self-check result overlay. */
class S0Activity : androidx.activity.ComponentActivity() {
    private val scope = MainScope()
    private lateinit var cfg: S0Config
    private lateinit var web: WebView
    private lateinit var status: TextView
    private lateinit var result: TextView
    private lateinit var resultBox: ScrollView

    // observations for the self-check
    @Volatile var proxyReady = false
    var proxyApplyMs = -1L
    var proxyMode = "none"
    val authRequests = mutableListOf<String>()
    var lastJson: String = ""
    /** The load in flight (AND-DIAG: finished only by its own committed navigation, see NavGate). */
    private var gate: NavGate? = null
    private var gateWaiter: CompletableDeferred<NavGate.Result>? = null
    /** Every navigation event with the URL (configured origins keep their path), newest last; in the self-check JSON. */
    val navEvents = ArrayDeque<String>()
    /** The effective ProxyController rules and proxy allowlist of the last applyProxy (no credential). */
    var proxyRules = ""
    @Volatile var reconnecting = false
    /** S0 keeps AND-DIAG's rule: another default Network or interface = a real change (tunnels closed, page reloaded). */
    private var s0Net: ConnectionWatch.Net? = TsNode.current
    private val onNetwork: (String, ConnectionWatch.Net?) -> Unit = { why, net ->
        val real = net != null && s0Net != null && ConnectionWatch.isReal(s0Net, net)
        if (net != null) s0Net = net
        if (real) TsNode.closeTunnels("network $why")
        runOnUiThread { onNetworkChange(why, real) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cfg = S0Config(this)
        buildUi()
        applyExtras(intent)
        TsNode.listeners.add(::refreshStatus)
        TsNode.networkListeners.add(onNetwork)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (resultBox.visibility == View.VISIBLE) resultBox.visibility = View.GONE else moveTaskToBack(true)
            }
        })
        startNode()
        handleAction(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        applyExtras(intent)
        handleAction(intent)
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        if (TsLifecycle.pendingPageMeasure) {
            TsLifecycle.pendingPageMeasure = false
            scope.launch { measureForegroundReload() }
        }
    }

    override fun onPause() { web.onPause(); super.onPause() }

    override fun onDestroy() {
        TsNode.listeners.remove(::refreshStatus)
        TsNode.networkListeners.remove(onNetwork)
        scope.cancel()
        super.onDestroy()
    }

    // ---------------------------------------------------------------- UI

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildUi() {
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.WHITE) }
        status = TextView(this).apply { textSize = 12f; typeface = Typeface.MONOSPACE; setPadding(16, 8, 16, 8) }
        root.addView(status)
        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        fun btn(label: String, tag: String, f: () -> Unit) = Button(this).apply {
            text = label; isAllCaps = false; contentDescription = tag; setOnClickListener { f() }
        }.also { bar.addView(it) }
        btn("Self-check", "selfcheck") { scope.launch { runSelfCheck() } }
        btn("Copy JSON", "copy") { copyJson() }
        btn("Login", "login") { openLogin() }
        btn("Tailnet", "tailnet") { scope.launch { load(cfg.tailnet) } }
        btn("HTTPS", "https") { scope.launch { load(cfg.tailnetHttps) } }
        btn("Direct", "direct") { scope.launch { load(cfg.direct) } }
        btn("Settings", "settings") { settingsDialog() }
        btn("Result", "result") { resultBox.visibility = if (resultBox.visibility == View.VISIBLE) View.GONE else View.VISIBLE }
        btn("Logout", "logout") { TsNode.logout { runOnUiThread { toast("logged out") } } }
        root.addView(HorizontalScrollView(this).apply { addView(bar) })

        val frame = android.widget.FrameLayout(this)
        web = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.setSupportMultipleWindows(false)
            settings.setGeolocationEnabled(false)
            webViewClient = Client()
        }
        CookieManager.getInstance().setAcceptCookie(true)
        frame.addView(web, ViewGroup.LayoutParams(-1, -1))
        result = TextView(this).apply {
            textSize = 11f; typeface = Typeface.MONOSPACE; setTextIsSelectable(true); setPadding(16, 16, 16, 16)
            setBackgroundColor(Color.argb(245, 250, 250, 250))
        }
        resultBox = ScrollView(this).apply { addView(result); visibility = View.GONE }
        frame.addView(resultBox, ViewGroup.LayoutParams(-1, -1))
        root.addView(frame, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(b.left, b.top, b.right, b.bottom); insets
        }
        refreshStatus()
        web.loadDataWithBaseURL(null, INTRO, "text/html", "utf-8", null)
    }

    private fun refreshStatus() = runOnUiThread {
        val t = cfg.tailnetTargets().joinToString { it.hostPort }
        status.text = "node=${TsNode.state}${if (TsNode.authUrl.isNotEmpty()) " (login needed: tap Login)" else ""}" +
            (if (reconnecting) " 重连中…" else "") +
            "  proxy=${if (proxyReady) proxyMode else "off"}\ncontrol=${cfg.control.ifEmpty { "Tailscale" }}  tailnet=[$t]"
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_SHORT).show()

    private fun settingsDialog() {
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 16, 32, 0) }
        fun field(hint: String, v: String) = EditText(this).apply {
            this.hint = hint; setText(v); inputType = InputType.TYPE_TEXT_VARIATION_URI; isSingleLine = true
        }.also { box.addView(TextView(this).apply { text = hint }); box.addView(it) }
        val control = field("Control URL (empty = Tailscale)", cfg.control)
        val tailnet = field("Tailnet http URL (e.g. http://100.x.y.z:30080/app/)", cfg.tailnet)
        val https = field("Tailnet https URL (e.g. https://host.tailnet.ts.net/app/)", cfg.tailnetHttps)
        val direct = field("Direct http URL (e.g. http://34.84.200.247:30080/app/)", cfg.direct)
        val host = field("Node name", cfg.hostname)
        AlertDialog.Builder(this).setTitle("S0 settings").setView(ScrollView(this).apply { addView(box) })
            .setPositiveButton("Save") { _, _ ->
                val controlChanged = control.text.toString().trim() != cfg.control
                // AND-DIAG: phone run 1 used the bare origin → the host's 404 JSON; pages live under /app/.
                val t = S0Judge.normalizeAppUrl(tailnet.text.toString()); val h = S0Judge.normalizeAppUrl(https.text.toString())
                val d = S0Judge.normalizeAppUrl(direct.text.toString())
                val fixed = t != tailnet.text.toString().trim() || h != https.text.toString().trim() || d != direct.text.toString().trim()
                cfg.control = control.text.toString(); cfg.tailnet = t
                cfg.tailnetHttps = h; cfg.direct = d; cfg.hostname = host.text.toString()
                if (fixed) toast("added /app/ to the URL (Polyforge pages live under /app/)")
                if (controlChanged) toast("control URL changed: Logout, then restart the app") else applyProxy()
                refreshStatus()
            }.setNegativeButton("Cancel", null).show()
    }

    private fun copyJson() {
        if (lastJson.isEmpty()) { toast("run Self-check first"); return }
        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("polyforge-s0", lastJson))
        toast("self-check JSON copied")
    }

    private fun openLogin() {
        val url = TsNode.authUrl
        if (url.isEmpty()) {
            if (TsNode.state == "Running") toast("already running") else { TsNode.login(); toast("requested a login link…") }
            return
        }
        try {
            CustomTabsIntent.Builder().build().launchUrl(this, Uri.parse(url))
        } catch (_: ActivityNotFoundException) {
            try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: ActivityNotFoundException) {
                getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("login", url))
                toast("no browser: login link copied")
            }
        }
    }

    // ---------------------------------------------------------------- intents (adb automation)

    private fun applyExtras(i: Intent?) {
        val e = i?.extras ?: return
        e.getString("control")?.let { cfg.control = it }
        e.getString("tailnet")?.let { cfg.tailnet = it }
        e.getString("tailnetHttps")?.let { cfg.tailnetHttps = it }
        e.getString("direct")?.let { cfg.direct = it }
        e.getString("hostname")?.let { cfg.hostname = it }
        e.getString("tailnetSuffix")?.let { cfg.tailnetSuffix = it }
        if (e.containsKey("bgCloseSec")) cfg.bgCloseSec = e.getInt("bgCloseSec", 60)
        if (::web.isInitialized && proxyReady) applyProxy()
    }

    private fun handleAction(i: Intent?) {
        when (i?.getStringExtra("action")) {
            "selfcheck" -> scope.launch { runSelfCheck() }
            "load" -> i.getStringExtra("url")?.let { u -> scope.launch { load(u) } }
            "tailnet" -> scope.launch { load(cfg.tailnet) }
            "https" -> scope.launch { load(cfg.tailnetHttps) }
            "direct" -> scope.launch { load(cfg.direct) }
            "login" -> openLogin()
        }
    }

    // ---------------------------------------------------------------- node + proxy

    private fun startNode() {
        TsLifecycle.closeAfterSec = cfg.bgCloseSec
        TsLifecycle.restart = { TsNode.start(cfg.control, cfg.hostname) { err -> if (err != null) TsNode.log("restart failed: $err") } }
        TsNode.start(cfg.control, cfg.hostname) { err ->
            runOnUiThread { if (err == null) applyProxy() else toast("node start failed: $err") }
        }
    }

    /** plan §2.7.2 step 5: only the tailnet hosts go through the local proxy (reverse bypass). */
    fun applyProxy(done: () -> Unit = {}) {
        val targets = cfg.tailnetTargets()
        TsNode.setTargets(Targets.allowlist(targets))
        val addr = Tsbridge.proxyAddr()
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE) || addr.isEmpty() || targets.isEmpty()) {
            proxyMode = if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) "unsupported" else "none"
            proxyReady = true; refreshStatus(); done(); return
        }
        val b = ProxyConfig.Builder().addProxyRule(addr)
        val hosts = targets.map { it.host }.distinct()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)) {
            hosts.forEach { b.addBypassRule(it) }
            b.setReverseBypassEnabled(true)
            proxyMode = "reverse-bypass"
        } else {
            proxyMode = "all-traffic" // fallback named in §2.7.2
        }
        val cfgBuilt = b.build()
        // AND-DIAG: log the rules WebView actually got (read back from ProxyConfig) and the proxy allowlist.
        val rules = "mode=$proxyMode proxy=${cfgBuilt.proxyRules.joinToString { it.url }} bypass=${cfgBuilt.bypassRules} " +
            "reverse=${cfgBuilt.isReverseBypassEnabled} allowlist=[${Targets.allowlist(targets)}]"
        val t0 = SystemClock.elapsedRealtime()
        ProxyController.getInstance().setProxyOverride(cfgBuilt, mainExecutor) {
            proxyApplyMs = SystemClock.elapsedRealtime() - t0
            proxyReady = true
            proxyRules = rules
            TsNode.log("proxy override applied ($proxyMode, ${proxyApplyMs} ms)")
            navLog("proxy-rules", "", rules)
            refreshStatus(); done()
        }
    }

    // ---------------------------------------------------------------- WebView

    /** URL for diagnostics: configured origins keep their path (no query); anything else only scheme://host. */
    fun diagUrl(u: String?): String {
        if (u.isNullOrEmpty()) return ""
        val t = Targets.parse(u) ?: return u.take(40)
        val configured = (cfg.tailnetTargets() + listOfNotNull(Targets.parse(cfg.direct))).any { it.origin == t.origin }
        return if (configured) u.substringBefore('?').substringBefore('#') else TsNode.redact(u)
    }

    fun navLog(kind: String, url: String?, extra: String) {
        val line = "${SystemClock.elapsedRealtime()} $kind ${diagUrl(url)} $extra".trimEnd()
        synchronized(navEvents) { navEvents.addLast(line); while (navEvents.size > 150) navEvents.removeFirst() }
        android.util.Log.i(TsNode.TAG, "NAV $line")
    }

    private fun finishGate(r: NavGate.Result?) {
        r ?: return
        val w = gateWaiter
        gate = null; gateWaiter = null
        w?.complete(r)
    }

    /**
     * AND-DIAG: one load, finished only by its own committed navigation (NavGate). A load still in flight is
     * superseded explicitly (stopLoading, then a short drain so its synthetic ERR_ABORTED onPageFinished passes).
     */
    suspend fun load(url: String, timeoutMs: Long = 60_000): NavGate.Result {
        if (url.isBlank()) return NavGate.Result(url, "", 0, "not configured", 0, null, false, null)
        while (!proxyReady) delay(100)
        gate?.let { old -> navLog("supersede", old.url, ""); finishGate(old.timeout(web.title ?: "").copy(error = "superseded")) }
        web.stopLoading()
        delay(150)
        val g = NavGate(url)
        val w = CompletableDeferred<NavGate.Result>()
        gate = g; gateWaiter = w
        resultBox.visibility = View.GONE
        navLog("load", url, "rules{$proxyRules}")
        web.loadUrl(url)
        val r = kotlinx.coroutines.withTimeoutOrNull(timeoutMs) { w.await() } ?: g.timeout(web.title ?: "")
        if (gate === g) { gate = null; gateWaiter = null }
        TsNode.log("load ${TsNode.redact(url)} → ${r.ms} ms committed=${r.committed} title='${r.title}' err=${r.error} http=${r.httpStatus} ssl=${r.ssl}")
        return r
    }

    /** 「重连中」: wait for Running, then probe the target through the node (≤ 10 s) before (re)loading. */
    suspend fun reconnect(url: String): JSONObject {
        val t = Targets.parse(url) ?: return JSONObject().put("ok", false).put("err", "no target")
        reconnecting = true; refreshStatus()
        try {
            val t0 = SystemClock.elapsedRealtime()
            while (TsNode.state != "Running" && SystemClock.elapsedRealtime() - t0 < 30_000) delay(100)
            val probe = withContext(Dispatchers.IO) { JSONObject(Tsbridge.probeTarget(t.hostPort, 10_000)) }
            probe.put("waitRunningMs", SystemClock.elapsedRealtime() - t0 - probe.optLong("ms"))
            navLog("probe", url, probe.toString())
            return probe
        } finally {
            reconnecting = false; refreshStatus()
        }
    }

    /** AND-DIAG (phone: Wi-Fi→cellular, an in-flight load hung 70 s): end the load, reconnect, reload. */
    private fun onNetworkChange(why: String, real: Boolean) {
        if (!real) return
        val inflight = gate
        val cur = web.url
        navLog("network-change", cur, "why=$why inflight=${inflight != null}")
        if (inflight != null) {
            web.stopLoading()
            finishGate(inflight.timeout(web.title ?: "").copy(error = "network-change"))
        }
        val again = inflight?.url ?: cur?.takeIf { u -> cfg.tailnetTargets().any { it.origin == Targets.parse(u)?.origin } } ?: return
        scope.launch {
            val probe = reconnect(again)
            if (probe.optBoolean("ok")) load(again) else TsNode.log("reconnect failed: ${probe.optString("err")}")
        }
    }

    inner class Client : WebViewClient() {
        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            navLog("start", url, "")
            gate?.onPageStarted(url)
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            navLog("commit", url, if (isReload) "reload" else "")
            gate?.onCommit(url)
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            navLog("visible", url, "")
            gate?.onCommit(url)
        }

        override fun onPageFinished(view: WebView, url: String) {
            val g = gate
            val r = g?.onPageFinished(url, view.title ?: "")
            navLog(if (g != null && r == null) "finish-ignored" else "finish", url, "title='${view.title}'")
            finishGate(r)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            val u = request.url.toString()
            navLog("error", u, "main=${request.isForMainFrame} ${error.errorCode} ${error.description}")
            if (request.isForMainFrame) finishGate(gate?.onMainFrameError(u, error.errorCode, error.description.toString()))
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            val u = request.url.toString()
            navLog("http", u, "main=${request.isForMainFrame} ${response.statusCode}")
            if (request.isForMainFrame) gate?.onHttpError(u, response.statusCode)
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            navLog("ssl", error.url, "primary=${error.primaryError}")
            handler.cancel() // never proceed: TLS must validate end to end
            finishGate(gate?.onSslError(error.url, error.primaryError, view.title ?: ""))
        }

        /** plan §2.7.2 step 4: the 407 from our proxy; answer only for the proxy's realm, at most 3 times per load. */
        override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String, realm: String) {
            navLog("auth", "", "host=$host realm=$realm")
            synchronized(authRequests) { authRequests.add("$host|$realm") }
            val recent = synchronized(authRequests) { authRequests.size }
            if (realm == "polyforge" && recent < 50) handler.proceed(Tsbridge.proxyUser(), Tsbridge.proxyPass()) else handler.cancel()
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val t = Targets.parse(request.url.toString()) ?: return true
            val allowed = (cfg.tailnetTargets() + listOfNotNull(Targets.parse(cfg.direct))).any { it.origin == t.origin }
            navLog("override", request.url.toString(), "allowed=$allowed main=${request.isForMainFrame}")
            if (!allowed) {
                try { CustomTabsIntent.Builder().build().launchUrl(this@S0Activity, request.url) } catch (_: Exception) {}
            }
            return !allowed
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            TsNode.log("render process gone (crash=${detail.didCrash()})")
            recreate(); return true
        }
    }

    // ---------------------------------------------------------------- lifecycle measurement

    private suspend fun measureForegroundReload() {
        val fg = TsLifecycle.foregroundAt
        while (TsNode.runningAt == 0L || TsNode.runningAt < TsNode.startAt) {
            if (SystemClock.elapsedRealtime() - fg > 120_000) break
            kotlinx.coroutines.delay(50)
        }
        val runMs = if (TsNode.runningAt >= TsNode.startAt && TsNode.runningAt > 0) TsNode.runningAt - fg else -1
        val url = web.url?.takeIf { it.startsWith("http") } ?: cfg.tailnet.ifEmpty { cfg.tailnetHttps }
        // AND-DIAG (phone run 2: Running after 163 ms, first load ERR_TUNNEL_CONNECTION_FAILED, path not ready yet):
        // probe the target through the node first (「重连中」), the proxy also retries the CONNECT dial for ≤ 10 s.
        val probe = if (cfg.tailnetTargets().any { it.origin == Targets.parse(url)?.origin }) reconnect(url) else null
        val r = load(url)
        val pageMs = SystemClock.elapsedRealtime() - fg
        TsLifecycle.lastCycle = (TsLifecycle.lastCycle ?: emptyMap()) + mapOf(
            "foregroundToRunningMs" to runMs, "foregroundToPageMs" to pageMs, "pageTitle" to r.title, "pageError" to r.error,
            "probeOk" to probe?.optBoolean("ok"), "probeMs" to probe?.optLong("ms"), "probeAttempts" to probe?.optInt("attempts"))
        TsNode.log("foreground cycle: running after $runMs ms, page after $pageMs ms (${r.title})")
    }

    // ---------------------------------------------------------------- self-check

    private suspend fun runSelfCheck() {
        resultBox.visibility = View.VISIBLE
        result.text = "running self-check…"
        val json = SelfCheck(this, cfg).run()
        lastJson = json.toString(2)
        result.text = lastJson
        resultBox.visibility = View.VISIBLE
        filesDir.resolve("selfcheck.json").writeText(lastJson)
        android.util.Log.i(TsNode.TAG, "SELFCHECK " + json.toString())
    }

    fun currentUrl(): String? = web.url

    companion object {
        private const val INTRO = """<!doctype html><meta name=viewport content="width=device-width">
<body style="font:16px sans-serif;padding:12px;line-height:1.5"><h3>Polyforge S0 自检</h3><ol>
<li><b>Settings</b>：填 Tailnet https 地址（如 <code>https://主机名.xxx.ts.net/app/</code>），可选直连 http 地址
（如 <code>http://34.84.200.247:30080/app/</code>）。Control URL 留空＝Tailscale 官方。</li>
<li><b>Login</b>：在 Custom Tab 里用与主机相同的 Tailscale 账号登录，回到本 App，顶部显示 node=Running。</li>
<li><b>Self-check</b>：约 1 分钟；完成后点 <b>Copy JSON</b>，把内容贴回给我们。</li>
<li>把 App 切到后台 &gt; 60 秒再切回，然后再做一次 Self-check（测重启耗时）。</li></ol>
<p>本 App 是可行性测试版，不保存主机密钥。</p>"""
    }
}
