package dev.polyforge.android

import android.app.Application
import android.content.Context
import android.os.Build
import android.util.Log
import android.webkit.CookieManager
import android.webkit.WebStorage
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.withContext
import java.io.File
import java.security.cert.X509Certificate

open class PolyforgeApp : Application() {
    lateinit var hosts: HostStore; private set
    lateinit var creds: CredentialStore; private set
    lateinit var auth: DeviceAuth; private set
    lateinit var settings: AppSettings; private set

    override fun onCreate() {
        super.onCreate()
        TsNode.init(this)
        settings = AppSettings(this)
        TsLifecycle.closeAfterMs = {
            BackgroundPolicy.closeAfterMs(settings.bgCloseMinutes, KeepAliveService.running, TsLifecycle.closeAfterSec.takeIf { it > 0 })
        }
        TsLifecycle.install()
        Origins.tailnetSuffix = settings.tsSuffix
        hosts = HostStore(File(noBackupFilesDir, "hosts.json"))
        creds = CredentialStore(noBackupFilesDir, KeystoreBox("pf-device-credentials"), packageName)
        // The embedded node starts on demand (a tailnet host is opened or 「登录 Tailscale」 tapped), foreground only.
        EmbeddedTs.init(this)
        auth = DeviceAuth(hosts, creds, WebCookieJar, deviceName(), api = ::api, readCa = ::readCa)
        AlertPoller(hosts = { hosts.all() }, cookie = { id, fresh -> auth.cookie(id, fresh) },
            read = { h, cookie -> api(h.origin, h.pinnedCa).alerts(cookie) }, shade = NotificationShade(this),
            muted = { AlertWatch.muted(settings.alertsOn, settings.alertsMuteUntil, System.currentTimeMillis()) }, log = ::alertLog)
            .start(CoroutineScope(SupervisorJob() + Dispatchers.IO)) { TsLifecycle.inForeground || KeepAliveService.running }
    }

    /**
     * The host API client for `origin`: through the embedded node when it carries the host (S9), else direct; a host
     * paired with its own certificate (`ca`, PinnedCa) trusts that certificate alone — the embedded node's fetch cannot
     * do that (it verifies the system's roots: tsbridge), so such a host carried by the node gets Failure.PinnedViaEmbedded.
     */
    fun api(origin: String, ca: X509Certificate?): HostApi = when {
        ca != null && EmbeddedTs.carries(origin) -> HostApi(origin, pinnedViaEmbedded)
        ca != null -> HostApi(origin, HttpUrlTransport(HttpUrlTransport.Tls.Pinned(ca)))
        else -> EmbeddedTs.transportFor(origin)?.let { HostApi(origin, it) } ?: HostApi(origin)
    }

    /** The client that reads a host's certificate before pairing (HostApi.hostCa): direct, its TLS unverified, the pin checks it. */
    fun readCa(origin: String): HostApi =
        if (EmbeddedTs.carries(origin)) HostApi(origin, pinnedViaEmbedded) else HostApi(origin, HttpUrlTransport(HttpUrlTransport.Tls.Reading))

    private val pinnedViaEmbedded = Transport { _, _, _, _, _ -> throw PinnedTlsException(null) }

    /** The name the host lists this phone under (AH §3.2: 1–64 characters, no control characters). */
    private fun deviceName(): String {
        val model = (Build.MODEL ?: "").trim()
        val maker = (Build.MANUFACTURER ?: "").trim()
        val name = if (model.startsWith(maker, ignoreCase = true) || maker.isEmpty()) model else "$maker $model"
        return name.filter { it.code >= 0x20 && it.code != 0x7f }.take(64).ifBlank { "Android" }
    }
}

/** App settings without secrets. */
class AppSettings(ctx: Context) {
    private val p = ctx.getSharedPreferences("settings", Context.MODE_PRIVATE)

    enum class TsMode(val key: String) { PHONE_APP("phone-app"), EMBEDDED("embedded") }

    init {
        // AND2's builds stored "tsMode" without offering a choice (the embedded mode was not open yet): not a user's
        // decision, so it is dropped and S9's default (内置) applies.
        if (p.contains("tsMode")) p.edit().remove("tsMode").apply()
    }

