package dev.polyforge.android

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.os.Build
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.setContent
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.core.content.ContextCompat
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The shell (plan §2.2, S5/S6/S9): native Compose screens (hosts, adding, settings, licenses) over one WebView that shows
 * the active host's page. A host switch logs the device in first unless the host's own login of this run is still in the
 * WebView (DeviceAuth.holds: a port's own cookie; a 401 meanwhile is the page's reauth). Tailnet hosts
 * go through the embedded Tailscale node in the 「内置」 mode (EmbeddedTs): the node must be Running (login, device
 * approval handled here) before a page or a device login goes out. AND4: the page is never reloaded to reconnect; the
 * ConnectionWatch (Reconnect.kt) decides from debounced network callbacks, node restarts and main-frame failures whether
 * to probe, close stale tunnels, report a recovery or (only after repeated failures) show the error state. CONN-BAR: a loaded page shows a
 * recovery in its own connection bar (reported through the bridge, PageConnection; its 「立即重试」 probes now), the
 * loading screen while no page is loaded. ANDLOAD: from the tap to the page's first screen a native loading screen
 * (PageLoad: steps, seconds waited, bytes) covers the WebView; it ends on the page's boot marker, or with the reason,
 * 「重试」 and 「返回主机列表」 (fatal marker, stalled link, 10 min). An answer that comes after the user went back to the
 * list or on to another host leaves the screen alone (Opening).
 */
