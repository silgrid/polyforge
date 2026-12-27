package dev.polyforge.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.SystemClock
import android.util.Log
import dev.polyforge.tsbridge.Host
import dev.polyforge.tsbridge.Tsbridge
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.NetworkInterface
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/** The embedded tsnet node (one per process) and the Host callbacks Go calls. Foreground-only (A17). */
object TsNode : Host {
    const val TAG = "PF-S0" // kept: s0/run-s0.sh and the S0 phone checklist read this tag
    private lateinit var app: Context
    private lateinit var store: StateCrypto
    private val exec = Executors.newSingleThreadExecutor { Thread(it, "tsnode") }
    private val logs = ArrayDeque<String>()

    @Volatile var state = "NoState"; private set
    @Volatile var authUrl = ""; private set
    /** Tsbridge's nodeInfo: loginName, tailnet, magicDNSSuffix, dnsName, ip4, keyExpiry, keyExpired (no secrets). */
    @Volatile var info: JSONObject = JSONObject(); private set
    /** The control URL of the running node ("" = Tailscale's). */
    @Volatile var control = ""; private set
    @Volatile var started = false; private set
    @Volatile var startError: String? = null; private set
    @Volatile var startAt = 0L; private set          // elapsedRealtime of the last Start
    @Volatile var runningAt = 0L; private set        // first Running after it
    @Volatile var stateWrites = 0; private set
    @Volatile var networkChanges = 0; private set
    val listeners = CopyOnWriteArrayList<() -> Unit>()
    /**
     * Every default-network callback (AND4): (kind, the default network after it or null). The shell's ConnectionWatch
     * debounces and judges them; here they only nudge netmon. kind: available, lost, link, caps (transports or
     * validation changed), blocked/unblocked (this app's network blocked, e.g. background restrictions).
     */
    val networkListeners = CopyOnWriteArrayList<(String, ConnectionWatch.Net?) -> Unit>()
    private lateinit var cm: ConnectivityManager
    /** The default network as the callbacks last described it (null = none). */
    @Volatile var current: ConnectionWatch.Net? = null; private set
    @Volatile private var lastIface: String? = null

