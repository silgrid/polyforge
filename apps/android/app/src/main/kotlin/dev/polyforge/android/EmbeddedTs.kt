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

object EmbeddedTs {
    private const val TAG = "PF-SHELL"
    private lateinit var app: PolyforgeApp
    private val main = Handler(Looper.getMainLooper())

    val listeners = CopyOnWriteArrayList<() -> Unit>()
    val restartListeners = CopyOnWriteArrayList<() -> Unit>()

    @Volatile var applied: Tailnet.ProxyPlan? = null; private set
    @Volatile var proxyMode = "none"; private set
    @Volatile var pairing: String? = null
    private var applying: Tailnet.ProxyPlan? = null
    private val appliedWaiters = mutableListOf<CompletableDeferred<Unit>>()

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

    fun syncKeepAlive() = KeepAliveService.sync(app, app.settings.keepAlive)

    val mode get() = app.settings.tsMode
    val embedded get() = mode == AppSettings.TsMode.EMBEDDED

    fun carries(origin: String) = Tailnet.carries(mode, origin)

    fun gate(): Tailnet.Gate = Tailnet.gate(TsNode.started, TsNode.state, TsNode.authUrl,
        TsNode.info.optBoolean("keyExpired"), TsNode.startError, TsNode.control)

    fun loginName(): String? = TsNode.info.optString("loginName").ifEmpty { null }

    fun nodeName() = Tailnet.nodeName(app.settings.tsNodeName, Build.MODEL)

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

    fun transportFor(origin: String): Transport? {
        if (!carries(origin) || !TsNode.started) return null
        return TsTransport { m, u, h, b, t -> Tsbridge.fetch(m, u, h, b, t) }
    }

    fun webViewSupported() = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)

    // Without reverse bypass the override covers everything, so it is set only while a tailnet host is shown.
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

    // The override must be in force (its listener fired) before the WebView loads.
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

    fun webProxyCredential(host: String, realm: String): Pair<String, String>? {
        if (!embedded || !TsNode.started || realm != "polyforge" || host != "127.0.0.1") return null
        return Tsbridge.proxyUser() to Tsbridge.proxyPass()
    }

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

    fun tunnelBytes(origin: String): Long? {
        if (!carries(origin) || !TsNode.started || !origin.startsWith("https://")) return null
        val t = Targets.parse(origin) ?: return null
        return try {
            JSONObject(Tsbridge.proxyStatsJSON()).optJSONObject("targets")?.optJSONObject(t.hostPort)?.optLong("bytesDown") ?: 0L
        } catch (_: Exception) { null }
    }

    suspend fun probe(origin: String, timeoutMs: Long = 10_000): JSONObject {
        val t = Targets.parse(origin) ?: return JSONObject().put("ok", false).put("err", "bad origin")
        return withContext(Dispatchers.IO) {
            try { JSONObject(Tsbridge.probeTarget(t.hostPort, timeoutMs)) } catch (e: Exception) { JSONObject().put("ok", false).put("err", e.message) }
        }
    }

    fun requestLogin() { start(); TsNode.login() }

    fun logout(done: (String?) -> Unit) = TsNode.logout { err -> main.post { done(err); listeners.forEach { it() } } }

    fun changeControl(url: String) {
        clearProxy()
        app.settings.tsControl = url
        app.settings.tsSuffix = null
        Origins.tailnetSuffix = null
        TsNode.forget { main.post { start() } }
    }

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
