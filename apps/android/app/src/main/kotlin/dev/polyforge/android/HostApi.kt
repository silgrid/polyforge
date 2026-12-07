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
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory

/**
 * The native client of one host's pairing and device API (AH handoff §3). Only these fixed paths on hosts the user
 * added; no `Origin` or `Sec-Fetch-*` header (a native client, AH §3); never follows redirects; branches on the
 * reply's `code`, never on its text. Tickets, credentials, keys and cookie values never reach a log or a message.
 *
 * `transport`: HttpURLConnection on the system network (direct hosts, the 「使用手机上的 Tailscale App」 mode), or for a
 * tailnet host in the 「内置」 mode the embedded node itself (TsTransport → Tsbridge.fetch, S9). A host paired with its
 * own CA (PinnedCa, dev.31) is reached with `HttpUrlTransport(Tls.Pinned)`: that CA besides the system's roots, for that host alone.
 */
class HostApi(
    val origin: String,
    private val transport: Transport = HttpUrlTransport(),
    private val timeoutMs: Int = 10_000,
) {

    /** Why a call did not succeed; `message` is a sentence the shell can show as is (Chinese, no secret). */
    sealed class Failure(val message: String) {
        /**
         * No answer: DNS, refused, timeout, network off. Credentials are kept. `cause`: the exception behind it, for the
         * logs and 「复制诊断」 only (never shown; no secret: URLs and error texts, ANDSTATUS).
         */
        class Unreachable(detail: String, val cause: String = "") : Failure("连不上主机（$detail）。请检查网络，或确认主机正在运行。")
        /**
         * Not verified against the system's roots. Outside the tailnet that is mostly a host signing its HTTPS itself
         * (Caddy's internal CA, dev.31): only its QR code, which carries the CA's hash, makes the phone trust it.
         */
        class Tls(origin: String) : Failure(if (Origins.isTailnet(origin) || !origin.startsWith("https://")) "主机的 HTTPS 证书无法验证，已拒绝连接。"
            else "主机的 HTTPS 证书无法验证，已拒绝连接。直连地址的主机用它自己签发的证书：请在主机「设置 › 主机 › 对外访问 › 手机」点「添加手机」扫码添加（二维码带证书指纹），或改用主机「对外访问」的 ts.net 地址。")
        /** A pinned host's chain did not verify against its CA (PinnedCa.verify's reason, read after the refusal). */
        class PinnedTls(verdict: PinnedCa.Verdict) : Failure(PinnedCa.message(verdict))
        /** The QR code's pin is not the CA the host hands out. */
        class CaMismatch : Failure("主机的 HTTPS 证书与二维码不符，已停止配对。请在主机上重新生成二维码再扫；如仍不符，可能有人在中间拦截，请改用主机「对外访问」的 ts.net 地址。")
        /** GET /api/devices/ca: no CA of its own (404 no-host-ca), or a host before dev.31. */
        class NoHostCa : Failure("主机没有交出它自己的 HTTPS 证书，无法核对二维码里的指纹。请在服务器上用 0.3.0-dev.31 或更新版本的安装包 --upgrade 一次后重新生成二维码，或改用主机「对外访问」的 ts.net 地址。")
        /** A pinned host the embedded node would carry: its fetch verifies the system's roots only (tsbridge, not in dev.31). */
        class PinnedViaEmbedded : Failure("经内置 Tailscale 连接时不支持主机自己签发的证书。请改用主机「对外访问」的 ts.net 地址，或在 设置 → Tailscale 连接方式 选「使用手机上的 Tailscale App」。")
        class NotPolyforge(status: Int) : Failure("这个地址不是 Polyforge 主机（HTTP $status）。")
        /** 403 without a code: Host not one of the host's addresses, Tailscale account refused (D2), or wrong origin. */
        class Refused(hostSays: String) : Failure(hostSays.ifBlank { "主机拒绝了这个请求。" })
        /** The host predates the device API (dev.26). */
        class TooOld : Failure("主机版本过旧，不支持手机配对。请把主机更新到 0.3.0-dev.26 或更新版本。")
        class PairingInvalid : Failure("二维码已失效（超过 5 分钟、已经用过，或已重新生成）。请在主机上重新生成二维码再扫。")
        class OriginMismatch : Failure("这个二维码属于主机的另一个地址，不能用当前地址认领。请用主机给出的地址扫码。")
        class DevicesFull : Failure("主机上的手机已满 32 台。请先在主机「设置 → 对外访问 → 手机」移除一台。")
        /** `device-invalid`: removed from the host, wrong credential, or the host key was changed (A3). */
        class DeviceInvalid : Failure("此设备已被主机移除，请重新扫码。")
        class WrongKey : Failure("主机密钥不正确。")
        class RateLimited(val retryAfterSec: Int) : Failure("尝试次数过多，请 ${retryAfterSec} 秒后再试。")
        class NeedsHostKey : Failure("只有用主机密钥登录的会话才能生成配对码。")
        class Server(status: Int, hostSays: String) : Failure(hostSays.ifBlank { "主机出错（HTTP $status）。" })
        /**
         * 503 `remote-reconnecting` (or any 503 with Retry-After): the host's 对外访问 is reconnecting (tailscaled restarts
         * during a version switch, V station.ts). Retryable: the shell waits `retryAfterSec` under the recovery bar.
         */
        class Reconnecting(val retryAfterSec: Int?, hostSays: String) : Failure(hostSays.ifBlank { "主机正在重新连接，请稍后重试。" })
        class Invalid(what: String) : Failure("主机的应答无法识别（$what）。")
        /** 401 on a read with the shell's own login: it ended; the caller logs in again. */
        class LoggedOut : Failure("主机登录已失效。")
        /** GET /api/alerts: 404, a host before alerts. */
        class NoAlerts : Failure("主机版本过旧，不支持告警通知。")
    }

    sealed class Result<out T> {
        data class Ok<T>(val value: T) : Result<T>()
        data class Err(val failure: Failure) : Result<Nothing>()
    }

    data class Probe(val authenticated: Boolean, val deviceId: String?)
    /** `setCookie`: the raw Set-Cookie value of the session (pi_web_session=…; HttpOnly; …), for CookieManager. */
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

    /** Failure.Unreachable's `cause`: the exception's class and message (TsTransport: the node's own error). */
    private fun cause(e: IOException) = "${e.javaClass.simpleName}: ${e.message.orEmpty()}".take(200)

    /** The reply's error sentence: shown only for refusals the host words itself (403 D2, 5xx). */
    private fun hostSays(r: Reply) = r.body?.optString("error").orEmpty().take(200)

    /** Failures common to every route; null when the caller handles the status itself. */
    private fun common(r: Reply): Failure? = when {
        r.status == 429 -> Failure.RateLimited(r.retryAfter ?: 60)
        r.status == 403 && r.body?.has("code") != true -> Failure.Refused(hostSays(r))
        r.status == 503 && (code(r) == RECONNECTING || r.retryAfter != null) -> Failure.Reconnecting(r.retryAfter, hostSays(r))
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

    /** GET /api/alerts with the shell's own login (AlertWatch): every serving Cell's open alert records. */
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

    /** GET /api/web-auth without credentials (plan §2.2: the status probe, 5 s). */
    fun probe(): Result<Probe> = guard {
        val r = call("GET", "/api/web-auth", timeout = 5_000)
        if (r.status == 200 && r.body?.optBoolean("enabled") == true) {
            val device = r.body.optJSONObject("device")
            return@guard Result.Ok(Probe(r.body.optBoolean("authenticated"), device?.optString("id")))
        }
        Result.Err(common(r)?.takeIf { r.status == 403 || r.status >= 500 } ?: Failure.NotPolyforge(r.status))
    }

    /**
     * GET /api/devices/ca (dev.31): the host's own CA, read before the ticket leaves the phone and kept only when its
     * SHA-256 is the QR code's `pin`. This one exchange's TLS is not verified (the caller's transport is
     * `HttpUrlTransport(Tls.Reading)`): the pin is; nothing secret is sent.
     */
    fun hostCa(pin: String): Result<X509Certificate> = guard {
        val r = call("GET", "/api/devices/ca", timeout = 5_000)
        if (r.status == 200) {
            val ca = PinnedCa.parse(r.body?.optString("ca")) ?: return@guard Result.Err(Failure.Invalid("ca"))
            return@guard if (PinnedCa.pin(ca) == pin) Result.Ok(ca) else Result.Err(Failure.CaMismatch())
        }
        // 404 no-host-ca; a Polyforge host before dev.31 answers its session check (401) or 404.
        Result.Err(if ((r.status == 404 || r.status == 401) && r.body != null) Failure.NoHostCa() else common(r) ?: Failure.Invalid("HTTP ${r.status}"))
    }

    /** POST /api/devices/claim (AH §3.2). */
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
            // A host before dev.26 answers its session check (401 without a code) or 404: no device API.
            "" -> if (r.status == 401 || r.status == 404 || r.status == 405) Failure.TooOld() else Failure.Invalid("HTTP ${r.status}")
            else -> Failure.Invalid(code(r))
        })
    }

    /** POST /api/devices/login (AH §3.3): a new 12 h cookie; the device's previous one ends. */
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

    /** POST /api/web-auth with the host key (「手动填写」, plan §3.6); the key is not kept. */
    fun signIn(key: String): Result<Session> = guard {
        val r = call("POST", "/api/web-auth", JSONObject().put("password", key))
        if (r.body == null) return@guard Result.Err(common(r) ?: Failure.NotPolyforge(r.status))
        if (r.status == 200) return@guard session(r)?.let { Result.Ok(it) } ?: Result.Err(Failure.Invalid("web-auth"))
        Result.Err(if (r.status == 401) Failure.WrongKey() else common(r) ?: Failure.NotPolyforge(r.status))
    }

    /** POST /api/devices/pairing with a host-key session (AH §3.4). */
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

    /** DELETE /api/web-auth: ends the host-key session the manual entry used. Best effort. */
    fun signOut(session: Session) { try { call("DELETE", "/api/web-auth", cookie = session.cookie) } catch (_: IOException) {} }

    /** DELETE /api/devices/<own id> (「移除此主机」, AH §3.7.4). True when the host confirmed. */
    fun removeSelf(deviceId: String, session: Session): Boolean = try {
        call("DELETE", "/api/devices/$deviceId", cookie = session.cookie).status == 200
    } catch (_: IOException) { false }

    companion object {
        const val COOKIE = "pi_web_session"
        /**
         * The names a login's cookie is kept under in the WebView for `origin` (B21, #307): pi_web_session, and at an origin
         * with an explicit port also pi_web_session_<port>, which the host reads first (dev.31 station auth.ts).
         */
        fun cookieNames(origin: String): List<String> {
            val port = try { java.net.URI(origin).port } catch (_: Exception) { -1 }
            return if (port > 0) listOf(COOKIE, "${COOKIE}_$port") else listOf(COOKIE)
        }
        const val RECONNECTING = "remote-reconnecting"
    }
}

