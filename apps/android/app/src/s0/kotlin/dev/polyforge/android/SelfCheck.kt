package dev.polyforge.android

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Debug
import android.os.SystemClock
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import android.webkit.CookieManager
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.polyforge.tsbridge.Tsbridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.ZipFile

/**
 * The S0 self-check (plan-android §6.5 S0 items). Produces JSON the owner copies and pastes back. No secrets: no proxy
 * credential, no login link, no cookie values.
 */
class SelfCheck(private val a: S0Activity, private val cfg: S0Config) {
    private val checks = JSONArray()

    private fun check(id: String, result: String, detail: Any?) {
        checks.put(JSONObject().put("id", id).put("result", result).put("detail", detail ?: JSONObject.NULL))
    }

    private fun pass(ok: Boolean) = if (ok) "pass" else "fail"

    suspend fun run(): JSONObject {
        val out = JSONObject().put("schema", "pf-s0-selfcheck/1").put("at", java.time.Instant.now().toString())
        out.put("app", JSONObject().put("version", BuildConfig.VERSION_NAME).put("buildType", BuildConfig.BUILD_TYPE))
        out.put("device", device())

        // 1. native library + 16 KB alignment + page size
        val pageSize = Os.sysconf(OsConstants._SC_PAGESIZE)
        val elf = withContext(Dispatchers.IO) { elfAlignment() }
        check("native.loaded", pass(Tsbridge.proxyAddr().isNotEmpty() || TsNode.started), JSONObject().put("startError", TsNode.startError))
        check("native.align16k", pass(elf.optLong("minLoadAlign", 0) >= 16384), elf)
        check("device.pageSize", if (pageSize == 16384L) "pass" else "info", JSONObject().put("pageSize", pageSize)
            .put("note", if (pageSize == 16384L) "16 KB device: library loaded" else "4 KB device: 16 KB load not exercised"))

        // 2. WebView features
        val po = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
        val rb = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)
        val wv = WebViewCompat.getCurrentWebViewPackage(a)
        val major = wv?.versionName?.substringBefore('.')?.toIntOrNull() ?: 0
        check("webview.version", pass(major >= 126), JSONObject().put("package", wv?.packageName).put("version", wv?.versionName))
        check("webview.proxyOverride", pass(po), null)
        check("webview.reverseBypass", pass(rb), null)

        // 3. node state (wait up to 90 s for Running)
        val t0 = SystemClock.elapsedRealtime()
        while (TsNode.state != "Running" && SystemClock.elapsedRealtime() - t0 < 90_000) {
            if (TsNode.authUrl.isNotEmpty() && SystemClock.elapsedRealtime() - t0 > 3_000) break
            delay(200)
        }
        val st = TsNode.status()
        val running = TsNode.state == "Running"
        check("node.running", if (running) "pass" else if (TsNode.authUrl.isNotEmpty()) "fail" else "fail",
            JSONObject().put("state", TsNode.state).put("needsLogin", TsNode.authUrl.isNotEmpty())
                .put("startToRunningMs", if (TsNode.runningAt > 0) TsNode.runningAt - TsNode.startAt else JSONObject.NULL)
                .put("dnsName", st.optString("dnsName")).put("keyExpiry", st.optString("keyExpiry")))
        check("node.stateEncrypted", pass(TsNode.storedKeys() > 0 && TsNode.storeError() == null),
            JSONObject().put("files", TsNode.storedKeys()).put("writes", TsNode.stateWrites).put("error", TsNode.storeError()))
        check("proxy.override", pass(a.proxyReady && a.proxyMode in setOf("reverse-bypass", "all-traffic")),
            JSONObject().put("mode", a.proxyMode).put("applyMs", a.proxyApplyMs).put("rules", a.proxyRules))

        // 4. raw socket tests: another app on the phone talking to the proxy
        withContext(Dispatchers.IO) { rawProxyChecks() }