    /**
     * 「Tailscale 连接方式」(plan §2.2, A20 = go): 「内置」 by default, 「使用手机上的 Tailscale App」 as the fallback.
     * A build without the embedded node (EMBEDDED_TS_ENABLED false) always uses the phone's app.
     */
    var tsMode: TsMode
        get() = if (!BuildConfig.EMBEDDED_TS_ENABLED) TsMode.PHONE_APP
            else TsMode.entries.firstOrNull { it.key == p.getString("tailscaleMode", null) } ?: TsMode.EMBEDDED
        set(v) { p.edit().putString("tailscaleMode", v.key).apply() }

    /** 高级: a custom control server (Headscale, tests); "" = Tailscale's. */
    var tsControl: String
        get() = p.getString("tsControl", "")!!
        set(v) { p.edit().putString("tsControl", v.trim()).apply() }

    /** The node name the user typed before the first login ("" = Tailnet.nodeName default). */
    var tsNodeName: String
        get() = p.getString("tsNodeName", "")!!
        set(v) { p.edit().putString("tsNodeName", v.trim()).apply() }

    /** 设置 → 后台: minutes in the background before the embedded node closes (owner: 10 by default, 1–60). */
    var bgCloseMinutes: Int
        get() = BackgroundPolicy.clampMinutes(p.getInt("bgCloseMinutes", BackgroundPolicy.DEFAULT_MINUTES))
        set(v) { p.edit().putInt("bgCloseMinutes", BackgroundPolicy.clampMinutes(v)).apply() }

    /** 设置 → 后台保持连接 (default off): a foreground service keeps the node running in the background. */
    var keepAlive: Boolean
        get() = p.getBoolean("keepAlive", false)
        set(v) { p.edit().putBoolean("keepAlive", v).apply() }

    /** 设置 → 告警通知 (default on): the paired hosts' alerts as notifications. Per phone. */
    var alertsOn: Boolean
        get() = p.getBoolean("alertsOn", true)
        set(v) { p.edit().putBoolean("alertsOn", v).apply() }

    /** Muted until then (the phone's clock, ms; 0 = not muted). */
    var alertsMuteUntil: Long
        get() = p.getLong("alertsMuteUntil", 0)
        set(v) { p.edit().putLong("alertsMuteUntil", v).apply() }

    /** The notification permission was asked once for the alerts (Android 13+): later the settings row asks. */
    var alertsAsked: Boolean
        get() = p.getBoolean("alertsAsked", false)
        set(v) { p.edit().putBoolean("alertsAsked", v).apply() }

    /** The logged-in tailnet's MagicDNS suffix, learned from the node (Origins.tailnetSuffix). */
    var tsSuffix: String?
        get() = p.getString("tsSuffix", null)
        set(v) { p.edit().putString("tsSuffix", v).apply() }
}

/** CookieManager + WebStorage behind DeviceAuth's CookieJar. */
object WebCookieJar : CookieJar {
    override suspend fun put(origin: String, setCookie: String) {
        val done = CompletableDeferred<Boolean>()
        withContext(Dispatchers.Main) {
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setCookie(origin, setCookie) { ok -> done.complete(ok) }
        }
        val ok = done.await()
        withContext(Dispatchers.Main) { CookieManager.getInstance().flush() }
        Log.i(TAG, "cookie stored for $origin ok=$ok") // the value never reaches the log
    }

    override suspend fun clear(origin: String) {
        val names = HostApi.cookieNames(origin)
        val done = names.map { CompletableDeferred<Boolean>() }
        withContext(Dispatchers.Main) {
            val secure = if (origin.startsWith("https://")) "; Secure" else ""
            names.forEachIndexed { i, name -> CookieManager.getInstance().setCookie(origin, "$name=; Max-Age=0; Path=/$secure") { done[i].complete(it) } }
            WebStorage.getInstance().deleteOrigin(origin)
        }
        done.forEach { it.await() }
        withContext(Dispatchers.Main) { CookieManager.getInstance().flush() }
        Log.i(TAG, "cookie and site data cleared for $origin")
    }

    const val TAG = "PF-SHELL"
}