/** One HTTP exchange's reply; header names lowercase. */
class RawReply(val status: Int, val headers: Map<String, List<String>>, val body: String)

/**
 * One HTTP exchange for HostApi. Throws SSLException (TLS not verified; PinnedTlsException for a pinned host),
 * SocketTimeoutException, UnknownHostException or another IOException (no answer); a reply over 64 KiB is an IOException.
 */
fun interface Transport {
    fun exchange(method: String, url: String, headers: Map<String, String>, body: ByteArray?, timeoutMs: Int): RawReply
}

/**
 * A pinned host refused its chain: `verdict` says why (PinnedCa.verify, read after the refusal); null = the embedded node
 * would carry this host, and it cannot pin (HostApi.Failure.PinnedViaEmbedded).
 */
class PinnedTlsException(val verdict: PinnedCa.Verdict?, cause: Throwable? = null) : SSLException("pinned CA: $verdict", cause)

/** The system network: HttpURLConnection, no redirects, no caches; https verified as `tls` says. */
class HttpUrlTransport(private val tls: Tls = Tls.System) : Transport {
    /** Whom an https exchange trusts. */
    sealed interface Tls {
        /** The system's roots (every host but a pinned one). */
        object System : Tls
        /** A host paired with its own CA (PinnedCa): the system's roots, else that CA; the host name is checked as usual. */
        class Pinned(val ca: X509Certificate) : Tls { internal val factory: SSLSocketFactory by lazy { PinnedCa.socketFactory(ca) } }
        /** Nobody: only for GET /api/devices/ca before pairing, whose answer the QR code's pin checks (HostApi.hostCa). */
        object Reading : Tls
    }

