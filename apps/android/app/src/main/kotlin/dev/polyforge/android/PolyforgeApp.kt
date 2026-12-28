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
        EmbeddedTs.init(this)
        auth = DeviceAuth(hosts, creds, WebCookieJar, deviceName(), api = ::api, readCa = ::readCa)
        AlertPoller(hosts = { hosts.all() }, cookie = { id, fresh -> auth.cookie(id, fresh) },
            read = { h, cookie -> api(h.origin, h.pinnedCa).alerts(cookie) }, shade = NotificationShade(this),
            muted = { AlertWatch.muted(settings.alertsOn, settings.alertsMuteUntil, System.currentTimeMillis()) }, log = ::alertLog)
            .start(CoroutineScope(SupervisorJob() + Dispatchers.IO)) { TsLifecycle.inForeground || KeepAliveService.running }
    }

    /**
     * A host paired with its own certificate (`ca`) trusts that certificate alone; the embedded node's fetch verifies the
     * system's roots only, so such a host carried by the node gets Failure.PinnedViaEmbedded.
     */
    fun api(origin: String, ca: X509Certificate?): HostApi = when {
        ca != null && EmbeddedTs.carries(origin) -> HostApi(origin, pinnedViaEmbedded)
        ca != null -> HostApi(origin, HttpUrlTransport(HttpUrlTransport.Tls.Pinned(ca)))
        else -> EmbeddedTs.transportFor(origin)?.let { HostApi(origin, it) } ?: HostApi(origin)
    }

    /** Reads a host's certificate before pairing: its TLS unverified, the pin checks it. */
    fun readCa(origin: String): HostApi =
        if (EmbeddedTs.carries(origin)) HostApi(origin, pinnedViaEmbedded) else HostApi(origin, HttpUrlTransport(HttpUrlTransport.Tls.Reading))

    private val pinnedViaEmbedded = Transport { _, _, _, _, _ -> throw PinnedTlsException(null) }

    /** 1–64 characters, no control characters, as the host requires. */
    private fun deviceName(): String {
        val model = (Build.MODEL ?: "").trim()
        val maker = (Build.MANUFACTURER ?: "").trim()
        val name = if (model.startsWith(maker, ignoreCase = true) || maker.isEmpty()) model else "$maker $model"
        return name.filter { it.code >= 0x20 && it.code != 0x7f }.take(64).ifBlank { "Android" }
    }
}

class AppSettings(ctx: Context) {
    private val p = ctx.getSharedPreferences("settings", Context.MODE_PRIVATE)

    enum class TsMode(val key: String) { PHONE_APP("phone-app"), EMBEDDED("embedded") }

    init {
        // Written by builds that offered no choice: not a user's decision, so it is dropped and the default applies.
        if (p.contains("tsMode")) p.edit().remove("tsMode").apply()
    }

    /** A build without the embedded node always uses the phone's app. */
    var tsMode: TsMode
        get() = if (!BuildConfig.EMBEDDED_TS_ENABLED) TsMode.PHONE_APP
            else TsMode.entries.firstOrNull { it.key == p.getString("tailscaleMode", null) } ?: TsMode.EMBEDDED
        set(v) { p.edit().putString("tailscaleMode", v.key).apply() }

    /** A custom control server (Headscale, tests); "" = Tailscale's. */
    var tsControl: String
        get() = p.getString("tsControl", "")!!
        set(v) { p.edit().putString("tsControl", v.trim()).apply() }

    /** "" = Tailnet.nodeName's default. */
    var tsNodeName: String
        get() = p.getString("tsNodeName", "")!!
        set(v) { p.edit().putString("tsNodeName", v.trim()).apply() }

    var bgCloseMinutes: Int
        get() = BackgroundPolicy.clampMinutes(p.getInt("bgCloseMinutes", BackgroundPolicy.DEFAULT_MINUTES))
        set(v) { p.edit().putInt("bgCloseMinutes", BackgroundPolicy.clampMinutes(v)).apply() }

    var keepAlive: Boolean
        get() = p.getBoolean("keepAlive", false)
        set(v) { p.edit().putBoolean("keepAlive", v).apply() }

    var alertsOn: Boolean
        get() = p.getBoolean("alertsOn", true)
        set(v) { p.edit().putBoolean("alertsOn", v).apply() }

    /** The phone's clock, ms; 0 = not muted. */
    var alertsMuteUntil: Long
        get() = p.getLong("alertsMuteUntil", 0)
        set(v) { p.edit().putLong("alertsMuteUntil", v).apply() }

    /** The notification permission was asked once for the alerts (Android 13+): later the settings row asks. */
    var alertsAsked: Boolean
        get() = p.getBoolean("alertsAsked", false)
        set(v) { p.edit().putBoolean("alertsAsked", v).apply() }

    var tsSuffix: String?
        get() = p.getString("tsSuffix", null)
        set(v) { p.edit().putString("tsSuffix", v).apply() }
}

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
