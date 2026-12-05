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
    /** Drops the session cookie and the site data of `origin` (cookies ignore ports: other ports lose it too). */
    suspend fun clear(origin: String)
}

/**
 * Pairing and device logins (plan §3.1, AH §3, R401): every exchange with a credential goes through here, one at a
 * time (a device login ends the device's previous cookie, so two at once would log each other out, AH §3.7.3).
 * A login puts the new cookie into the WebView's store before it returns, so a page that waits for `reauth` can send
 * its request again at once. `api(origin, ca)`: the client for a host, trusting `ca` besides the system's roots when the host
 * was paired with its own CA (PinnedCa); `readCa(origin)`: the client that reads that CA before pairing (its TLS unverified, the QR
 * code's pin checks the answer).
 */
class DeviceAuth(
    private val hosts: HostStore,
    private val creds: CredentialStore,
    private val cookies: CookieJar,
    private val deviceName: String,
    private val api: (origin: String, ca: X509Certificate?) -> HostApi = { origin, ca ->
        HostApi(origin, HttpUrlTransport(ca?.let { HttpUrlTransport.Tls.Pinned(it) } ?: HttpUrlTransport.Tls.System))
    },
    private val readCa: (origin: String) -> HostApi = { HostApi(it, HttpUrlTransport(HttpUrlTransport.Tls.Reading)) },
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val lock = Mutex()

    sealed class Outcome {
        data class Ok(val host: Host) : Outcome()
        /** The host refused the credential (or it was unreadable): it is deleted, the host marked revoked. */
        data class Revoked(val host: Host, val message: String) : Outcome()
        /** Anything else (offline, 429, refused, too old): the credential is kept. */
        data class Failed(val failure: HostApi.Failure) : Outcome()
    }

    /** POST /api/devices/login for `hostId`, cookie stored on success (switching hosts, reauth, start). */
    suspend fun login(hostId: String): Outcome = lock.withLock { loginLocked(hostId) }

    private suspend fun loginLocked(hostId: String): Outcome {
        val host = hosts.get(hostId) ?: return Outcome.Failed(HostApi.Failure.Invalid("unknown host"))
        if (host.revoked) return Outcome.Revoked(host, HostApi.Failure.DeviceInvalid().message)
        val cred = creds.load(hostId) ?: return revoke(host, "这台主机的设备凭据已无法读取，请重新扫码。")
        return when (val r = withContext(io) { api(host.origin, host.pinnedCa).login(cred) }) {
            is HostApi.Result.Ok -> {
                cookies.put(host.origin, r.value.setCookie)
                Outcome.Ok(host)
            }
            is HostApi.Result.Err -> when (r.failure) {
                is HostApi.Failure.DeviceInvalid -> revoke(host, r.failure.message)
                else -> Outcome.Failed(r.failure)
            }
        }
    }

    private suspend fun revoke(host: Host, message: String): Outcome {
        creds.delete(host.id)
        cookies.clear(host.origin)
        val h = hosts.update(host.id) { it.copy(revoked = true) } ?: host
        return Outcome.Revoked(h, message)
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
     * a pin (dev.31): first the host's CA, kept only when its hash is the pin, then every exchange trusts that CA besides
     * the system's roots, and the host entry keeps it; without a pin the host is trusted as the system's roots say.
     */
    suspend fun pair(link: Origins.PairingLink): Paired = lock.withLock {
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
        cookies.put(origin, claimed.session.setCookie)
        return Paired.Ok(host, known != null)
    }

    /**
     * 「手动填写」 (plan §3.6): sign in with the host key, make a ticket, claim it, end the key session. The key is
     * used for this one exchange and dropped. The host decides the ticket's origin (its ts.net address while 对外访问
     * is on); the claim goes there, as it would from the QR code. No pin comes with a typed address: a host signing its
     * HTTPS itself fails here as Failure.Tls, whose sentence points to the QR code or the ts.net address (owner 12-05:
     * no trust on first use).
     */
    suspend fun pairWithKey(origin: String, key: String): Paired = lock.withLock {
        val client = api(origin, null)
        when (val p = withContext(io) { client.probe() }) {
            is HostApi.Result.Err -> return@withLock Paired.Failed(p.failure)
            is HostApi.Result.Ok -> Unit
        }
        val session = when (val s = withContext(io) { client.signIn(key) }) {
            is HostApi.Result.Err -> return@withLock Paired.Failed(s.failure)
            is HostApi.Result.Ok -> s.value
        }
        try {
            val pairing = when (val t = withContext(io) { client.pairing(session) }) {
                is HostApi.Result.Err -> return@withLock Paired.Failed(t.failure)
                is HostApi.Result.Ok -> t.value
            }
            val link = Origins.pairingLink(pairing.url) ?: return@withLock Paired.Failed(HostApi.Failure.Invalid("pairing url"))
            val target = if (link.origin == origin) client else api(link.origin, null)
            when (val c = withContext(io) { target.claim(link.ticket, deviceName) }) {
                is HostApi.Result.Err -> Paired.Failed(c.failure)
                is HostApi.Result.Ok -> store(link.origin, c.value)
            }
        } finally {
            withContext(io) { client.signOut(session) }
        }
    }

    /**
     * 「移除此主机」 on the phone (plan §3.5): tell the host (a device login, then DELETE its own device) when it can,
     * then drop the credential, the cookie, the site data and the entry whatever the host said.
     */
    suspend fun remove(hostId: String): Boolean = lock.withLock {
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
        cookies.clear(host.origin)
        hosts.remove(hostId)
        told
    }
}