    fun init(ctx: Context) {
        app = ctx.applicationContext
        store = StateCrypto(File(app.noBackupFilesDir, "tsstate"), KeystoreBox("pf-tsnet-state"), app.packageName)
        cm = app.getSystemService(ConnectivityManager::class.java)
        cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = changed("available", describe(network, null, null))
            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                val d = describe(network, lp, null)
                // Same interface and addresses = nothing for netmon or the watch (DNS/route-only updates).
                val addrs = lp.linkAddresses.joinToString { it.toString() }
                if (d == current && addrs == lastAddrs) return
                lastAddrs = addrs
                changed("link", d)
            }
            override fun onLost(network: Network) {
                if (current?.handle != network.networkHandle) { log("network lost (not the default) net=${network.networkHandle}"); return }
                changed("lost", null)
            }
            override fun onCapabilitiesChanged(network: Network, nc: NetworkCapabilities) {
                val d = describe(network, null, nc)
                if (d.transports != current?.transports || d.validated != current?.validated) changed("caps", d)
            }
            override fun onBlockedStatusChanged(network: Network, blocked: Boolean) =
                changed(if (blocked) "blocked" else "unblocked", current ?: describe(network, null, null))
        })
    }

    @Volatile private var lastAddrs = ""

    private fun transports(nc: NetworkCapabilities?): String = listOfNotNull(
        "wifi".takeIf { nc?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true },
        "cellular".takeIf { nc?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true },
        "vpn".takeIf { nc?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true },
        "ethernet".takeIf { nc?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true },
    ).joinToString("+")

    private fun describe(network: Network, lp0: LinkProperties?, nc0: NetworkCapabilities?): ConnectionWatch.Net {
        val lp = lp0 ?: try { cm.getLinkProperties(network) } catch (_: Exception) { null }
        val nc = nc0 ?: try { cm.getNetworkCapabilities(network) } catch (_: Exception) { null }
        return ConnectionWatch.Net(network.networkHandle, lp?.interfaceName, transports(nc),
            nc?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true)
    }

    /** Every network the phone has (diagnostics): handle, interface, transports, validated, default. */
    fun networks(): JSONArray {
        val out = JSONArray()
        try {
            val def = cm.activeNetwork?.networkHandle
            @Suppress("DEPRECATION") for (n in cm.allNetworks) {
                val d = describe(n, null, null)
                out.put(JSONObject().put("net", d.handle).put("iface", d.iface ?: "").put("transports", d.transports)
                    .put("validated", d.validated).put("default", d.handle == def))
            }
        } catch (e: Exception) { out.put(JSONObject().put("error", e.javaClass.simpleName)) }
        return out
    }

    /** netmon learns the default interface on every change; the watch decides whether anything else happens. */
    private fun changed(kind: String, net: ConnectionWatch.Net?) {
        networkChanges++
        current = net
        if (net?.iface != null) lastIface = net.iface
        log("network $kind ${net ?: "none"}")
        if (started && kind != "caps") {
            val iface = net?.iface ?: ""
            exec.execute { Tsbridge.networkChanged(iface) }
        }
        networkListeners.forEach { it(kind, net) }
    }

    /** Stale proxy tunnels (the watch: a real default-network change, a failed probe, a node restart). */
    fun closeTunnels(why: String) = exec.execute { if (started) Tsbridge.closeProxyTunnels(why) }

    fun defaultHostname(): String {
        val m = (Build.MODEL ?: "android").lowercase().replace(Regex("[^a-z0-9-]+"), "-").trim('-')
        return ("polyforge-$m").take(63).trimEnd('-')
    }

    /** Starts the node on a worker thread; done(null) once Tsbridge.start returned (the proxy then exists). */
    fun start(controlUrl: String, hostname: String, done: (String?) -> Unit) = exec.execute {
        if (started) { done(null); return@execute }
        try {
            ShellTestHooks.testRoots?.invoke(app)?.takeIf { it.exists() }?.let { Tsbridge.setRootsFile(it.path) } // redroid build only
            startAt = SystemClock.elapsedRealtime(); runningAt = 0
            Tsbridge.start(File(app.noBackupFilesDir, "tsnet").path, hostname, controlUrl, "", this)
            started = true; startError = null; control = controlUrl
            lastIface?.let { Tsbridge.networkChanged(it) }
            log("start ok (control=${if (controlUrl.isEmpty()) "tailscale default" else "custom"})")
            done(null)
        } catch (e: Exception) {
            startError = e.message
            log("start failed: ${e.message}")
            done(e.message ?: "start failed")
        }
        notifyListeners()
    }

    fun close(done: () -> Unit = {}) = exec.execute {
        if (started) {
            try { Tsbridge.close() } catch (e: Exception) { log("close: ${e.message}") }
            started = false; state = "Stopped"; authUrl = ""
            log("closed")
        }
        notifyListeners(); done()
    }

    fun login() = exec.execute { try { Tsbridge.login() } catch (e: Exception) { log("login: ${e.message}") } }

    /** Logout at the control server; the node comes back in NeedsLogin with a fresh login link (Tsbridge.Logout). */
    fun logout(done: (String?) -> Unit) = exec.execute {
        val err = try { Tsbridge.logout(); null } catch (e: Exception) { log("logout: ${e.message}"); e.message ?: "logout failed" }
        done(err)
    }

    /** Clears the stored node state (another control server, or after a logout that could not reach it). Node closed. */
    fun forget(done: () -> Unit) = exec.execute {
        if (started) { try { Tsbridge.close() } catch (_: Exception) { }; started = false; state = "Stopped" }
        store.clear(); info = JSONObject(); authUrl = ""
        log("state cleared")
        notifyListeners(); done()
    }

    /** The proxy allowlist, at once (a native request may follow right away; Tsbridge.setTargets only takes a lock). */
    fun setTargets(csv: String) = Tsbridge.setTargets(csv)

    fun status(): JSONObject = try { JSONObject(Tsbridge.statusJSON()) } catch (e: Exception) { JSONObject().put("error", e.message) }

    fun storedKeys() = store.count()
    fun storeError() = store.lastError

    // --- Host (called from Go threads) ---
    override fun readState(id: String): ByteArray = store.read(id)
    /** gomobile hands an empty Go slice over as null: tailscale deletes a key (a logged-out profile) by writing nil. */
    override fun writeState(id: String, data: ByteArray?) { store.write(id, data ?: ByteArray(0)); stateWrites++ }

    override fun interfacesJSON(): String {
        val out = JSONArray()
        try {
            for (nif in NetworkInterface.getNetworkInterfaces()?.toList() ?: emptyList()) {
                try {
                    val addrs = JSONArray()
                    for (ia in nif.interfaceAddresses) {
                        val host = ia.address?.hostAddress ?: continue
                        addrs.put(JSONObject().put("ip", host).put("prefixLen", ia.networkPrefixLength.toInt()))
                    }
                    out.put(JSONObject().put("name", nif.name).put("index", nif.index).put("mtu", nif.mtu).put("up", nif.isUp)
                        .put("loopback", nif.isLoopback).put("pointToPoint", nif.isPointToPoint)
                        .put("multicast", nif.supportsMulticast()).put("addrs", addrs))
                } catch (_: Exception) { }
            }
        } catch (e: Exception) { log("interfaces: ${e.message}") }
        return out.toString()
    }

    override fun onState(st: String, url: String, infoJSON: String) {
        state = st; authUrl = url
        info = try { JSONObject(infoJSON) } catch (_: Exception) { JSONObject() }
        if (st == "Running" && runningAt == 0L) runningAt = SystemClock.elapsedRealtime()
        log("state $st" + if (url.isNotEmpty()) " (login link ready)" else "")
        if (url.isNotEmpty() && BuildConfig.S0_LOG_AUTH_URL) Log.i(TAG, "AUTHURL $url") // redroid build only
        notifyListeners()
    }

    private val urlRe = Regex("(https?://[^/\\s]+)/\\S*")

    /** Login links and other URL paths never reach logcat or the self-check JSON (only scheme://host). */
    fun redact(s: String) = urlRe.replace(s) { it.groupValues[1] + "/…" }

    override fun log(line0: String) {
        val line = redact(line0)
        val l = "${SystemClock.elapsedRealtime()} $line"
        synchronized(logs) { logs.addLast(l); while (logs.size > 200) logs.removeFirst() }
        Log.i(TAG, line)
    }

    fun recentLogs(n: Int): List<String> = synchronized(logs) { logs.toList().takeLast(n) }

    private fun notifyListeners() = listeners.forEach { it() }
}
