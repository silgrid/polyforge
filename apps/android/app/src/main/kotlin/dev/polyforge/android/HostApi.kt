package dev.polyforge.android

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory

/**
 * Fixed paths on hosts the user added; no `Origin` or `Sec-Fetch-*` header (a native client); never follows redirects;
 * branches on the reply's `code`, never on its text. Tickets, credentials, keys and cookie values never reach a log or a
 * message.
 */
class HostApi(
    val origin: String,
    private val transport: Transport = HttpUrlTransport(),
    private val timeoutMs: Int = 10_000,
) {

    /** `message` is a sentence the shell can show as is (no secret). */
    sealed class Failure(val message: String) {
        /** Credentials are kept. `cause`: the exception behind it, for the logs and 「复制诊断」 only (never shown, no secret). */
        class Unreachable(detail: String, val cause: String = "") : Failure("连不上主机（$detail）。请检查网络，或确认主机正在运行。")
        /**
         * Outside the tailnet this is a host serving HTTPS with the certificate it signed itself: only its QR code, which carries
         * that certificate's hash, makes the phone trust it.
         */
        class Tls(origin: String) : Failure(if (Origins.isTailnet(origin) || !origin.startsWith("https://")) "主机的 HTTPS 证书无法验证，已拒绝连接。"
            else "主机的 HTTPS 证书无法验证，已拒绝连接。直连地址的主机用它自己签发的证书：请在主机「设置 › 主机 › 对外访问 › 手机」点「添加手机」扫码添加（二维码带证书指纹）。")
        /** A pinned host's leaf was not the pinned certificate (PinnedCa.verify's reason, read after the refusal). */
        class PinnedTls(verdict: PinnedCa.Verdict) : Failure(PinnedCa.message(verdict))
        class CaMismatch : Failure("主机的 HTTPS 证书与二维码不符，已停止配对。请在主机上重新生成二维码再扫；如仍不符，可能有人在中间拦截。")
        /** 404 no-host-ca, or a host without the route. */
        class NoHostCa : Failure("主机没有交出它自己的 HTTPS 证书，无法核对二维码里的指纹。请把主机更新到最新版本后重新生成二维码，或改用手动填写配对。")
        /** The embedded node's fetch verifies the system's roots only (tsbridge), so it cannot carry a pinned host. */
        class PinnedViaEmbedded : Failure("经内置 Tailscale 连接时不支持主机自己签发的证书。请在 设置 → Tailscale 连接方式 选「使用手机上的 Tailscale App」。")
        class NotPolyforge(status: Int) : Failure("这个地址不是 Polyforge 主机（HTTP $status）。")
        /** 403 without a code: Host not one of the host's addresses, Tailscale account refused, or wrong origin. */
        class Refused(hostSays: String) : Failure(hostSays.ifBlank { "主机拒绝了这个请求。" })
        class TooOld : Failure("主机版本过旧，不支持手机配对。请把主机更新到 0.3.0-dev.30 或更新版本。")
        class PairingInvalid : Failure("二维码已失效（超过 5 分钟、已经用过，或已重新生成）。请在主机上重新生成二维码再扫。")
        class OriginMismatch : Failure("这个二维码属于主机的另一个地址，不能用当前地址认领。请用主机给出的地址扫码。")
        class DevicesFull : Failure("主机上的手机已满 32 台。请先在主机「设置 → 对外访问 → 手机」移除一台。")
        /** `device-invalid`: removed from the host, wrong credential, or the host key was changed. */
        class DeviceInvalid : Failure("此设备已被主机移除，请重新扫码。")
        class WrongKey : Failure("主机密钥不正确。")
        class RateLimited(val retryAfterSec: Int) : Failure("尝试次数过多，请 ${retryAfterSec} 秒后再试。")
        class NeedsHostKey : Failure("只有用主机密钥登录的会话才能生成配对码。")
        class Server(status: Int, hostSays: String) : Failure(hostSays.ifBlank { "主机出错（HTTP $status）。" })
        class Invalid(what: String) : Failure("主机的应答无法识别（$what）。")
        /** The shell's own login ended; the caller logs in again. */
        class LoggedOut : Failure("主机登录已失效。")
        class NoAlerts : Failure("主机版本过旧，不支持告警通知。")
    }

    sealed class Result<out T> {
        data class Ok<T>(val value: T) : Result<T>()
        data class Err(val failure: Failure) : Result<Nothing>()
    }

    data class Probe(val authenticated: Boolean, val deviceId: String?)
    /** `setCookie`: the raw Set-Cookie value (pi_web_session=…; HttpOnly; …), for CookieManager. */
    class Session(val setCookie: String, val expiresAt: Long) {
        val cookie get() = setCookie.substringBefore(';').trim()
        override fun toString() = "Session(expiresAt=$expiresAt)"
    }
    class Claimed(val credential: DeviceCredential, val deviceName: String, val session: Session)
    class Pairing(val url: String, val origin: String, val cleartext: Boolean)

    private class Reply(val status: Int, val body: JSONObject?, val setCookie: String?, val retryAfter: Int?)

    private fun call(method: String, path: String, body: JSONObject? = null, cookie: String? = null, timeout: Int = timeoutMs): Reply {
        val headers = linkedMapOf("Accept" to "application/json")
        if (cookie != null) headers["Cookie"] = cookie
        if (body != null) headers["Content-Type"] = "application/json"
        val raw = transport.exchange(method, origin + path, headers, body?.toString()?.toByteArray(), timeout)
        val json = try { if (raw.body.isBlank()) null else JSONObject(raw.body) } catch (_: Exception) { null }
        val setCookie = raw.headers["set-cookie"].orEmpty().firstOrNull { it.trimStart().startsWith("$COOKIE=") }
        return Reply(raw.status, json, setCookie, raw.headers["retry-after"]?.firstOrNull()?.trim()?.toIntOrNull())
    }

    private inline fun <T> guard(block: () -> Result<T>): Result<T> = try {
        block()
    } catch (e: PinnedTlsException) {
        Result.Err(e.verdict?.let { Failure.PinnedTls(it) } ?: Failure.PinnedViaEmbedded())
    } catch (e: SSLException) {
        Result.Err(Failure.Tls(origin))
    } catch (e: UnknownHostException) {
        Result.Err(Failure.Unreachable("找不到主机名", cause(e)))
    } catch (e: SocketTimeoutException) {
        Result.Err(Failure.Unreachable("超时", cause(e)))
    } catch (e: IOException) {
        Result.Err(Failure.Unreachable(when (e) {
            is java.net.ConnectException -> "连接被拒绝"
            is java.net.NoRouteToHostException -> "无法到达"
            is java.net.SocketException -> "连接中断"
            else -> "网络错误"
        }, cause(e)))
    }

    /** TsTransport's message is the node's own error. */
    private fun cause(e: IOException) = "${e.javaClass.simpleName}: ${e.message.orEmpty()}".take(200)

    /** Shown only for refusals the host words itself (403 without a code, 5xx). */
    private fun hostSays(r: Reply) = r.body?.optString("error").orEmpty().take(200)

    /** null when the caller handles the status itself. */
    private fun common(r: Reply): Failure? = when {
        r.status == 429 -> Failure.RateLimited(r.retryAfter ?: 60)
        r.status == 403 && r.body?.has("code") != true -> Failure.Refused(hostSays(r))
        r.status >= 500 -> Failure.Server(r.status, hostSays(r))
        r.body == null -> Failure.NotPolyforge(r.status)
        else -> null
    }

    private fun code(r: Reply) = r.body?.optString("code").orEmpty()

    private fun session(r: Reply): Session? {
        val sc = r.setCookie ?: return null
        if (sc.substringBefore(';').substringAfter('=').isBlank()) return null
        return Session(sc, r.body?.optLong("expiresAt") ?: 0)
    }

    fun alerts(cookie: String): Result<List<AlertWatch.Cell>> = guard {
        val r = call("GET", "/api/alerts", cookie = cookie)
        when {
            r.status == 401 -> Result.Err(Failure.LoggedOut())
            r.status == 404 -> Result.Err(Failure.NoAlerts())
            else -> common(r)?.let { Result.Err(it) }
                ?: if (r.status != 200) Result.Err(Failure.Server(r.status, hostSays(r)))
                else AlertWatch.parse(r.body!!)?.let { Result.Ok(it) } ?: Result.Err(Failure.Invalid("alerts"))
        }
    }

    fun probe(): Result<Probe> = guard {
        val r = call("GET", "/api/web-auth", timeout = 5_000)
        if (r.status == 200 && r.body?.optBoolean("enabled") == true) {
            val device = r.body.optJSONObject("device")
            return@guard Result.Ok(Probe(r.body.optBoolean("authenticated"), device?.optString("id")))
        }
        Result.Err(common(r)?.takeIf { r.status == 403 || r.status >= 500 } ?: Failure.NotPolyforge(r.status))
    }

    /**
     * Read before the ticket leaves the phone and kept only when its SHA-256 is the QR code's `pin`. This one exchange's TLS is
     * not verified (`HttpUrlTransport(Tls.Reading)`): the pin is; nothing secret is sent.
     */
    fun hostCa(pin: String): Result<X509Certificate> = guard {
        val r = call("GET", "/api/devices/ca", timeout = 5_000)
        if (r.status == 200) {
            val cert = PinnedCa.parse(r.body?.optString("ca")) ?: return@guard Result.Err(Failure.Invalid("ca"))
            return@guard if (PinnedCa.pin(cert) == pin) Result.Ok(cert) else Result.Err(Failure.CaMismatch())
        }
        // 404 no-host-ca; a Polyforge host without the route answers its session check (401) or 404.
        Result.Err(if ((r.status == 404 || r.status == 401) && r.body != null) Failure.NoHostCa() else common(r) ?: Failure.Invalid("HTTP ${r.status}"))
    }

    fun claim(ticket: String, name: String): Result<Claimed> = guard {
        val r = call("POST", "/api/devices/claim", JSONObject().put("ticket", ticket).put("name", name).put("platform", "android"))
        if (r.body == null) return@guard Result.Err(common(r) ?: Failure.NotPolyforge(r.status))
        if (r.status == 200) {
            val id = r.body?.optString("deviceId").orEmpty()
            val cred = r.body?.optString("credential").orEmpty()
            val s = session(r)
            if (!Regex("^[a-f0-9]{16}$").matches(id) || !Regex("^[A-Za-z0-9_-]{43}$").matches(cred) || s == null) {
                return@guard Result.Err(Failure.Invalid("claim"))
            }
            return@guard Result.Ok(Claimed(DeviceCredential(id, cred), r.body!!.optString("name", name), s))
        }
        Result.Err(common(r) ?: when (code(r)) {
            "pairing-invalid" -> Failure.PairingInvalid()
            "pairing-origin-mismatch" -> Failure.OriginMismatch()
            "devices-full" -> Failure.DevicesFull()
            "devices-unsaved" -> Failure.Server(r.status, hostSays(r))
            // A host without the device API answers its session check (401 without a code) or 404.
            "" -> if (r.status == 401 || r.status == 404 || r.status == 405) Failure.TooOld() else Failure.Invalid("HTTP ${r.status}")
            else -> Failure.Invalid(code(r))
        })
    }

    /** A new 12 h cookie; the device's previous one ends. */
    fun login(cred: DeviceCredential): Result<Session> = guard {
        val r = call("POST", "/api/devices/login", JSONObject().put("deviceId", cred.deviceId).put("credential", cred.credential))
        if (r.body == null) return@guard Result.Err(common(r) ?: Failure.NotPolyforge(r.status))
        if (r.status == 200) return@guard session(r)?.let { Result.Ok(it) } ?: Result.Err(Failure.Invalid("login"))
        Result.Err(common(r) ?: when (code(r)) {
            "device-invalid" -> Failure.DeviceInvalid()
            "" -> if (r.status == 401 || r.status == 404 || r.status == 405) Failure.TooOld() else Failure.Invalid("HTTP ${r.status}")
            else -> Failure.Invalid(code(r))
        })
    }

    /** 「手动填写」; the key is not kept. */
    fun signIn(key: String): Result<Session> = guard {
        val r = call("POST", "/api/web-auth", JSONObject().put("password", key))
        if (r.body == null) return@guard Result.Err(common(r) ?: Failure.NotPolyforge(r.status))
        if (r.status == 200) return@guard session(r)?.let { Result.Ok(it) } ?: Result.Err(Failure.Invalid("web-auth"))
        Result.Err(if (r.status == 401) Failure.WrongKey() else common(r) ?: Failure.NotPolyforge(r.status))
    }

    fun pairing(session: Session): Result<Pairing> = guard {
        val r = call("POST", "/api/devices/pairing", JSONObject(), cookie = session.cookie)
        if (r.body == null) return@guard Result.Err(common(r) ?: Failure.NotPolyforge(r.status))
        if (r.status == 200) {
            val url = r.body?.optString("url").orEmpty()
            val o = Origins.origin(r.body?.optString("origin")) ?: return@guard Result.Err(Failure.Invalid("pairing"))
            return@guard Result.Ok(Pairing(url, o, r.body!!.optBoolean("cleartext")))
        }
        Result.Err(common(r) ?: when (code(r)) {
            "pairing-needs-host-key" -> Failure.NeedsHostKey()
            "" -> if (r.status == 404 || r.status == 401) Failure.TooOld() else Failure.Invalid("HTTP ${r.status}")
            else -> Failure.Invalid(code(r))
        })
    }

    /** Ends the host-key session the manual entry used. Best effort. */
    fun signOut(session: Session) { try { call("DELETE", "/api/web-auth", cookie = session.cookie) } catch (_: IOException) {} }

    /** True when the host confirmed. */
    fun removeSelf(deviceId: String, session: Session): Boolean = try {
        call("DELETE", "/api/devices/$deviceId", cookie = session.cookie).status == 200
    } catch (_: IOException) { false }

    companion object {
        const val COOKIE = "pi_web_session"
        /** At an origin with an explicit port also pi_web_session_<port>, which the host reads first (station auth.ts). */
        fun cookieNames(origin: String): List<String> {
            val port = try { java.net.URI(origin).port } catch (_: Exception) { -1 }
            return if (port > 0) listOf(COOKIE, "${COOKIE}_$port") else listOf(COOKIE)
        }
    }
}