        // 5. page loads
        val tailnetTargets = cfg.tailnetTargets()
        if (running) {
            // AND-DIAG: is the path to the peer ready? (phone: first CONNECT right after Running failed)
            val probeUrl = cfg.tailnetHttps.ifEmpty { cfg.tailnet }
            if (probeUrl.isNotEmpty()) {
                val probe = a.reconnect(probeUrl)
                check("tailnet.probe", pass(probe.optBoolean("ok")), probe)
            }
            pageChecks("tailnet.http", cfg.tailnet, viaProxy = true)
            pageChecks("tailnet.https", cfg.tailnetHttps, viaProxy = true)
        } else {
            check("tailnet.http", "skip", "node not running"); check("tailnet.https", "skip", "node not running")
        }
        pageChecks("direct.http", cfg.direct, viaProxy = false)
        synchronized(a.authRequests) {
            val realms = a.authRequests.map { it.substringAfter('|') }.distinct()
            check("proxy.authCallback", when {
                tailnetTargets.isEmpty() || !running -> "skip"
                a.authRequests.isNotEmpty() && realms == listOf("polyforge") -> "pass"
                else -> "fail"
            }, JSONObject().put("onReceivedHttpAuthRequest", a.authRequests.size).put("hosts", JSONArray(a.authRequests.map { it.substringBefore('|') }.distinct())))
        }

