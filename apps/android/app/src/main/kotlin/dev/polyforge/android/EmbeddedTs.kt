package dev.polyforge.android

import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import dev.polyforge.tsbridge.Tsbridge
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The embedded Tailscale node in the shell (plan §2.7, S9): started on demand in the 「内置」 mode (the default, A20 = go),
 * foreground only (TsLifecycle, A17), the local proxy for the WebView's tailnet hosts only (ProxyController reverse
 * bypass), the node itself for the native client's (TsTransport → Tsbridge.fetch, same allowlist), and the node's state
 * for the screens. Main thread unless noted.
 */
object EmbeddedTs {
    private const val TAG = "PF-SHELL"
    private lateinit var app: PolyforgeApp
    private val main = Handler(Looper.getMainLooper())

    /** Main-thread listeners: the node's state, account or proxy changed. */
    val listeners = CopyOnWriteArrayList<() -> Unit>()
    /** Main-thread listeners: the node came back after a background close (TsLifecycle). */
    val restartListeners = CopyOnWriteArrayList<() -> Unit>()

    /** The ProxyController override in force (null = none). */
    @Volatile var applied: Tailnet.ProxyPlan? = null; private set
    @Volatile var proxyMode = "none"; private set
    /** A tailnet origin being paired (not in the host list yet): the proxy must allow it meanwhile. */
    @Volatile var pairing: String? = null
    private var applying: Tailnet.ProxyPlan? = null
    private val appliedWaiters = mutableListOf<CompletableDeferred<Unit>>()

    /** AND4: the page's connection watchdog and its ring buffer of triggers (process-wide; main thread). */
    val watch = ConnectionWatch(System::currentTimeMillis)
    private var lastState = ""

    fun init(a: PolyforgeApp) {
        app = a
        TsNode.listeners.add { main.post { onNodeChanged() } }
        TsLifecycle.trace = { what -> main.post { watch.note(what) } }
        TsLifecycle.restart = {
            main.post {
                start()
                restartListeners.forEach { it() }
            }
        }
        KeepAliveService.onChanged = {
            main.post {
                watch.note("keep-alive service ${if (KeepAliveService.running) "running" else "stopped"}")
                TsLifecycle.rearm()
                listeners.forEach { it() }
            }
        }
    }

    /** 「后台保持连接」: the service runs while the setting is on and the node is in use (call from the foreground). */
    fun syncKeepAlive() = KeepAliveService.sync(app, BackgroundPolicy.serviceWanted(app.settings.keepAlive, embedded, TsNode.started))

    val mode get() = app.settings.tsMode
    val embedded get() = mode == AppSettings.TsMode.EMBEDDED

    /** The embedded node carries `origin` (「内置」 mode and a tailnet address). */
    fun carries(origin: String) = Tailnet.carries(mode, origin)

    fun gate(): Tailnet.Gate = Tailnet.gate(TsNode.started, TsNode.state, TsNode.authUrl,
        TsNode.info.optBoolean("keyExpired"), TsNode.startError, TsNode.control)

    fun loginName(): String? = TsNode.info.optString("loginName").ifEmpty { null }

    fun nodeName() = Tailnet.nodeName(app.settings.tsNodeName, Build.MODEL)

    /** Starts the node if the 「内置」 mode is on (idempotent); the proxy override follows once it exists. */
    fun start() {
        if (!embedded) return
        if (TsNode.started) { applyProxy(); return }
        val control = app.settings.tsControl
        TsNode.start(control, nodeName()) { err ->
            main.post {
                if (err != null) Log.i(TAG, "embedded node failed to start") else applyProxy()
                listeners.forEach { it() }
            }
        }
    }

    /** The 「使用手机上的 Tailscale App」 mode or a mode change: node closed (state kept), no proxy override. */
    fun stop(done: () -> Unit = {}) {
        clearProxy()
        TsNode.close { main.post { listeners.forEach { it() }; done() } }
    }

    private fun onNodeChanged() {
        val st = (if (TsNode.started) "" else "stopped/") + TsNode.state
        if (st != lastState) { watch.note("node state $st"); lastState = st }
        if (TsLifecycle.inForeground) syncKeepAlive()
        val suffix = TsNode.info.optString("magicDNSSuffix").trim('.')
        if (suffix.isNotEmpty() && suffix != app.settings.tsSuffix) {
            app.settings.tsSuffix = suffix
            Origins.tailnetSuffix = suffix
            Log.i(TAG, "tailnet suffix learned")
            applyProxy()
        }
        listeners.forEach { it() }
    }

    // ---------------------------------------------------------------- the local proxy