/** Header names lowercase. */
class RawReply(val status: Int, val headers: Map<String, List<String>>, val body: String)

/**
 * Throws SSLException (TLS not verified; PinnedTlsException for a pinned host), SocketTimeoutException,
 * UnknownHostException or another IOException (no answer); a reply over 64 KiB is an IOException.
 */
fun interface Transport {
    fun exchange(method: String, url: String, headers: Map<String, String>, body: ByteArray?, timeoutMs: Int): RawReply
}

/** `verdict`: why (PinnedCa.verify, read after the refusal); null = the embedded node would carry this host, and it cannot pin. */
class PinnedTlsException(val verdict: PinnedCa.Verdict?, cause: Throwable? = null) : SSLException("pinned certificate: $verdict", cause)

/** No redirects, no caches; https verified as `tls` says. */
class HttpUrlTransport(private val tls: Tls = Tls.System) : Transport {
    sealed interface Tls {
        object System : Tls
        /** A host paired with its own certificate (PinnedCa): that certificate alone; its hash is the whole decision. */
        class Pinned(val cert: X509Certificate) : Tls { internal val factory: SSLSocketFactory by lazy { PinnedCa.socketFactory(cert) } }
        /** Trusts anyone: only for GET /api/devices/ca before pairing, whose answer the QR code's pin checks (HostApi.hostCa). */
        object Reading : Tls
    }

