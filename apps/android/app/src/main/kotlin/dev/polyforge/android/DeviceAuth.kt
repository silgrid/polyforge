package dev.polyforge.android

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.security.cert.X509Certificate

interface CookieJar {
    suspend fun put(origin: String, setCookie: String)
    // pi_web_session ignores ports: other ports lose it too.
    suspend fun clear(origin: String)
}

// One at a time per host name: a device login ends the device's previous cookie, and two ports at one name share a
// cookie.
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
    private val locks = java.util.concurrent.ConcurrentHashMap<String, Mutex>()
    private fun lockAt(origin: String) = locks.computeIfAbsent(places(origin).first()) { Mutex() }
    private fun lockOf(hostId: String) = lockAt(hosts.get(hostId)?.origin ?: "")

    private class Held(val hostId: String, val until: Long)
    private val held = java.util.concurrent.ConcurrentHashMap<String, Held>()
    private class Latest(val cookie: String, val until: Long)
    private val latest = java.util.concurrent.ConcurrentHashMap<String, Latest>()

    sealed class Outcome {
        data class Ok(val host: Host) : Outcome()
        data class Revoked(val host: Host, val message: String) : Outcome()
        data class Failed(val failure: HostApi.Failure) : Outcome()
    }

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

    suspend fun cookie(hostId: String, fresh: Boolean = false): String? = lockOf(hostId).withLock {
        val l = latest[hostId]
        if (!fresh && l != null && l.until - now() > HOLD_MARGIN_MS) return@withLock l.cookie
        if (loginLocked(hostId) is Outcome.Ok) latest[hostId]?.cookie else null
    }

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

    // The host name's plain cookie may have been another host's at that name, which then logs in again too.
    private suspend fun clearCookies(host: Host) {
        forget(host.id)
        latest.remove(host.id)
        cookies.clear(host.origin)
        for (p in places(host.origin)) held.remove(p)
    }

    fun holds(host: Host): Boolean {
        val mine = places(host.origin).last()
        val h = held[mine] ?: return false
        return !host.revoked && h.hostId == host.id && h.until - now() > HOLD_MARGIN_MS
    }

    fun forget(hostId: String) { held.values.removeIf { it.hostId == hostId } }

    fun forgetAll() = held.clear()

    internal fun loggedIn(host: Host, setCookie: String) {
        val age = Regex(""";\s*max-age=(\d+)""", RegexOption.IGNORE_CASE).find(setCookie)?.groupValues?.get(1)?.toLongOrNull()
        if (age == null) latest.remove(host.id) else latest[host.id] = Latest(setCookie.substringBefore(';').trim(), now() + age * 1000)
        for (p in places(host.origin)) if (age == null) held.remove(p) else held[p] = Held(host.id, now() + age * 1000)
    }

    fun opened(hostId: String) { hosts.update(hostId) { it.copy(lastOpenedAt = now()) } }

    sealed class Paired {
        data class Ok(val host: Host, val replaced: Boolean) : Paired()
        data class Failed(val failure: HostApi.Failure) : Paired()
    }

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

    // No trust on first use: a typed address brings no pin, so a host with its own certificate fails here as
    // Failure.Tls.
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
        const val HOLD_MARGIN_MS = 5 * 60_000L

        // pi_web_session is shared by every port and scheme at the host name; pi_web_session_<port> is one origin's own.
        internal fun places(origin: String): List<String> {
            val name = try { java.net.URI(origin).host } catch (_: Exception) { null } ?: origin
            return listOf("name:$name") + if (HostApi.cookieNames(origin).size > 1) listOf("port:$origin") else emptyList()
        }
    }
}
