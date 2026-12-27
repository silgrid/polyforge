package dev.polyforge.android

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.security.cert.X509Certificate

/** The WebView's cookie store and site data, as DeviceAuth needs it (CookieManager + WebStorage on the phone). */
interface CookieJar {
    /** Stores the host's Set-Cookie value for `origin` as is and returns once it is persisted (flush). */
    suspend fun put(origin: String, setCookie: String)
    /**
     * Drops the session cookies (HostApi.cookieNames) and the site data of `origin`. pi_web_session ignores ports: other
     * ports lose it too; their own pi_web_session_<port> stays.
     */
    suspend fun clear(origin: String)
}

/**
 * Pairing and device logins (plan §3.1, AH §3, R401): every exchange with a credential goes through here, one at a
 * time per host name (a device login ends the device's previous cookie, so two at once would log each other out, AH
 * §3.7.3; two ports at one name share a cookie), so a host that does not answer holds up no host at another name.
 * A login puts the new cookie into the WebView's store before it returns, so a page that waits for `reauth` can send
 * its request again at once. `api(origin, ca)`: the client for a host, trusting `ca` alone when the host was paired
 * with its own certificate (PinnedCa); `readCa(origin)`: the client that reads that certificate before pairing (its
 * TLS unverified, the QR code's pin checks the answer).
 *
 * MULTIHOST: WebView cookies ignore ports, so two hosts at one address on two ports would overwrite each other's
 * pi_web_session and every switch between them would log in again. A login's cookie is therefore also stored under
 * pi_web_session_<port> at an origin with an explicit port (HostApi.cookieNames), the name the host reads before
 * pi_web_session (station auth.ts reads it; an older host ignores it and the page's 401 reauth logs in as
 * before). `holds` says whether the host's own login from this run is still the one the WebView sends there.
 */