    override fun exchange(method: String, url: String, headers: Map<String, String>, body: ByteArray?, timeoutMs: Int): RawReply {
        val c = URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        if (c is HttpsURLConnection) when (tls) {
            Tls.System -> Unit
            // The certificate's hash is the whole decision, so the host's name is not asked on top of it.
            is Tls.Pinned -> { c.sslSocketFactory = tls.factory; c.hostnameVerifier = HostnameVerifier { _, _ -> true } }
            Tls.Reading -> { c.sslSocketFactory = PinnedCa.readingSocketFactory(); c.hostnameVerifier = HostnameVerifier { _, _ -> true } }
        }
        try {
            return send(c, method, headers, body, timeoutMs)
        } catch (e: SSLException) {
            if (tls !is Tls.Pinned || e is PinnedTlsException) throw e
            throw PinnedTlsException(diagnose(URL(url), tls.cert), e)
        } finally {
            c.disconnect()
        }
    }

    /** Reads the leaf the server sends now and checks it again (nothing to read = another certificate). */
    private fun diagnose(url: URL, pinned: X509Certificate): PinnedCa.Verdict = try {
        PinnedCa.verify(PinnedCa.readChain(url.host, if (url.port < 0) url.defaultPort else url.port)[0], pinned)
            .takeIf { it != PinnedCa.Verdict.TRUSTED } ?: PinnedCa.Verdict.OTHER_CERT
    } catch (_: Exception) { PinnedCa.Verdict.OTHER_CERT }