    /** HostApi's transport for `origin`: the embedded node (Tsbridge.fetch) when it carries the host and runs; null = direct. */
    fun transportFor(origin: String): Transport? {
        if (!carries(origin) || !TsNode.started) return null
        return TsTransport { m, u, h, b, t -> Tsbridge.fetch(m, u, h, b, t) }
    }

    /** True when the WebView can be pointed at the local proxy at all. */
    fun webViewSupported() = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)

    /**
     * plan §2.7.2 step 5: ProxyController reverse bypass, so only the tailnet hosts in the list go through the proxy; the
     * proxy's allowlist is the same set. Without reverse-bypass support the override is set only while a tailnet host
     * is shown (prepareWeb) and covers all traffic then (the WebView only loads that one origin).
     */
    fun applyProxy() {
        if (!embedded || !TsNode.started) return
        val plan = Tailnet.proxyPlan(Tsbridge.proxyAddr(), origins())
        TsNode.setTargets(plan?.allowlist ?: "")
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)) return
        if (plan == null) { clearProxy(); return }
        if (plan == applied || plan == applying) return
        val b = ProxyConfig.Builder().addProxyRule(plan.proxy)
        plan.hosts.forEach { b.addBypassRule(it) }
        b.setReverseBypassEnabled(true)
        set(b.build(), plan, "reverse-bypass")
    }

    private fun set(cfg: ProxyConfig, plan: Tailnet.ProxyPlan, mode: String) {
        if (!webViewSupported()) return
        applying = plan
        val t0 = SystemClock.elapsedRealtime()
        ProxyController.getInstance().setProxyOverride(cfg, { main.post(it) }) {
            if (applying === plan) applying = null
            applied = plan; proxyMode = mode
            Log.i(TAG, "proxy override applied ($mode, ${plan.hosts.size} hosts, ${SystemClock.elapsedRealtime() - t0} ms)")
            appliedWaiters.toList().forEach { it.complete(Unit) }; appliedWaiters.clear()
        }
    }

    private fun origins() = app.hosts.all().map { it.origin } + listOfNotNull(pairing)

    fun clearProxy() {
        if (applied == null && applying == null) return
        applying = null
        if (!webViewSupported()) { applied = null; return }
        ProxyController.getInstance().clearProxyOverride({ main.post(it) }) {
            applied = null; proxyMode = "none"
            Log.i(TAG, "proxy override cleared")
        }
    }

    /**
     * Before the WebView loads `origin`: when the embedded node carries it, the override must be in force (the
     * listener fired, §2.7.2); without reverse bypass, all traffic goes through the proxy while it is shown, and the
     * override is dropped for a direct host.
     */
    suspend fun prepareWeb(origin: String) {
        if (!carries(origin)) {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)) clearProxy()
            return
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)) {
            val plan = Tailnet.proxyPlan(Tsbridge.proxyAddr(), listOf(origin)) ?: return
            TsNode.setTargets(Tailnet.proxyPlan(Tsbridge.proxyAddr(), origins())?.allowlist ?: plan.allowlist)
            if (applied != plan) {
                val w = CompletableDeferred<Unit>().also { appliedWaiters += it }
                set(ProxyConfig.Builder().addProxyRule(plan.proxy).build(), plan, "all-traffic")
                withTimeoutOrNull(5_000) { w.await() }
            }
            return
        }
        applyProxy()
        val host = Targets.parse(origin)?.host
        if (applied?.hosts?.contains(host) == true) return
        val w = CompletableDeferred<Unit>().also { appliedWaiters += it }
        withTimeoutOrNull(5_000) { w.await() }
    }

    /** The WebView's 407 (realm "polyforge" of the local proxy, host 127.0.0.1): answer only while the node runs. */
    fun webProxyCredential(host: String, realm: String): Pair<String, String>? {
        if (!embedded || !TsNode.started || realm != "polyforge" || host != "127.0.0.1") return null
        return Tsbridge.proxyUser() to Tsbridge.proxyPass()
    }

    // ---------------------------------------------------------------- waiting, probing

    /**
     * Starts the node if needed and waits up to `timeoutMs` until it is Running and the proxy plan includes `origin`, or
     * until it needs the user (login, approval). Returns what the screen has to show.
     */
    suspend fun awaitReady(origin: String?, timeoutMs: Long = 30_000): Tailnet.Gate {
        if (!webViewSupported()) return Tailnet.Gate.Failed("这台手机的 Android System WebView 不支持代理设置，内置 Tailscale 无法使用。请更新 WebView，或在「设置 → Tailscale 连接方式」改用手机上的 Tailscale App。")
        start()
        val t0 = SystemClock.elapsedRealtime()
        while (true) {
            val g = gate()
            when (g) {
                Tailnet.Gate.Ready -> { if (origin != null) prepareWeb(origin); return g }
                is Tailnet.Gate.NeedsLogin -> if (g.url.isNotEmpty() || SystemClock.elapsedRealtime() - t0 > 4_000) return g
                is Tailnet.Gate.NeedsApproval, is Tailnet.Gate.Failed -> return g
                Tailnet.Gate.Starting -> Unit
            }
            if (SystemClock.elapsedRealtime() - t0 > timeoutMs) return Tailnet.Gate.Failed("内置 Tailscale 连接超时（${timeoutMs / 1000} 秒）。请检查网络后重试。")
            delay(150)
        }
    }

    /**
     * ANDLOAD: the bytes the WebView received so far through the proxy's CONNECT tunnels to `origin` (live while a tunnel
     * is open). Only an https tailnet host carried by the node has them; null for any other (plain http through the
     * proxy and direct hosts are not counted). Call off the main thread (StatusJSON asks the node).
     */
    fun tunnelBytes(origin: String): Long? {
        if (!carries(origin) || !TsNode.started || !origin.startsWith("https://")) return null
        val t = Targets.parse(origin) ?: return null
        return try {
            val proxy = JSONObject(Tsbridge.statusJSON()).optJSONObject("proxy") ?: return null
            proxy.optJSONObject("targets")?.optJSONObject(t.hostPort)?.optLong("bytesDown") ?: 0L
        } catch (_: Exception) { null }
    }

    /** 「重连中」 (AND-DIAG §4): TCP probe of the host through the node, ≤ 10 s, before (re)loading. */
    suspend fun probe(origin: String, timeoutMs: Long = 10_000): JSONObject {
        val t = Targets.parse(origin) ?: return JSONObject().put("ok", false).put("err", "bad origin")
        return withContext(Dispatchers.IO) {
            try { JSONObject(Tsbridge.probeTarget(t.hostPort, timeoutMs)) } catch (e: Exception) { JSONObject().put("ok", false).put("err", e.message) }
        }
    }

    /** Asks the node for a login link (after Logout it already has one; after a key expiry it needs this). */
    fun requestLogin() { start(); TsNode.login() }

    /** Logout at the control server; the node is back in NeedsLogin with a fresh link. */
    fun logout(done: (String?) -> Unit) = TsNode.logout { err -> main.post { done(err); listeners.forEach { it() } } }

    /** Another control server: the stored node (keys, profile) belongs to the old one, so it is dropped. */
    fun changeControl(url: String) {
        clearProxy()
        app.settings.tsControl = url
        app.settings.tsSuffix = null
        Origins.tailnetSuffix = null
        TsNode.forget()
        main.postDelayed({ start() }, 300)
    }

    // ---------------------------------------------------------------- diagnostics

    /** 「复制诊断」 (AND-DIAG §4): node, proxy counters and events, recent node log; no credential, cookie or login link. */
    fun diagnostics(webViewVersion: String, nav: List<String>): JSONObject = JSONObject()
        .put("schema", "pf-android-diag/2")
        .put("app", BuildConfig.VERSION_NAME + " (" + BuildConfig.VERSION_CODE + ")")
        .put("device", Build.MANUFACTURER + " " + Build.MODEL + " Android " + Build.VERSION.RELEASE + " SDK " + Build.VERSION.SDK_INT)
        .put("webView", webViewVersion)
        .put("mode", mode.key)
        .put("control", if (app.settings.tsControl.isEmpty()) "tailscale" else "custom")
        .put("node", try { JSONObject(Tsbridge.nodeJSON()) } catch (_: Exception) { JSONObject() })
        .put("status", TsNode.status())
        .put("proxyMode", proxyMode)
        .put("proxyHosts", JSONArray(applied?.hosts ?: emptyList<String>()))
        // How the node reaches each of them: direct, a peer relay or DERP (its region); never an address.
        .put("paths", try { JSONArray(Tsbridge.pathsJSON((applied?.hosts ?: emptyList()).joinToString(","))) } catch (_: Exception) { JSONArray() })
        .put("proxyEvents", try { JSONArray(Tsbridge.proxyEventsJSON()) } catch (_: Exception) { JSONArray() })
        .put("defaultRoute", Tsbridge.defaultRouteInterface())
        .put("background", JSONObject().put("closeMinutes", app.settings.bgCloseMinutes).put("keepAlive", app.settings.keepAlive)
            .put("serviceRunning", KeepAliveService.running).put("debugCloseSec", TsLifecycle.closeAfterSec))
        .put("defaultNetwork", TsNode.current?.toString() ?: "none")
        .put("networks", TsNode.networks())
        .put("watch", watch.state.toString())
        .put("reconnect", JSONArray(watch.log.toList()))
        .put("nav", JSONArray(nav))
        .put("log", JSONArray(TsNode.recentLogs(80)))
}
