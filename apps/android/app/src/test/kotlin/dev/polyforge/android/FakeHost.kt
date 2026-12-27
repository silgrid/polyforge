package dev.polyforge.android

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import java.net.InetSocketAddress
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

/**
 * A host for JVM tests that answers the pairing and device API as specified (codes, Set-Cookie
 * attributes, the shared 8-failures-a-minute limit, one session per device, 401 on an unknown session). Only what the
 * shell sends is modelled. `legacy = true` behaves as a dev.25 host (no device API: 401 before any route). provenance-ok: the parameter's own name
 * `name`: the name its origin carries, `localhost` for a second host the phone tells apart from one at 127.0.0.1.
 */
class FakeHost(val password: String = "host-key", val legacy: Boolean = false, val name: String = "127.0.0.1") : AutoCloseable {
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val origin get() = "http://$name:${server.address.port}"
    /** Every request: method, path, headers (lowercase names), body. */
    data class Seen(val method: String, val path: String, val headers: Map<String, String>, val body: String)
    val seen = CopyOnWriteArrayList<Seen>()
    private val rnd = SecureRandom()
    private fun token(n: Int = 32) = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(n).also { rnd.nextBytes(it) })
    private fun sha(s: String) = MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

    /** ticket sha → origin it was made for (one use). */
    val tickets = HashMap<String, String>()
    /** device id → sha(credential). */
    val devices = HashMap<String, String>()
    /** session sha → device id ("" = host-key session). */
    val sessions = HashMap<String, String>()
    var failures = 0
    var full = false
    /** Concurrency probe: the most device logins in flight at once. */
    val inFlight = AtomicInteger(0)
    @Volatile var maxInFlight = 0
    @Volatile var loginDelayMs = 0L
    /** Set: a device login stays in flight until it opens. */
    @Volatile var loginGate: CountDownLatch? = null
    /** GET /api/devices/ca: the host's own certificate as PEM; null = a host without one (404 no-host-ca). */
    @Volatile var caPem: String? = null
    /** GET /api/alerts (a logged-in session): its answer; null = a host before alerts (404). */
    @Volatile var alerts: JSONObject? = null

    init {
        server.createContext("/") { ex -> try { handle(ex) } catch (e: Exception) { reply(ex, 500, JSONObject().put("error", "boom")) } }
        server.executor = java.util.concurrent.Executors.newCachedThreadPool()
        server.start()
    }

    /** What the owner's settings page does: a ticket for `origin` (default this host's own). */
    fun ticket(forOrigin: String = origin): String { val t = token(); tickets[sha(t)] = forOrigin; return t }

    fun pairingUrl(t: String, forOrigin: String = origin, pin: String? = null) = "$forOrigin/app/pair#v1.$t" + (pin?.let { ".$it" } ?: "")

    fun revokeAll() { devices.clear(); sessions.clear() }

    private fun reply(ex: HttpExchange, status: Int, body: JSONObject?, cookie: String? = null, retryAfter: Int? = null) {
        val bytes = body?.toString()?.toByteArray() ?: ByteArray(0)
        ex.responseHeaders.add("Content-Type", "application/json")
        ex.responseHeaders.add("Cache-Control", "no-store")
        if (cookie != null) ex.responseHeaders.add("Set-Cookie", "pi_web_session=$cookie; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200")
        if (retryAfter != null) ex.responseHeaders.add("Retry-After", retryAfter.toString())
        ex.sendResponseHeaders(status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
        if (bytes.isNotEmpty()) ex.responseBody.use { it.write(bytes) } else ex.close()
    }

    private fun err(ex: HttpExchange, status: Int, code: String?, msg: String = "错误") =
        reply(ex, status, JSONObject().put("error", msg).apply { if (code != null) put("code", code) })

    private fun sessionOf(ex: HttpExchange): String? {
        val c = ex.requestHeaders.getFirst("Cookie") ?: return null
        val v = c.split(';').map { it.trim() }.firstOrNull { it.startsWith("pi_web_session=") }?.substringAfter('=') ?: return null
        return if (sessions.containsKey(sha(v))) v else null
    }

    private fun issue(device: String): String {
        if (device.isNotEmpty()) sessions.entries.removeIf { it.value == device }
        val t = token(); sessions[sha(t)] = device; return t
    }

    private fun failed(ex: HttpExchange): Boolean {
        failures++
        return false
    }

    private fun limited(ex: HttpExchange): Boolean {
        if (failures >= 8) { reply(ex, 429, JSONObject().put("error", "过多").put("code", "rate-limited"), retryAfter = 42); return true }
        return false
    }

    private fun handle(ex: HttpExchange) {
        // Device logins overlap here if the client sends them at once (the shell must not).
        if (ex.requestURI.rawPath == "/api/devices/login") {
            val n = inFlight.incrementAndGet()
            synchronized(this) { if (n > maxInFlight) maxInFlight = n }
            try { loginGate?.await(); if (loginDelayMs > 0) Thread.sleep(loginDelayMs) } finally { inFlight.decrementAndGet() }
        }
        synchronized(this) { handleLocked(ex) }
    }

    private fun handleLocked(ex: HttpExchange) {
        val body = ex.requestBody.readBytes().toString(Charsets.UTF_8)
        val headers = ex.requestHeaders.entries.associate { it.key.lowercase() to it.value.joinToString(",") }
        val path = ex.requestURI.rawPath
        val method = ex.requestMethod
        seen.add(Seen(method, path, headers, body))
        if (headers.containsKey("origin") || headers.keys.any { it.startsWith("sec-fetch") }) return err(ex, 403, null, "请求来源不被允许。")
        if (path == "/api/web-auth") {
            if (method == "GET") return reply(ex, 200, JSONObject().put("enabled", true).put("authenticated", sessionOf(ex) != null))
            if (method == "DELETE") { sessionOf(ex)?.let { sessions.remove(sha(it)) }; return reply(ex, 200, JSONObject().put("ok", true)) }
            if (limited(ex)) return
            val pw = JSONObject(body).optString("password")
            if (pw != password) { failed(ex); return err(ex, 401, null, "Incorrect workstation password.") }
            failures = 0
            return reply(ex, 200, JSONObject().put("ok", true), cookie = issue(""))
        }
        if (legacy) return reply(ex, 401, JSONObject().put("error", "主机登录已失效，请重新登录。").put("accepted", false))
        when (path) {
            "/api/devices/ca" -> {
                if (method != "GET") return err(ex, 405, null)
                val pem = caPem ?: return err(ex, 404, "no-host-ca")
                // The route's answer as the host writes it: the PEM and the fingerprint people compare.
                return reply(ex, 200, JSONObject().put("ca", pem).put("fingerprint", PinnedCa.parse(pem)?.let(PinnedCa::display) ?: ""))
            }
            "/api/devices/claim" -> {
                if (limited(ex)) return
                val o = JSONObject(body)
                if (o.keys().asSequence().toSet() != setOf("ticket", "name", "platform") || o.optString("platform") != "android") return err(ex, 400, "invalid-request")
                val t = sha(o.getString("ticket"))
                val target = tickets[t] ?: run { failed(ex); return err(ex, 401, "pairing-invalid") }
                if (target != origin) { failed(ex); return err(ex, 403, "pairing-origin-mismatch") }
                if (full) return err(ex, 409, "devices-full")
                tickets.remove(t)
                val id = (1..8).joinToString("") { "%02x".format(rnd.nextInt(256)) }
                val cred = token()
                devices[id] = sha(cred)
                failures = 0
                return reply(ex, 200, JSONObject().put("deviceId", id).put("credential", cred).put("name", o.getString("name")).put("expiresAt", 1L), cookie = issue(id))
            }
            "/api/devices/login" -> {
                if (limited(ex)) return
                val o = JSONObject(body)
                val id = o.optString("deviceId")
                if (devices[id] == null || devices[id] != sha(o.optString("credential"))) { failed(ex); return err(ex, 401, "device-invalid") }
                failures = 0
                return reply(ex, 200, JSONObject().put("ok", true).put("device", JSONObject().put("id", id)).put("expiresAt", 2L), cookie = issue(id))
            }
        }
        val s = sessionOf(ex) ?: return reply(ex, 401, JSONObject().put("error", "主机登录已失效，请重新登录。").put("accepted", false))
        if (path == "/api/devices/pairing" && method == "POST") {
            if (sessions[sha(s)] != "") return err(ex, 403, "pairing-needs-host-key")
            val t = ticket()
            return reply(ex, 200, JSONObject().put("url", pairingUrl(t)).put("origin", origin).put("expiresAt", 3L).put("expiresIn", 300).put("cleartext", true))
        }
        if (path == "/api/alerts" && method == "GET") return alerts?.let { reply(ex, 200, it) } ?: err(ex, 404, null, "Not found.")
        if (path.startsWith("/api/devices/") && method == "DELETE") {
            val id = path.removePrefix("/api/devices/")
            if (devices.remove(id) == null) return err(ex, 404, "device-unknown")
            sessions.entries.removeIf { it.value == id }
            return reply(ex, 200, JSONObject().put("ok", true))
        }
        err(ex, 404, null, "Not found.")
    }

    override fun close() = server.stop(0)
}