        // 6. lifecycle + memory + network
        out.put("lifecycle", TsLifecycle.lastCycle?.let { JSONObject(it) } ?: JSONObject().put("note", "no background > ${cfg.bgCloseSec}s cycle yet"))
        TsLifecycle.lastCycle?.let { c ->
            val ms = (c["foregroundToRunningMs"] as? Long) ?: -1
            check("lifecycle.restart", if (ms in 0..15_000) "pass" else "fail", JSONObject(c))
        } ?: check("lifecycle.restart", "skip", "send the app to the background for > ${cfg.bgCloseSec}s, come back, run again")
        val stEnd = TsNode.status()
        out.put("memory", memory(stEnd))
        out.put("network", network())
        out.put("node", stEnd.apply { remove("ip6") })
        out.put("checks", checks)
        var fails = 0; var passes = 0
        for (i in 0 until checks.length()) when (checks.getJSONObject(i).getString("result")) { "fail" -> fails++; "pass" -> passes++ }
        out.put("summary", JSONObject().put("pass", passes).put("fail", fails))
        out.put("log", JSONArray(TsNode.recentLogs(60)))
        // AND-DIAG: navigation events (URL + start/commit/finish/error), proxy events (each CONNECT: target, outcome,
        // dial ms, retries, bytes) and the effective proxy rules — the next phone run is conclusive from the JSON alone.
        out.put("proxyRules", a.proxyRules)
        out.put("nav", JSONArray(synchronized(a.navEvents) { a.navEvents.toList().takeLast(80) }))
        out.put("proxyEvents", try { JSONArray(Tsbridge.proxyEventsJSON()) } catch (_: Exception) { JSONArray() })
        return out
    }

    /**
     * AND-DIAG: judged by S0Judge — each load must commit the target origin (any HTTP status = host reached; 404 gets
     * the /app/ hint), and the route is proven by per-target proxy counters incl. bytes through a reused tunnel.
     */
    private suspend fun pageChecks(id: String, url: String, viaProxy: Boolean) {
        if (url.isBlank()) { check(id, "skip", "not configured"); return }
        val hp = Targets.parse(url)?.hostPort ?: ""
        val before = proxySnapshot(hp)
        val r1 = a.load(url)
        val cookie1 = CookieManager.getInstance().getCookie(url)
        val r2 = a.load(url)
        val after = proxySnapshot(hp)
        val route = S0Judge.Route(
            connects = after.optLong("connects") - before.optLong("connects"),
            bytesDown = after.optLong("bytesDown") - before.optLong("bytesDown"),
            plainHttp = after.optLong("plainHttp") - before.optLong("plainHttp"),
            otherProxyHits = after.optLong("allRequests") - before.optLong("allRequests"))
        val v = S0Judge.page(listOf(r1, r2), viaProxy, route, url)
        fun res(r: NavGate.Result) = JSONObject().put("ms", r.ms).put("committed", r.committed).put("committedUrl", a.diagUrl(r.committedUrl))
            .put("title", r.title).put("error", r.error ?: JSONObject.NULL).put("http", if (r.httpStatus == 0) "<400" else r.httpStatus)
            .put("ssl", r.ssl ?: JSONObject.NULL)
        val d = JSONObject().put("url", a.diagUrl(url)).put("load1", res(r1)).put("load2", res(r2))
            .put("reached", v.reached).put("routeOk", v.routeOk)
            .put("proxy", JSONObject().put("connects", route.connects).put("bytesDown", route.bytesDown).put("plainHttp", route.plainHttp)
                .put("allRequests", route.otherProxyHits)
                .put("dialErrors", after.optLong("dialErrors") - before.optLong("dialErrors"))
                .put("clientAborts", after.optLong("clientAborts") - before.optLong("clientAborts")))
            .put("cookieStored", cookie1 != null)
            .put("cookieRoundTrip", if (r2.title.contains("cookie=")) r2.title.contains("cookie=present") else JSONObject.NULL)
            .put("notes", JSONArray(v.notes))
        check(id, v.result, d)
        if (r2.title.contains("cookie=")) check("$id.cookie", pass(r2.title.contains("cookie=present") && cookie1 != null), null)
        else check("$id.cookie", "info", JSONObject().put("cookieStored", cookie1 != null)
            .put("note", "real host page: log in inside the WebView, reload, stay logged in = cookies work"))
    }

    /** Per-target proxy counters for hostPort, plus allRequests = every request the proxy saw (direct check). */
    private fun proxySnapshot(hostPort: String): JSONObject {
        val p = TsNode.status().optJSONObject("proxy") ?: return JSONObject()
        val t = p.optJSONObject("targets")?.optJSONObject(hostPort.lowercase()) ?: JSONObject()
        return JSONObject(t.toString()).put("allRequests", p.optLong("authorized") + p.optLong("unauthed407"))
    }

    private fun rawProxyChecks() {
        val addr = Tsbridge.proxyAddr()
        if (addr.isEmpty()) { check("proxy.rejectsNoCredential", "skip", "no proxy"); return }
        val target = cfg.tailnetTargets().firstOrNull()?.hostPort ?: "example.invalid:443"
        val noCred = rawStatus(addr, "CONNECT $target HTTP/1.1\r\nHost: $target\r\n\r\n")
        check("proxy.rejectsNoCredential", pass(noCred == 407), JSONObject().put("status", noCred))
        val b64 = Base64.encodeToString("${Tsbridge.proxyUser()}:${Tsbridge.proxyPass()}".toByteArray(), Base64.NO_WRAP)
        val other = rawStatus(addr, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic $b64\r\n\r\n")
        check("proxy.rejectsOtherTargets", pass(other == 403), JSONObject().put("status", other))
    }

    private fun rawStatus(addr: String, req: String): Int = try {
        val (h, p) = addr.substringBeforeLast(':') to addr.substringAfterLast(':').toInt()
        Socket(h, p).use { s ->
            s.soTimeout = 5000
            s.getOutputStream().write(req.toByteArray())
            val line = s.getInputStream().bufferedReader().readLine() ?: ""
            line.split(' ').getOrNull(1)?.toIntOrNull() ?: -1
        }
    } catch (_: Exception) { -1 }

    private fun device() = JSONObject()
        .put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL).put("android", Build.VERSION.RELEASE)
        .put("sdk", Build.VERSION.SDK_INT).put("abis", JSONArray(Build.SUPPORTED_ABIS.toList()))
        .put("redroid", (System.getProperty("ro.product.brand") ?: "").contains("redroid") || Build.PRODUCT.contains("redroid"))

    private fun memory(st: JSONObject): JSONObject {
        val o = JSONObject()
        try {
            File("/proc/self/status").readLines().filter { it.startsWith("VmRSS") || it.startsWith("VmHWM") }
                .forEach { l -> o.put(l.substringBefore(':'), l.substringAfter(':').trim()) }
        } catch (_: Exception) {}
        val mi = Debug.MemoryInfo(); Debug.getMemoryInfo(mi)
        o.put("totalPssKB", mi.totalPss).put("nativePssKB", mi.nativePss)
        o.put("goHeapInuseMB", st.optString("goHeapInuseMB")).put("goSysMB", st.optString("goSysMB"))
        return o
    }

    private fun network(): JSONObject {
        val cm = a.getSystemService(ConnectivityManager::class.java)
        val caps = cm.getNetworkCapabilities(cm.activeNetwork)
        // AND-DIAG: every network with its interface and transports (another VPN app shows up as a vpn network/tun*).
        val all = JSONArray()
        @Suppress("DEPRECATION")
        for (n in cm.allNetworks) {
            val c = cm.getNetworkCapabilities(n)
            all.put(JSONObject().put("iface", cm.getLinkProperties(n)?.interfaceName).put("default", n == cm.activeNetwork)
                .put("vpn", c?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true)
                .put("wifi", c?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true)
                .put("cellular", c?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true)
                .put("validated", c?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true))
        }
        return JSONObject().put("networks", all).put("wifi", caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true)
            .put("cellular", caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true)
            .put("vpn", caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true)
            .put("ethernet", caps?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true)
            .put("networkChanges", TsNode.networkChanges)
    }

    /** Reads the ELF program headers of libgojni.so (extracted dir, or the APK entry) → min p_align of PT_LOAD. */
    private fun elfAlignment(): JSONObject {
        val o = JSONObject()
        val ai = a.applicationInfo
        val f = File(ai.nativeLibraryDir, "libgojni.so")
        try {
            val head: ByteArray = if (f.exists()) {
                o.put("source", "nativeLibraryDir").put("sizeBytes", f.length())
                f.inputStream().use { readN(it, 1 shl 16) }
            } else {
                ZipFile(ai.sourceDir).use { z ->
                    val e = z.entries().asSequence().firstOrNull { it.name.endsWith("/libgojni.so") } ?: error("no libgojni.so in APK")
                    o.put("source", e.name).put("sizeBytes", e.size).put("stored", e.method == java.util.zip.ZipEntry.STORED)
                    z.getInputStream(e).use { readN(it, 1 shl 16) }
                }
            }
            val bb = ByteBuffer.wrap(head).order(ByteOrder.LITTLE_ENDIAN)
            require(head[0] == 0x7f.toByte() && head[1] == 'E'.code.toByte() && head[4] == 2.toByte()) { "not ELF64" }
            val phoff = bb.getLong(0x20).toInt(); val phentsize = bb.getShort(0x36).toInt(); val phnum = bb.getShort(0x38).toInt()
            var minAlign = Long.MAX_VALUE; var loads = 0
            for (i in 0 until phnum) {
                val off = phoff + i * phentsize
                if (bb.getInt(off) == 1) { loads++; minAlign = minOf(minAlign, bb.getLong(off + 0x30)) }
            }
            o.put("loadSegments", loads).put("minLoadAlign", minAlign)
        } catch (e: Exception) {
            o.put("error", e.message)
        }
        return o
    }

    private fun readN(i: InputStream, n: Int): ByteArray {
        val b = ByteArray(n); var r = 0
        while (r < n) { val k = i.read(b, r, n - r); if (k < 0) break; r += k }
        return b
    }
}