class DeviceAuth(
    private val hosts: HostStore,
    private val creds: CredentialStore,
    private val cookies: CookieJar,
    private val deviceName: String,
    private val api: (origin: String, ca: X509Certificate?) -> HostApi = { origin, ca ->
        HostApi(origin, if (ca != null) HttpUrlTransport(HttpUrlTransport.Tls.Pinned(ca)) else HttpUrlTransport())
    },
    private val readCa: (origin: String) -> HostApi = { HostApi(it, HttpUrlTransport(HttpUrlTransport.Tls.Reading)) },
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /** By host name (the first of `places`). */
    private val locks = java.util.concurrent.ConcurrentHashMap<String, Mutex>()
    private fun lockAt(origin: String) = locks.computeIfAbsent(places(origin).first()) { Mutex() }
    private fun lockOf(hostId: String) = lockAt(hosts.get(hostId)?.origin ?: "")

    /** A login this run left in the WebView: whose, and until when (the phone's clock, from its Max-Age). */
    private class Held(val hostId: String, val until: Long)
    /** By the place a cookie takes in the WebView (places): another host's login there replaces it. In memory only. */
    private val held = java.util.concurrent.ConcurrentHashMap<String, Held>()
    /** The latest login's cookie per host (name=value) and until when: the shell's own reads send it. In memory only. */
    private class Latest(val cookie: String, val until: Long)
    private val latest = java.util.concurrent.ConcurrentHashMap<String, Latest>()

    sealed class Outcome {
        data class Ok(val host: Host) : Outcome()
        /** The host refused the credential (or it was unreadable): it is deleted, the host marked revoked. */
        data class Revoked(val host: Host, val message: String) : Outcome()
        /** Anything else (offline, 429, refused, too old): the credential is kept. */
        data class Failed(val failure: HostApi.Failure) : Outcome()
    }

    /** POST /api/devices/login for `hostId`, cookie stored on success (switching hosts, reauth, start). */
    suspend fun login(hostId: String): Outcome = lockOf(hostId).withLock { loginLocked(hostId) }

    private suspend fun loginLocked(hostId: String): Outcome {
        val host = hosts.get(hostId) ?: return Outcome.Failed(HostApi.Failure.Invalid("unknown host"))
        if (host.revoked) return Outcome.Revoked(host, HostApi.Failure.DeviceInvalid().message)
        val cred = creds.load(hostId) ?: return revoke(host, "这台主机的设备凭据已无法读取，请重新扫码。")
        return when (val r = withContext(io) { api(host.origin, host.pinnedCa).login(cred) }) {
            is HostApi.Result.Ok -> {
                keep(host, r.value.setCookie)
                Outcome.Ok(host)
            }
            is HostApi.Result.Err -> when (r.failure) {
                is HostApi.Failure.DeviceInvalid -> revoke(host, r.failure.message)
                else -> Outcome.Failed(r.failure)
            }
        }
    }

    /**
     * A Cookie header for the shell's own read of `hostId` (alert notifications): the latest login's while more than
     * HOLD_MARGIN_MS is left, else — or with `fresh`, after the host answered 401 — a new login, which the WebView gets
     * too, so the page and the shell never log each other out. null when no login is possible (revoked, offline).
     */
    suspend fun cookie(hostId: String, fresh: Boolean = false): String? = lockOf(hostId).withLock {
        val l = latest[hostId]
        if (!fresh && l != null && l.until - now() > HOLD_MARGIN_MS) return@withLock l.cookie
        if (loginLocked(hostId) is Outcome.Ok) latest[hostId]?.cookie else null
    }

    /** The login's cookie under every name of its origin (same value and attributes), then held. */
    private suspend fun keep(host: Host, setCookie: String) {
        for (name in HostApi.cookieNames(host.origin)) {
            cookies.put(host.origin, if (name == HostApi.COOKIE) setCookie else name + "=" + setCookie.substringAfter('='))
        }
        loggedIn(host, setCookie)
    }

    private suspend fun revoke(host: Host, message: String): Outcome {
        creds.delete(host.id)
        clearCookies(host)
        val h = hosts.update(host.id) { it.copy(revoked = true) } ?: host
        return Outcome.Revoked(h, message)
    }

    /**
     * `host`'s login cookies and site data go, and with them what they held: the host name's plain cookie may have been
     * another host's at that name (one without a port), which then logs in again too.
     */
    private suspend fun clearCookies(host: Host) {
        forget(host.id)
        latest.remove(host.id)
        cookies.clear(host.origin)
        for (p in places(host.origin)) held.remove(p)
    }

    /**
     * Whether the WebView still sends `host` the login it got this run: the place the host reads first (its port's cookie,
     * else the host name's) still holds its own, with more than HOLD_MARGIN_MS left. Then opening it needs no login; a
     * login the host ended meanwhile is a 401, which the page's reauth answers.
     */
    fun holds(host: Host): Boolean {
        val mine = places(host.origin).last()
        val h = held[mine] ?: return false
        return !host.revoked && h.hostId == host.id && h.until - now() > HOLD_MARGIN_MS
    }

    /** The next open of `hostId` logs in again (a retry, another path to it, its trust or entry gone). */
    fun forget(hostId: String) { held.values.removeIf { it.hostId == hostId } }

    /** Every host logs in again on its next open. */
    fun forgetAll() = held.clear()

    /** Records the login `setCookie` (its Max-Age) as `host`'s in every place it took; none without a Max-Age. */
    internal fun loggedIn(host: Host, setCookie: String) {
        val age = Regex(""";\s*max-age=(\d+)""", RegexOption.IGNORE_CASE).find(setCookie)?.groupValues?.get(1)?.toLongOrNull()
        if (age == null) latest.remove(host.id) else latest[host.id] = Latest(setCookie.substringBefore(';').trim(), now() + age * 1000)
        for (p in places(host.origin)) if (age == null) held.remove(p) else held[p] = Held(host.id, now() + age * 1000)
    }

    /** Marks `hostId` opened now (启动时直接进上次打开的主机). */
    fun opened(hostId: String) { hosts.update(hostId) { it.copy(lastOpenedAt = now()) } }

    sealed class Paired {
        data class Ok(val host: Host, val replaced: Boolean) : Paired()
        data class Failed(val failure: HostApi.Failure) : Paired()
    }

    /**
     * The QR path (plan §3.1 steps 7–9): probe, claim with the ticket at the code's origin, keep the credential in the
     * keystore, store the cookie the claim set. A known origin keeps its host entry and gets the new device. A code with
     * a pin: first the host's certificate, kept only when its hash is the pin, then every exchange trusts that
     * certificate alone, and the host entry keeps it; without a pin the host is trusted as the system's roots say.
     */
    suspend fun pair(link: Origins.PairingLink): Paired = lockAt(link.origin).withLock {
        val ca = link.pin?.let { pin ->
            when (val r = withContext(io) { readCa(link.origin).hostCa(pin) }) {
                is HostApi.Result.Err -> return@withLock Paired.Failed(r.failure)
                is HostApi.Result.Ok -> r.value
            }
        }
        val client = api(link.origin, ca)
        when (val p = withContext(io) { client.probe() }) {
            is HostApi.Result.Err -> return@withLock Paired.Failed(p.failure)
            is HostApi.Result.Ok -> Unit
        }
        when (val c = withContext(io) { client.claim(link.ticket, deviceName) }) {
            is HostApi.Result.Err -> Paired.Failed(c.failure)
            is HostApi.Result.Ok -> store(link.origin, c.value, ca)
        }
    }

    private suspend fun store(origin: String, claimed: HostApi.Claimed, ca: X509Certificate? = null): Paired.Ok {
        val known = hosts.byOrigin(origin)
        val id = known?.id ?: hosts.newId()
        creds.save(id, claimed.credential)
        val host = hosts.put(Host(id, known?.name ?: Origins.displayName(origin), origin, claimed.credential.deviceId,
            claimed.deviceName, known?.addedAt ?: now(), known?.lastOpenedAt ?: 0, revoked = false, ca = ca?.let(PinnedCa::pem)))
        keep(host, claimed.session.setCookie)
        return Paired.Ok(host, known != null)
    }

    /**
     * 「手动填写」 (plan §3.6): sign in with the host key, make a ticket, claim it, end the key session. The key is
     * used for this one exchange and dropped. The host decides the ticket's origin; the claim goes there, as it would
     * from the QR code. No pin comes with a typed address: a host signing its HTTPS itself fails here as Failure.Tls,
     * whose sentence points to the QR code: there is no trust on first use.
     */
    suspend fun pairWithKey(origin: String, key: String): Paired {
        val client = api(origin, null)
        when (val p = withContext(io) { client.probe() }) {
            is HostApi.Result.Err -> return Paired.Failed(p.failure)
            is HostApi.Result.Ok -> Unit
        }
        val session = when (val s = withContext(io) { client.signIn(key) }) {
            is HostApi.Result.Err -> return Paired.Failed(s.failure)
            is HostApi.Result.Ok -> s.value
        }
        return try {
            val pairing = when (val t = withContext(io) { client.pairing(session) }) {
                is HostApi.Result.Err -> return Paired.Failed(t.failure)
                is HostApi.Result.Ok -> t.value
            }
            val link = Origins.pairingLink(pairing.url) ?: return Paired.Failed(HostApi.Failure.Invalid("pairing url"))
            val target = if (link.origin == origin) client else api(link.origin, null)
            lockAt(link.origin).withLock {
                when (val c = withContext(io) { target.claim(link.ticket, deviceName) }) {
                    is HostApi.Result.Err -> Paired.Failed(c.failure)
                    is HostApi.Result.Ok -> store(link.origin, c.value)
                }
            }
        } finally {
            withContext(io) { client.signOut(session) }
        }
    }

    /**
     * 「移除此主机」 on the phone (plan §3.5): tell the host (a device login, then DELETE its own device) when it can,
     * then drop the credential, the cookie, the site data and the entry whatever the host said.
     */
    suspend fun remove(hostId: String): Boolean = lockOf(hostId).withLock {
        val host = hosts.get(hostId) ?: return@withLock false
        var told = false
        val cred = if (host.revoked) null else creds.load(hostId)
        if (cred != null) {
            val client = api(host.origin, host.pinnedCa)
            told = withContext(io) {
                when (val s = client.login(cred)) {
                    is HostApi.Result.Ok -> client.removeSelf(cred.deviceId, s.value)
                    is HostApi.Result.Err -> false
                }
            }
        }
        creds.delete(hostId)
        clearCookies(host)
        hosts.remove(hostId)
        told
    }

    companion object {
        /** A login with less left than this is not relied on (holds): the next open logs in. */
        const val HOLD_MARGIN_MS = 5 * 60_000L

        /**
         * The places a login's cookies take in the WebView: the host name's pi_web_session (shared by every port and
         * scheme there) and, at an origin with an explicit port, that origin's own pi_web_session_<port>.
         */
        internal fun places(origin: String): List<String> {
            val name = try { java.net.URI(origin).host } catch (_: Exception) { null } ?: origin
            return listOf("name:$name") + if (HostApi.cookieNames(origin).size > 1) listOf("port:$origin") else emptyList()
        }
    }
}