    private fun send(c: HttpURLConnection, method: String, headers: Map<String, String>, body: ByteArray?, timeoutMs: Int): RawReply {
        c.instanceFollowRedirects = false
        c.useCaches = false
        c.connectTimeout = timeoutMs
        c.readTimeout = timeoutMs
        c.requestMethod = method
        for ((k, v) in headers) c.setRequestProperty(k, v)
        if (body != null) {
            c.doOutput = true
            // Not streaming mode: the JDK's client then refuses to hand back a 401 (HttpRetryException).
            c.outputStream.use { it.write(body) }
        }
        val status = c.responseCode
        val text = (if (status >= 400) c.errorStream else c.inputStream)?.use { readCapped(it) } ?: ""
        val h = c.headerFields.entries.filter { it.key != null }.associate { it.key.lowercase() to it.value }
        return RawReply(status, h, text)
    }

    private fun readCapped(input: InputStream): String {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            if (out.size() > 64 * 1024) throw IOException("reply too large")
        }
        return out.toString(Charsets.UTF_8.name())
    }
}

/**
 * A tailnet host through the embedded node (`fetch` = Tsbridge.fetch, tsbridge/fetch.go). The native client does not use the
 * local proxy: Android's HttpURLConnection does not hand it a credential on an https CONNECT.
 */
class TsTransport(private val fetch: (method: String, url: String, headersJson: String, body: ByteArray?, timeoutMs: Long) -> String) : Transport {
    override fun exchange(method: String, url: String, headers: Map<String, String>, body: ByteArray?, timeoutMs: Int): RawReply {
        val r = JSONObject(fetch(method, url, JSONObject(headers as Map<*, *>).toString(), body, timeoutMs.toLong()))
        val err = r.optString("error") // fetch.go's error text (no secret): kept for the logs and 「复制诊断」
        when (r.optString("kind")) {
            "" -> Unit
            "tls" -> throw SSLException("tailnet TLS: $err")
            "timeout" -> throw SocketTimeoutException("tailnet timeout: $err")
            "too-large" -> throw IOException("reply too large")
            "refused" -> throw IOException("not allowed through the embedded node: $err")
            else -> throw IOException("tailnet unreachable: $err")
        }
        val h = mutableMapOf<String, List<String>>()
        r.optJSONObject("headers")?.let { o -> for (k in o.keys()) { val a = o.getJSONArray(k); h[k.lowercase()] = (0 until a.length()).map { a.getString(it) } } }
        return RawReply(r.getInt("status"), h, r.optString("body"))
    }
}