    override fun exchange(method: String, url: String, headers: Map<String, String>, body: ByteArray?, timeoutMs: Int): RawReply {
        val c = URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        if (c is HttpsURLConnection) when (tls) {
            Tls.System -> Unit
            is Tls.Pinned -> c.sslSocketFactory = tls.factory
            Tls.Reading -> { c.sslSocketFactory = PinnedCa.readingSocketFactory(); c.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, _ -> true } }
        }
        try {
            return send(c, method, headers, body, timeoutMs)
        } catch (e: SSLException) {
            if (tls !is Tls.Pinned || e is PinnedTlsException) throw e
            throw PinnedTlsException(diagnose(URL(url), tls.ca), e)
        } finally {
            c.disconnect()
        }
    }

    /** Why the pinned CA refused: the chain the server sends now, checked again (OTHER_CA when there is none to read). */
    private fun diagnose(url: URL, ca: X509Certificate): PinnedCa.Verdict = try {
        val served = PinnedCa.readChain(url.host, if (url.port < 0) url.defaultPort else url.port)
        PinnedCa.verify(served[0], served, ca, url.host).takeIf { it != PinnedCa.Verdict.TRUSTED } ?: PinnedCa.Verdict.OTHER_CA
    } catch (_: Exception) { PinnedCa.Verdict.OTHER_CA }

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
 * A tailnet host through the embedded node (plan §2.7.2 step 7, S9): `fetch` is Tsbridge.fetch, which dials through the
 * node, verifies TLS against the system roots and only reaches allowlisted host:ports (tsbridge/fetch.go). Android's
 * HttpURLConnection does not hand the local proxy a credential on an https CONNECT (Redroid E2E T05d), so the native
 * client does not use the proxy. Its JSON failures become the exceptions HostApi already tells apart.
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