class MainActivity : ComponentActivity(), Actions, WebShell.Events {
    // internal (not private): the redroid build's TestHooks drive these; owner builds have no caller.
    internal val app get() = application as PolyforgeApp
    internal val m = UiModel()
    internal var shell: WebShell? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    internal var webViewVersion = "?"
    private var exitHintAt = 0L
    /** What to do once the embedded node is Running after the user logged in or was approved. */
    private var afterTsReady: (() -> Unit)? = null
    /** A login link is open in a Custom Tab: bring the shell back when the node is Running. */
    private var tsLoginOpen = false
    private val watch get() = EmbeddedTs.watch
    private var settleJob: Job? = null
    private var barFromWatch = false
    /** CONN-BAR: the recovery as the page's connection bar hears it (each change, and each new document's hello). */
    private val pageConnection = PageConnection { shell?.post(it) }
    private val pageEdge = PageEdge { shell?.post(it) }
    /** ANDLOAD: opening the shown host's page, and the job that polls it while it loads. */
    private val pageLoad = PageLoad(SystemClock::elapsedRealtime)
    private var loadJob: Job? = null
    /** Which open the screen follows, and whether the WebView's page is good. */
    private val opening = Opening(pageLoad)
    private val onTs: () -> Unit = { tsChanged() }
    private val onTsRestart: () -> Unit = { run(watch.nodeRestarted()) }
    private val onNetwork: (String, ConnectionWatch.Net?) -> Unit = { kind, net -> runOnUiThread { run(watch.network(kind, net)); networkOnList() } }
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        m.notificationsDenied = !ok
        Log.i(TAG, "notification permission ${if (ok) "granted" else "denied"}")
    }

    private val pickImages = registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(10)) { deliver(it) }
    private val pickImage = registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { deliver(listOfNotNull(it)) }
    private val openDocs = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { deliver(it) }
    private val openDoc = registerForActivityResult(ActivityResultContracts.OpenDocument()) { deliver(listOfNotNull(it)) }
    private val qrFromImage = registerForActivityResult(ActivityResultContracts.GetContent()) { uri -> uri?.let { decodeImage(it) } }
    /** M-BRIDGE: Android 8–9 only — 「下载」 is the public Download directory there. */
    private val askStorage = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        Log.i(TAG, "storage permission ${if (ok) "granted" else "denied"}")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val pkg = WebViewCompat.getCurrentWebViewPackage(this)
        webViewVersion = pkg?.versionName ?: "?"
        val refusal = WebViewGate.refusal(pkg?.versionName,
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER),
            WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
        if (refusal != null) m.screen = Screen.Gate(refusal) else shell = WebShell(this, this)
        refreshHosts()
        setContent { Root() }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = back()
        })
        EmbeddedTs.listeners.add(onTs)
        EmbeddedTs.restartListeners.add(onTsRestart)
        TsNode.networkListeners.add(onNetwork)
        watch.onNote = { Log.i(TAG, "conn: $it") }
        m.bgMinutes = app.settings.bgCloseMinutes
        m.alertsOn = app.settings.alertsOn
        m.alertsMuteUntil = app.settings.alertsMuteUntil
        if (app.settings.alertsOn && !app.settings.alertsAsked && !notificationsAllowed()) {
            app.settings.alertsAsked = true
            askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        refreshTs()
        if (shell != null) {
            runTestHooks()
            if (EmbeddedTs.embedded && m.hosts.any { Origins.isTailnet(it.origin) }) EmbeddedTs.start()
            val last = app.hosts.lastOpened()
            if (last != null) open(last) else showHosts()
        }
    }

    override fun onDestroy() {
        EmbeddedTs.listeners.remove(onTs)
        EmbeddedTs.restartListeners.remove(onTsRestart)
        TsNode.networkListeners.remove(onNetwork)
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        runTestHooks()
    }

    override fun onResume() {
        super.onResume()
        runTestHooks()
        shell?.onResume()
        EmbeddedTs.syncKeepAlive()
        m.notificationsDenied = !notificationsAllowed()
        // Only a page that had started: one still loading after a background spell is slow, not blank (ANDLOAD; the
        // owner's 95 s of download were thrown away by this reload).
        if (m.screen == Screen.Web && opening.pageReady) shell?.checkBlankOnResume()
        if (m.screen == Screen.Hosts) probeAll()
    }

    override fun onPause() { shell?.onPause(); super.onPause() }

    override fun onStart() { super.onStart(); pageLoad.foreground(true); run(watch.setForeground(true)) }

    override fun onStop() { pageLoad.foreground(false); run(watch.setForeground(false)); super.onStop() }

    @OptIn(ExperimentalLayoutApi::class) // imeAnimationTarget
    @Composable
    private fun Root() {
        val dark = when (m.themeSource) { "dark" -> true; "light" -> false; else -> isSystemInDarkTheme() }
        // The page's canvas behind the system bars while the page itself shows (not a loading, error or Tailscale
        // screen of the shell's), their icons by its contrast (SystemBars); the shell's screens keep their own colours.
        val pageCanvas = m.pageCanvas.takeIf { m.screen == Screen.Web && m.loading == null && m.webError == null && m.webGate == null }
        val darkBars = pageCanvas?.let { !SystemBars.darkIcons(it) } ?: dark
        LaunchedEffect(m.screen, m.webHost, m.ts.mode, m.webGate) { syncWatch() }
        // The navigation bar and where the keyboard is going, as the page makes room for them (PageEdge).
        val density = LocalDensity.current
        val navPx = WindowInsets.navigationBars.getBottom(density)
        val ime = WindowInsets.ime
        val bottom = PageEdge.pageBottom(m.webBottom, navPx, density.density) { ime.getBottom(density) }
        val keyboard = Math.round(WindowInsets.imeAnimationTarget.getBottom(density) / density.density)
        LaunchedEffect(bottom, keyboard) { pageEdge.set(bottom); pageEdge.setKeyboard(keyboard) }
        LaunchedEffect(darkBars) {
            val t = android.graphics.Color.TRANSPARENT
            enableEdgeToEdge(if (darkBars) SystemBarStyle.dark(t) else SystemBarStyle.light(t, t),
                if (darkBars) SystemBarStyle.dark(t) else SystemBarStyle.light(t, t))
        }
        PfTheme(dark) {
            Surface(Modifier.fillMaxSize(), color = pageCanvas?.let { androidx.compose.ui.graphics.Color(it) } ?: LocalPf.current.canvas,
                contentColor = LocalPf.current.text) {
                // plan §2.2 窗口区域: system bars, cutout and IME as padding (bottom = max(ime, navigation bar)); a page
                // that pads its own bottom has the WebView under the navigation bar, padded by the keyboard only, one that
                // makes room for the keyboard too under both, never resized by it (WebBottom).
                Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))) {
                    val web = shell
                    if (web != null) {
                        Column(Modifier.fillMaxSize().windowInsetsPadding(when (if (m.screen == Screen.Web) m.webBottom else WebBottom.ALL) {
                            WebBottom.ALL -> WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)
                            WebBottom.KEYBOARD -> WindowInsets.ime.only(WindowInsetsSides.Bottom)
                            WebBottom.NONE -> WindowInsets(0)
                        })) {
                            if (m.screen == Screen.Web) WebBanner(m)
                            AndroidView(factory = { web.container }, modifier = Modifier.fillMaxSize(),
                                update = { it.visibility = if (m.screen == Screen.Web) View.VISIBLE else View.INVISIBLE })
                        }
                    }
                    Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom))) {
                        if (m.screen != Screen.Web) {
                            Box(Modifier.fillMaxSize().background(LocalPf.current.canvas)) {
                                when (val s = m.screen) {
                                    Screen.Hosts -> HostsScreen(m, this@MainActivity)
                                    Screen.Scan -> ScanScreen(m, this@MainActivity)
                                    is Screen.Confirm -> ConfirmScreen(m, this@MainActivity, s.link)
                                    Screen.Manual -> ManualScreen(m, this@MainActivity)
                                    Screen.Settings -> SettingsScreen(m, this@MainActivity, app.settings, webViewVersion)
                                    Screen.Licenses -> LicensesScreen(m, this@MainActivity)
                                    is Screen.Gate -> GateScreen(s.message, this@MainActivity)
                                    Screen.Web -> Unit
                                }
                            }
                        } else { WebOverlay(m, this@MainActivity); ExitHint(m, this@MainActivity); SavedHint(m, this@MainActivity) }
                        Dialogs(m, this@MainActivity)
                    }
                }
            }
        }
    }

    // ---------------------------------------------------------------- navigation

    private fun back() {
        when (m.screen) {
            Screen.Web -> lifecycleScope.launch {
                val s = shell ?: return@launch
                val handled = if (m.loading == null && m.webError == null && m.webGate == null) s.askBack() else false
                when (BackPolicy.afterPage(handled, m.hosts.size)) {
                    BackPolicy.Action.HANDLED_BY_PAGE -> Log.i(TAG, "back: page handled it")
                    BackPolicy.Action.HOST_LIST -> { Log.i(TAG, "back: host list"); showHosts() }
                    BackPolicy.Action.BACKGROUND -> {
                        // One host: the list (adding a host, settings) is otherwise out of reach, so the first press
                        // offers it and a second press within EXIT_HINT_MS leaves (plan §2.2 moveTaskToBack).
                        val now = android.os.SystemClock.elapsedRealtime()
                        if (m.exitHint && now - exitHintAt < EXIT_HINT_MS) {
                            Log.i(TAG, "back: to background"); m.exitHint = false; moveTaskToBack(true)
                        } else {
                            Log.i(TAG, "back: exit hint"); exitHintAt = now; m.exitHint = true
                            lifecycleScope.launch { kotlinx.coroutines.delay(EXIT_HINT_MS); if (android.os.SystemClock.elapsedRealtime() - exitHintAt >= EXIT_HINT_MS) m.exitHint = false }
                        }
                    }
                }
            }
            Screen.Hosts, is Screen.Gate -> moveTaskToBack(true)
            Screen.Licenses -> { m.licenseOpen = null; m.screen = Screen.Settings }
            else -> showHosts()
        }
    }

    /** The user leaves the page or the pairing for another screen: what still answers leaves the screen alone. */
    private fun leave() {
        opening.leave()
        m.loading = pageLoad.view()
        afterTsReady = null; m.webGate = null
        if (m.pairGate != null) { m.pairGate = null; EmbeddedTs.pairing = null; EmbeddedTs.applyProxy() }
    }

    private fun showHosts() {
        leave()
        m.exitHint = false
        m.screen = Screen.Hosts
        m.pairBusy = false; m.pairError = null; m.scanError = null; m.scanHostUrl = null
        refreshHosts()
        probeAll()
    }

    private fun refreshHosts() { m.hosts = app.hosts.all().sortedByDescending { it.lastOpenedAt } }

    /** Debug previews (screenshots) own the host list's state. */
    internal var previewing = false

    /**
     * The host list's look at each host (ANDSTATUS: HostChecks — a probe without an answer is tried again, a new look
     * replaces the one in flight). A tailnet host the embedded node does not carry yet shows the node's state instead.
     */
    private val checks by lazy {
        HostChecks(lifecycleScope, SystemClock::elapsedRealtime,
            probe = { h -> withContext(Dispatchers.IO) { app.api(h.origin, h.pinnedCa).probe() } },
            blocked = { h ->
                if (!EmbeddedTs.carries(h.origin) || EmbeddedTs.gate() == Tailnet.Gate.Ready) null
                else if (TsNode.started) Tailnet.gateText(EmbeddedTs.gate()) else "内置 Tailscale 未连接"
            },
            describe = { h, f -> failureText(h.origin, f) },
            publish = { id, st -> m.status = m.status + (id to st) },
            note = { watch.note(it) })
    }

    private fun probeAll() {
        if (previewing) return
        checks.checkAll(m.hosts)
    }

    /** A network change while the list is shown (foreground): every host is looked at again once the changes settle. */
    private fun networkOnList() {
        if (previewing || m.screen != Screen.Hosts || !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return
        checks.networkChanged { if (m.screen == Screen.Hosts) m.hosts else emptyList() }
    }

    /**
     * 「⋯ › 刷新状态」: that host is looked at again now. A tailnet host the embedded node carries needs the node: it is
     * started if it is not running (idempotent; its Running state looks at the host again, tsChanged).
     */
    override fun refreshStatus(host: Host) {
        watch.note("host list: 刷新状态 ${host.id}")
        if (EmbeddedTs.carries(host.origin)) EmbeddedTs.start()
        checks.check(app.hosts.get(host.id) ?: host)
    }

    override fun hosts() = showHosts()
    override fun settings() { leave(); refreshTs(); m.screen = Screen.Settings }
    override fun manual() { m.pairError = null; m.pairBusy = false; m.screen = Screen.Manual }
    override fun scan() { leave(); m.scanError = null; m.scanHostUrl = null; m.pairError = null; m.pairBusy = false; m.screen = Screen.Scan }
    override fun dismissDialog() { m.dialog = null }

    override fun openS0() {
        try { startActivity(Intent().setClassName(this, "dev.polyforge.android.S0Activity")) } catch (_: ActivityNotFoundException) { }
    }

    override fun openWebViewUpdate() {
        val id = "com.google.android.webview"
        try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$id"))) }
        catch (_: ActivityNotFoundException) { openExternal("https://play.google.com/store/apps/details?id=$id") }
    }

    // ---------------------------------------------------------------- opening hosts

    /** Opens `host`: a device login (unless its own login is still in the WebView, DeviceAuth.holds), then its page. */
    override fun open(host: Host) {
        val s = shell ?: return
        m.notice = null
        if (host.revoked) { m.dialog = Dialog.Revoked(host, HostApi.Failure.DeviceInvalid().message); return }
        m.webHost = host; m.webError = null; m.webBanner = null; m.webGate = null
        m.screen = Screen.Web
        val held = app.auth.holds(host)
        val turn = opening.open(host.id, s.hostId, held) ?: return // its page is there or still downloading
        val carried = EmbeddedTs.carries(host.origin)
        beginLoad(listOfNotNull(PageLoad.Step.TAILNET.takeIf { carried }, PageLoad.Step.LOGIN.takeIf { !held }, PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        lifecycleScope.launch {
            if (carried) {
                val g = EmbeddedTs.awaitReady(host.origin)
                if (!opening.current(turn)) return@launch
                if (g != Tailnet.Gate.Ready) { needsTs(g) { open(host) }; return@launch }
                if (!held) pageLoad.step(PageLoad.Step.LOGIN)
            }
            if (held) { Log.i(TAG, "open: the host's own login is still in the WebView"); show(host, turn); return@launch }
            val o = app.auth.login(host.id)
            if (!opening.current(turn)) { refreshHosts(); return@launch }
            when (o) {
                is DeviceAuth.Outcome.Ok -> show(o.host, turn)
                is DeviceAuth.Outcome.Revoked -> revoked(o.host, o.message, read = true)
                is DeviceAuth.Outcome.Failed -> showError(failureText(host.origin, o.failure))
            }
        }
    }

    /** The error state over the page; whatever was loading stops being waited for. */
    private fun showError(message: String, title: String = "主机页面打不开") {
        pageLoad.cancel(); m.loading = null
        m.webErrorTitle = title; m.webError = message
    }

    // ---------------------------------------------------------------- the loading screen (ANDLOAD)

    private fun beginLoad(steps: List<PageLoad.Step>) {
        pageLoad.begin(steps)
        followLoad()
    }

    /**
     * While the page loads: twice a second the boot marker of its document and the clocks, once a second the proxy's
     * byte count (an https tailnet host); the screen's view follows. Ends when PageLoad leaves Loading.
     */
    private fun followLoad() {
        m.loading = pageLoad.view()
        if (loadJob?.isActive == true) return
        loadJob = lifecycleScope.launch {
            var n = 0
            while (pageLoad.outcome == PageLoad.Outcome.Loading) {
                shell?.readBoot { gen, marker -> if (pageLoad.outcome == PageLoad.Outcome.Loading) settled(opening.marker(shell?.hostId, gen, marker)) }
                val host = m.webHost
                if (n++ % 2 == 0 && host != null) pageLoad.bytes(withContext(Dispatchers.IO) { EmbeddedTs.tunnelBytes(host.origin) })
                settled(pageLoad.tick())
                if (pageLoad.outcome == PageLoad.Outcome.Loading) m.loading = pageLoad.view()
                delay(500)
            }
            m.loading = null
        }
    }

    private fun settled(o: PageLoad.Outcome) {
        when (o) {
            PageLoad.Outcome.Ready -> { m.loading = null; Log.i(TAG, "page ready: ${pageLoad.log.lastOrNull()}") }
            is PageLoad.Outcome.Failed -> {
                Log.i(TAG, "page load failed: ${o.title}")
                if (o.stop) shell?.stopLoading()
                showError(o.message, o.title)
            }
            else -> Unit
        }
    }

    /** The Web screen waits for the user (Tailscale login, device approval) or tells why the node cannot run. */
    private fun needsTs(g: Tailnet.Gate, then: () -> Unit) {
        Log.i(TAG, "embedded node not ready: ${g.javaClass.simpleName}")
        pageLoad.cancel(); m.loading = null; m.webError = null
        m.webGate = g
        afterTsReady = then
    }

    /** A host's refusal: on a tailnet host carried by the embedded node, a 403 is D2 (another Tailscale account). */
    private fun failureText(origin: String, f: HostApi.Failure): String =
        if (f is HostApi.Failure.Refused && EmbeddedTs.carries(origin)) Tailnet.d2Hint(f.message, EmbeddedTs.loginName()) else f.message

    private fun show(host: Host, turn: Int) {
        app.auth.opened(host.id)
        m.webHost = host; m.webError = null; m.webGate = null
        m.screen = Screen.Web
        run(watch.reset())
        refreshHosts()
        lifecycleScope.launch {
            EmbeddedTs.prepareWeb(host.origin)
            if (!opening.current(turn)) return@launch
            shell?.load(host)
            syncWatch() // the shell now shows this host (the Compose effect ran before the load)
        }
    }

    override fun retryWeb() {
        val h = m.webHost ?: return
        if (watch.active && watch.state is ConnectionWatch.State.Failed && shell?.hostId == h.id) { run(watch.retry()); return }
        m.webGate = null; m.webError = null
        run(watch.reset())
        app.auth.forget(h.id); open(app.hosts.get(h.id) ?: h)
    }

    // ---------------------------------------------------------------- connection watch (AND4)

    /** The watch looks at the page only while a tailnet host carried by the embedded node is shown. */
    private fun syncWatch() {
        val h = m.webHost
        val on = m.screen == Screen.Web && h != null && shell?.hostId == h.id && EmbeddedTs.carries(h.origin) && m.webGate == null
        run(watch.setActive(on, TsNode.current))
    }

    /** A recovery runs: the loading screen says so while no page is loaded, the page's connection bar once one is. */
    private fun bar() {
        m.reconnecting = barFromWatch
        pageConnection.set(m.reconnecting)
    }

    /** Executes the watch's actions (main thread). */
    private fun run(actions: List<ConnectionWatch.Action>) {
        for (a in actions) when (a) {
            is ConnectionWatch.Action.Settle -> {
                settleJob?.cancel()
                settleJob = lifecycleScope.launch { delay(a.delayMs); run(watch.settled(TsNode.current)) }
            }
            is ConnectionWatch.Action.Probe -> {
                val turn = opening.turn
                lifecycleScope.launch {
                    if (a.delayMs > 0) delay(a.delayMs)
                    if (!opening.current(turn)) return@launch
                    val host = m.webHost ?: return@launch
                    if (a.waitNode) {
                        val g = EmbeddedTs.awaitReady(host.origin)
                        if (!opening.current(turn)) return@launch
                        if (g != Tailnet.Gate.Ready) {
                            barFromWatch = false; bar()
                            needsTs(g) { if (!opening.pageReady) retryWeb() }
                            return@launch
                        }
                    }
                    val r = EmbeddedTs.probe(host.origin, a.timeoutMs)
                    if (!opening.current(turn)) return@launch
                    val ok = r.optBoolean("ok")
                    val detail = if (ok) "${r.optLong("ms")} ms, ${r.optInt("attempts")} attempts" else "${r.optInt("attempts")} attempts: ${r.optString("err").take(80)}"
                    run(watch.probed(a.gen, ok, detail))
                }
            }
            is ConnectionWatch.Action.CloseTunnels -> TsNode.closeTunnels(a.why)
            is ConnectionWatch.Action.Bar -> { barFromWatch = a.show; bar() }
            is ConnectionWatch.Action.Error -> {
                showError(a.message, "连不上主机")
                if (!opening.pageReady) run(watch.pageFailed("it had not started"))
            }
            ConnectionWatch.Action.HideError -> m.webError = null
            is ConnectionWatch.Action.Reload -> shell?.reload(a.why)
        }
    }

    // ---------------------------------------------------------------- embedded Tailscale

    private fun refreshTs() {
        m.keepAlive = app.settings.keepAlive
        m.ts = TsView(EmbeddedTs.mode, TsNode.started, EmbeddedTs.gate(), EmbeddedTs.loginName(),
            TsNode.info.optString("tailnet").ifEmpty { null }, TsNode.info.optString("dnsName").ifEmpty { null },
            Tailnet.expiry(System.currentTimeMillis(), TsNode.info.optString("keyExpiry")), EmbeddedTs.nodeName(),
            app.settings.tsControl, TsNode.storedKeys() > 0 || TsNode.info.optString("loginName").isNotEmpty())
    }

    /** The node's state the host list's tailnet rows last followed (tsChanged looks at them again when it changes). */
    private var listGate: Tailnet.Gate? = null

    private fun tsChanged() {
        refreshTs()
        val g = m.ts.gate
        // The rows of the hosts the node carries follow its state: its sentence, or (Running) a look at each host. Only a
        // change: every listener call while Running would restart the looks in flight.
        if (g != listGate) {
            listGate = g
            if (m.screen == Screen.Hosts && !previewing) checks.checkAll(m.hosts.filter { EmbeddedTs.carries(it.origin) })
        }
        if (g == Tailnet.Gate.Ready) {
            if (tsLoginOpen) {
                tsLoginOpen = false
                Log.i(TAG, "tailscale login finished: back to the shell")
                startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            }
            val next = afterTsReady
            if (next != null) { afterTsReady = null; m.webGate = null; m.pairGate = null; next() }
        } else if (m.webGate != null && m.webGate != g && g != Tailnet.Gate.Starting) {
            m.webGate = g
        } else if (m.pairGate != null && m.pairGate != g && g != Tailnet.Gate.Starting) {
            m.pairGate = g
        }
    }

    /** 「登录 Tailscale」: the login link in a Custom Tab (asked for when the node has none yet). */
    override fun tsLogin() {
        lifecycleScope.launch {
            EmbeddedTs.start()
            var url = TsNode.authUrl
            if (url.isEmpty()) {
                EmbeddedTs.requestLogin()
                val t0 = android.os.SystemClock.elapsedRealtime()
                while (TsNode.authUrl.isEmpty() && TsNode.state != "Running" && android.os.SystemClock.elapsedRealtime() - t0 < 15_000) delay(150)
                url = TsNode.authUrl
            }
            if (url.isEmpty()) {
                if (TsNode.state == "Running") tsChanged() else m.notice = "暂时拿不到 Tailscale 登录链接，请检查网络后重试。"
                return@launch
            }
            tsLoginOpen = true
            Log.i(TAG, "tailscale login link opened")
            openExternal(url)
        }
    }

    override fun tsAdmin() { openExternal(Tailnet.adminUrl(app.settings.tsControl)) }

    override fun tsLogout() { m.dialog = Dialog.TsLogout }

    override fun tsLogoutConfirmed() {
        m.tsBusy = true
        EmbeddedTs.logout { err ->
            m.tsBusy = false
            m.notice = if (err == null) "已退出 Tailscale 登录。" else "退出登录时连不上 Tailscale（$err），本机登录信息已保留，请稍后再试。"
            app.auth.forgetAll()
            refreshTs()
        }
    }

    override fun setTsMode(mode: AppSettings.TsMode) {
        if (mode == app.settings.tsMode) return
        app.settings.tsMode = mode
        Log.i(TAG, "tailscale mode: ${mode.key}")
        app.auth.forgetAll() // the next open logs in again through the new path
        if (mode == AppSettings.TsMode.PHONE_APP) EmbeddedTs.stop { refreshTs() }
        else { if (m.hosts.any { Origins.isTailnet(it.origin) }) EmbeddedTs.start(); refreshTs() }
    }

    override fun setNodeName(name: String) { app.settings.tsNodeName = name; refreshTs() }

    private fun notificationsAllowed() = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    /** 「后台保持连接」: the setting, the notification permission (Android 13+), then the service. */
    override fun setKeepAlive(on: Boolean) {
        app.settings.keepAlive = on
        m.keepAlive = on
        watch.note("setting 后台保持连接 ${if (on) "on" else "off"}")
        if (on && !notificationsAllowed()) askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        if (on && EmbeddedTs.embedded && !TsNode.started && m.hosts.any { Origins.isTailnet(it.origin) }) EmbeddedTs.start()
        EmbeddedTs.syncKeepAlive()
        TsLifecycle.rearm()
    }

    override fun setAlerts(on: Boolean) {
        app.settings.alertsOn = on
        m.alertsOn = on
        if (on && !notificationsAllowed()) allowNotifications()
    }

    override fun muteAlerts(minutes: Int) {
        val until = if (minutes > 0) System.currentTimeMillis() + minutes * 60_000L else 0L
        app.settings.alertsMuteUntil = until
        m.alertsMuteUntil = until
    }

    override fun allowNotifications() {
        if (Build.VERSION.SDK_INT >= 33) askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun setBgMinutes(minutes: Int) {
        app.settings.bgCloseMinutes = minutes
        m.bgMinutes = app.settings.bgCloseMinutes
        watch.note("setting close after ${m.bgMinutes} min")
        TsLifecycle.rearm()
    }

    override fun setControl(url: String) {
        val u = url.trim()
        if (u.isNotEmpty() && Origins.origin(u) == null) { m.notice = "控制服务器地址无效。"; return }
        if (u == app.settings.tsControl) return
        EmbeddedTs.changeControl(u)
        app.auth.forgetAll()
        refreshTs()
    }

    /** 「复制诊断」: EmbeddedTs's sections plus the last page load's steps (`load`). */
    internal fun diagnostics(): JSONObject =
        EmbeddedTs.diagnostics(webViewVersion, shell?.nav?.toList() ?: emptyList()).put("load", JSONArray(pageLoad.log.toList()))

    override fun copyDiagnostics() {
        val json = diagnostics().toString(2)
        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("polyforge-diagnostics", json))
        m.notice = "诊断信息已复制（不含凭据、Cookie 和登录链接）。"
    }

    override fun licenses() {
        if (m.licenses == null) m.licenses = try {
            Licenses.parse(assets.open("licenses/go.json").use { it.readBytes().decodeToString() },
                assets.open("licenses/maven.json").use { it.readBytes().decodeToString() },
                assets.open("licenses/Apache-2.0.txt").use { it.readBytes().decodeToString() })
        } catch (e: Exception) { Log.i(TAG, "licenses: ${e.javaClass.simpleName}"); emptyList() }
        m.screen = Screen.Licenses
    }

    /** The host removed this phone; `read`: it is the one being opened or read, so the host list takes the screen. */
    private fun revoked(host: Host, message: String, read: Boolean) {
        Log.i(TAG, "device revoked by ${host.origin}")
        if (shell?.hostId == host.id) shell?.unload()
        refreshHosts()
        if (read) { pageLoad.cancel(); showHosts() }
        m.dialog = Dialog.Revoked(host, message)
    }

    // ---------------------------------------------------------------- WebShell.Events

    override fun reauth(reply: (Boolean) -> Unit) {
        val id = shell?.hostId ?: return reply(false)
        lifecycleScope.launch {
            val o = app.auth.login(id)
            val read = m.screen == Screen.Web && opening.reads(id, shell?.hostId)
            when (o) {
                is DeviceAuth.Outcome.Ok -> { Log.i(TAG, "reauth ok"); reply(true) }
                is DeviceAuth.Outcome.Revoked -> { Log.i(TAG, "reauth: revoked"); reply(false); revoked(o.host, o.message, read) }
                is DeviceAuth.Outcome.Failed -> {
                    Log.i(TAG, "reauth failed: ${o.failure.javaClass.simpleName}")
                    reply(false)
                    if (read) m.webBanner = when (o.failure) {
                        is HostApi.Failure.Unreachable -> "离线：${o.failure.message}"
                        else -> o.failure.message
                    }
                }
            }
        }
    }

    override fun theme(value: String, canvas: Int?) { m.themeSource = value; m.pageCanvas = canvas }

    override fun pageEdge() { pageEdge.declare(); m.webBottom = pageEdge.web }

    override fun pageKeyboard() { pageEdge.declareKeyboard(); m.webBottom = pageEdge.web }

    override fun mainFrameFailed(message: String, httpStatus: Int, tls: Boolean) {
        if (!opening.failed(shell?.hostId, watching = m.screen == Screen.Web)) { shell?.stopLoading(); return }
        val origin = m.webHost?.origin
        // A network error on a tailnet page: the watch recovers (probe, then one reload) before any error shows.
        if (watch.recovers(httpStatus, tls)) { run(watch.pageFailed(message)); return }
        showError(if (httpStatus == 403 && origin != null && EmbeddedTs.carries(origin)) Tailnet.d2Hint(message, EmbeddedTs.loginName()) else message)
    }

    override fun pageLoaded() = watch.pageLoaded()

    override fun pageNavigation(gen: Int) { opening.navigation(shell?.hostId, gen); followLoad() }

    override fun pageDocument(gen: Int) {
        opening.document(shell?.hostId, gen)
        pageConnection.hello()
        pageEdge.hello(); m.webBottom = pageEdge.web
    }

    override fun retryConnection() {
        watch.note("retry now (page's connection bar)")
        run(watch.retryNow())
    }

    override fun pageScript() { opening.script(shell?.hostId) }

    override fun renderGoneTooOften() {
        if (opening.failed(shell?.hostId, watching = m.screen == Screen.Web)) showError("页面多次崩溃，已停止自动重新加载。")
    }

    override val saveUi = object : Saves.Ui {
        override fun saved(name: String, uri: Uri, mime: String) { m.savedHint = SavedHint("已存到「下载」 · $name", uri, mime) }
        override fun saveFailed(message: String) { m.savedHint = SavedHint(message) }
        override fun askStoragePermission() = askStorage.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        override fun share(intent: Intent) {
            try { startActivity(intent) } catch (_: ActivityNotFoundException) { m.savedHint = SavedHint("没有可以分享到的应用。") }
        }
    }

    // ---------------------------------------------------------------- the page's host switcher (「乙」)

    private var hostsProbedAt = 0L

    override fun listHosts(): JSONArray {
        refreshHosts()
        val list = HostSwitch.list(m.hosts, m.status, shell?.hostId)
        // The answer is what the host list knew; a look at every host (at most every 30 s) freshens the next one.
        val now = SystemClock.elapsedRealtime()
        if (now - hostsProbedAt > 30_000) { hostsProbedAt = now; probeAll() }
        return list
    }

    override fun switchHost(id: String, reply: (JSONObject) -> Unit) {
        when (val p = HostSwitch.plan(id, app.hosts.all(), shell?.hostId, app.auth::holds)) {
            HostSwitch.Plan.Current -> reply(HostSwitch.ok())
            is HostSwitch.Plan.Refuse -> reply(p.json())
            is HostSwitch.Plan.Show -> switchTo(p.host, login = false, reply)
            is HostSwitch.Plan.Login -> switchTo(p.host, login = true, reply)
        }
    }

    /**
     * switchHost to `host`: its node path, then (`login`) the device login first, since only a host that let this phone
     * in replaces the page; without `login` its own login is still in the WebView (DeviceAuth.holds, B21).
     */
    private fun switchTo(host: Host, login: Boolean, reply: (JSONObject) -> Unit) {
        val turn = opening.turn
        lifecycleScope.launch {
            Log.i(TAG, "page asked to switch hosts" + if (login) "" else "; its own login is still in the WebView")
            if (EmbeddedTs.carries(host.origin)) {
                val g = EmbeddedTs.awaitReady(null)
                if (g != Tailnet.Gate.Ready) { reply(HostSwitch.failure("tailscale", Tailnet.gateText(g))); return@launch }
            }
            val shown = if (!login) host else when (val o = app.auth.login(host.id)) {
                is DeviceAuth.Outcome.Ok -> o.host
                is DeviceAuth.Outcome.Revoked -> { refreshHosts(); reply(HostSwitch.failure("revoked", o.message)); return@launch }
                is DeviceAuth.Outcome.Failed -> {
                    val why = failureText(host.origin, o.failure)
                    // What the login met is the host list's newest look at that host too.
                    m.status = m.status + (host.id to if (o.failure is HostApi.Failure.Refused) HostStatus.Refused(why) else HostStatus.Offline(why))
                    reply(HostSwitch.failure(HostSwitch.code(o.failure), why))
                    return@launch
                }
            }
            reply(HostSwitch.ok())
            if (!opening.current(turn)) return@launch
            m.webHost = shown; m.webError = null; m.webBanner = null; m.webGate = null
            beginLoad(listOf(PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
            show(shown, opening.entered(shown.id))
        }
    }

    override fun openHostList() = showHosts()

    override fun openSaved() {
        val hint = m.savedHint ?: return
        val uri = hint.uri ?: return
        m.savedHint = null
        try {
            startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, hint.mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        } catch (_: ActivityNotFoundException) {
            m.savedHint = SavedHint("没有能打开这个文件的应用。文件在「下载」里。")
        }
    }

    override fun openExternal(url: String) = openExternalLink(this, url)

    /** The active host's preview in the app's preview screen, with that host's login and pinned certificate. */
    override fun openPreview(url: String) {
        val host = shell?.hostId?.let { app.hosts.get(it) } ?: return
        Log.i(TAG, "preview of the active host")
        PreviewActivity.open(this, PreviewActivity.Request(url, host.origin, host.pinnedCa))
    }

    override fun chooseFiles(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
        fileCallback?.onReceiveValue(null)
        fileCallback = callback
        val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        val kind = FileChooserPolicy.kind(params.acceptTypes)
        Log.i(TAG, "file chooser: ${kind.javaClass.simpleName} multiple=$multiple")
        try {
            when (val k = kind) {
                FileChooserPolicy.Kind.Images -> {
                    val req = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                    if (multiple) pickImages.launch(req) else pickImage.launch(req)
                }
                is FileChooserPolicy.Kind.Documents -> {
                    val types = k.mimeTypes.toTypedArray()
                    if (multiple) openDocs.launch(types) else openDoc.launch(types)
                }
            }
        } catch (_: ActivityNotFoundException) {
            deliver(emptyList()); return true
        }
        return true
    }

    private fun deliver(uris: List<Uri>) {
        val cb = fileCallback ?: return
        fileCallback = null
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    // ---------------------------------------------------------------- pairing

    override fun scanned(text: String) {
        val link = Origins.pairingLink(text)
        if (link == null) {
            val hostUrl = Origins.hostAddressCode(text)
            Log.i(TAG, "scanned a code that is not a pairing link (host address: ${hostUrl != null})")
            if (hostUrl != null) { m.scanHostUrl = hostUrl; m.scanError = null }
            else { m.scanHostUrl = null; m.scanError = "这不是 Polyforge 主机的配对二维码。" }
            m.screen = Screen.Scan
            return
        }
        m.pairError = null; m.pairBusy = false
        m.screen = Screen.Confirm(link)
    }

    override fun pickImage() {
        try { qrFromImage.launch("image/*") } catch (_: ActivityNotFoundException) { m.scanError = "没有可以选择图片的应用。" }
    }

    private fun decodeImage(uri: Uri) {
        lifecycleScope.launch {
            val text = withContext(Dispatchers.IO) {
                try { contentResolver.openInputStream(uri)?.use { decodeQr(it.readBytes()) } } catch (_: Exception) { null }
            }
            if (text == null) { m.scanHostUrl = null; m.scanError = "图片里没有找到二维码。"; m.screen = Screen.Scan } else scanned(text)
        }
    }

    internal fun decodeQr(bytes: ByteArray): String? {
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
        var sample = 1
        while (maxOf(opts.outWidth, opts.outHeight) / sample > 2048) sample *= 2
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
        val px = IntArray(bmp.width * bmp.height)
        bmp.getPixels(px, 0, bmp.width, 0, 0, bmp.width, bmp.height)
        return QrImage.decode(bmp.width, bmp.height, px)
    }

    override fun confirmPair(link: Origins.PairingLink) { pairWith(link.origin, { confirmPair(link) }) { app.auth.pair(link) } }

    /**
     * Pairs with the host at `origin` (`pair`), again (`again`) once Tailscale is ready when it has to wait for the user.
     * A pairing the user left is finished, its host is in the list; the screen stays where the user went.
     */
    private fun pairWith(origin: String, again: () -> Unit, pair: suspend () -> DeviceAuth.Paired) {
        if (m.pairBusy) return
        m.pairBusy = true; m.pairError = null; m.pairGate = null
        val turn = opening.pairing()
        lifecycleScope.launch {
            if (!tsReadyForPairing(origin, turn, again)) return@launch
            val r = pair()
            if (!opening.current(turn)) refreshHosts() else when (r) {
                is DeviceAuth.Paired.Ok -> paired(r.host)
                is DeviceAuth.Paired.Failed -> { m.pairBusy = false; m.pairError = failureText(origin, r.failure) }
            }
            pairingEnded(origin)
        }
    }

    /** The proxy stops allowing `origin` for its pairing (another pairing's stays). */
    private fun pairingEnded(origin: String) {
        if (!m.pairBusy && EmbeddedTs.pairing == origin) { EmbeddedTs.pairing = null; EmbeddedTs.applyProxy() }
    }

    /**
     * A tailnet pairing target in the 「内置」 mode: the node must be Running and its proxy must allow the new origin
     * (not in the host list yet). False = the screen now waits for the user (login, approval) or shows why not, or the
     * user left meanwhile.
     */
    private suspend fun tsReadyForPairing(origin: String, turn: Int, again: () -> Unit): Boolean {
        if (!EmbeddedTs.carries(origin)) return true
        EmbeddedTs.pairing = origin
        val g = EmbeddedTs.awaitReady(null)
        if (!opening.current(turn)) { pairingEnded(origin); return false }
        if (g == Tailnet.Gate.Ready) { EmbeddedTs.applyProxy(); return true }
        m.pairBusy = false
        m.pairGate = g
        afterTsReady = again
        return false
    }

    /** The claim stored the device's cookie already: the page loads without another login. */
    private fun paired(host: Host) {
        Log.i(TAG, "paired with ${host.origin}")
        m.pairBusy = false
        refreshHosts()
        EmbeddedTs.applyProxy()
        beginLoad(listOf(PageLoad.Step.DOWNLOAD, PageLoad.Step.START)) // Tailscale and the login were the pairing's
        show(host, opening.entered(host.id))
    }

    override fun submitManual(address: String, key: String) {
        val origin = Origins.manualOrigin(address)
        if (origin == null) { m.pairError = "地址无效：填写 http:// 或 https:// 开头的主机地址，例如 http://203.0.113.10:30080。"; return }
        if (Origins.isCleartext(origin)) { m.dialog = Dialog.Cleartext(origin, key); return }
        cleartextAccepted(origin, key)
    }

    override fun cleartextAccepted(origin: String, key: String) {
        pairWith(origin, { cleartextAccepted(origin, key) }) { app.auth.pairWithKey(origin, key) }
    }

    override fun askRename(host: Host) { m.dialog = Dialog.Rename(host) }

    override fun rename(host: Host, name: String) {
        app.hosts.rename(host.id, name)
        refreshHosts()
        m.dialog = null
    }

    override fun askRemove(host: Host) { m.dialog = Dialog.Remove(host) }

    override fun askForgetTrust(host: Host) { m.dialog = Dialog.ForgetTrust(host) }

    /**
     * 设置 → 主机证书: the pinned certificate goes (hosts.json), WebView forgets the chains it accepted, and that
     * host's page, if loaded, goes too (its open connections would outlive the trust); the host stays and opens with
     * a new login — against the system's roots, which refuse the certificate it signs itself with.
     */
    override fun forgetTrust(host: Host) {
        app.hosts.update(host.id) { it.copy(ca = null) }
        if (shell?.hostId == host.id) shell?.unload()
        app.auth.forget(host.id)
        shell?.forgetTrust(host.id)
        refreshHosts()
        m.notice = "已移除对 ${Origins.displayName(host.origin)} 证书的信任。要再连这台主机，请在主机上重新生成二维码扫码配对。"
    }

    override fun remove(host: Host) {
        lifecycleScope.launch {
            if (shell?.hostId == host.id) shell?.unload()
            val told = app.auth.remove(host.id)
            refreshHosts()
            EmbeddedTs.applyProxy()
            m.notice = if (told || host.revoked) "已移除 ${host.origin}" else "已从手机移除 ${host.origin}（未能通知主机，请在主机的设备列表里移除这台手机）"
        }
    }

    // ---------------------------------------------------------------- tests

    /**
     * Redroid E2E only (TESTA/AND4 security fix): commands queued by TestHookActivity, which exists only in the redroid
     * build type's sources and manifest (not exported; e2e starts it as root). The debug APK the owner installs has no
     * hook code and no hook strings; nothing here reads intent extras.
     */
    private fun runTestHooks() {
        while (true) { val c = ShellTestHooks.queue.poll() ?: break; c(this) }
    }

    companion object {
        const val TAG = "PF-SHELL"
        const val EXIT_HINT_MS = 2_500L
    }
}
