package dev.polyforge.android

import java.io.ByteArrayInputStream
import java.net.InetAddress
import java.net.Socket
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertPathValidator
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.PKIXParameters
import java.security.cert.TrustAnchor
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.Date
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager

/**
 * A host's own CA, pinned when the phone paired (dev.31 HTTPS-PHONE). A host published on an IP address (or any name
 * outside the tailnet) serves HTTPS behind Caddy, which signs it with its internal CA; no phone trusts that CA. The
 * host's pairing QR code carries the CA's SHA-256 (`Origins.PairingLink.pin`); the app downloads the CA before it sends
 * the ticket (GET /api/devices/ca, `HostApi.hostCa`), keeps it only when the hash matches, and from then on trusts —
 * for that one host only — a server certificate issued under it for the host's address, valid at the handshake.
 *
 * The pinned CA comes on top of the system's roots, never instead of them: a host behind an outer proxy with a public
 * certificate (the installer's --bind 127.0.0.1 case) still pins its inner Caddy's CA and keeps working. The native
 * client gets this from `socketFactory`; the WebView verifies the system's roots itself and has no hook for more: its
 * `onReceivedSslError` hands over only the server's own certificate, so the shell reads the chain the server sends with
 * a handshake of its own (`readChain`) and asks `verify` (WebShell). Pure JVM: JVM tests.
 */
object PinnedCa {
    /** Why a chain is refused, each with the way that works again (the shell's sentences: `message`). */
    enum class Verdict { TRUSTED, OTHER_CA, EXPIRED, OTHER_ADDRESS }

    /** Caddy's root.crt is one P-256 or RSA certificate, well under this (as the Mac app's host-trust.ts). */
    private const val MAX_PEM = 16 * 1024
    private const val SERVER_AUTH = "1.3.6.1.5.5.7.3.1"
    private val block = Regex("-----BEGIN CERTIFICATE-----\\s*([A-Za-z0-9+/=\\s]+?)-----END CERTIFICATE-----")
    private val ipv4 = Regex("""^\d{1,3}(\.\d{1,3}){3}$""")

    /** The CA as the host hands it: exactly one PEM certificate, a CA (basicConstraints). null for anything else. */
    fun parse(pem: String?): X509Certificate? {
        if (pem == null || pem.length > MAX_PEM) return null
        val blocks = block.findAll(pem).toList()
        if (blocks.size != 1 || pem.replace(block, "").isNotBlank()) return null
        return try {
            val der = Base64.getMimeDecoder().decode(blocks[0].groupValues[1])
            val c = CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(der)) as X509Certificate
            if (c.basicConstraints < 0) null else c
        } catch (_: Exception) {
            null
        }
    }

    /** The PEM hosts.json keeps. */
    fun pem(ca: X509Certificate): String =
        "-----BEGIN CERTIFICATE-----\n" + Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(ca.encoded) + "\n-----END CERTIFICATE-----\n"

    /** The QR code's form: SHA-256 of the certificate (DER), base64url without padding (43 characters). */
    fun pin(ca: X509Certificate): String = Base64.getUrlEncoder().withoutPadding().encodeToString(sha256(ca.encoded))

    /** The fingerprint people compare: `AB:CD:…`, as the host's settings page and the Mac app show it. */
    fun display(ca: X509Certificate): String = displayDigest(sha256(ca.encoded))

    /** A pin (base64url SHA-256) shown as `display` shows a certificate's; null when it is no pin. */
    fun displayPin(pin: String): String? = try {
        Base64.getUrlDecoder().decode(pin).takeIf { it.size == 32 }?.let(::displayDigest)
    } catch (_: IllegalArgumentException) { null }

    private fun displayDigest(d: ByteArray) = d.joinToString(":") { "%02X".format(it) }
    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b)

    /**
     * Whether `leaf`, with the intermediates in `served` (the server's chain, its own certificate first, as `readChain`
     * reads it), is a server certificate for `host` issued under `ca` and valid at `now`: PKIX with `ca` as the only
     * anchor (each signature, CA flags, path length, every validity period), the CA itself current, the leaf naming the
     * host (an IP address in its subjectAltName, else the DNS name) and, when it says, for server authentication.
     * The WebView's own error type is not asked: it reports a certificate for another address under an unknown CA as
     * "untrusted", not as a name mismatch (Redroid, WebView 128).
     */
    fun verify(leaf: X509Certificate, served: List<X509Certificate>, ca: X509Certificate, host: String, now: Date = Date()): Verdict {
        try { ca.checkValidity(now) } catch (_: Exception) { return Verdict.EXPIRED }
        val path = listOf(leaf) + served.drop(1).filter { it != ca }.take(3)
        try {
            val params = PKIXParameters(setOf(TrustAnchor(ca, null))).apply { isRevocationEnabled = false; date = now }
            CertPathValidator.getInstance("PKIX").validate(CertificateFactory.getInstance("X.509").generateCertPath(path), params)
        } catch (_: Exception) {
            // The reason is not asked of the provider (whether Android's names one is not checked; its message on
            // Redroid was "timestamp check failed"): a certificate of the path outside its validity is the reason given.
            val stale = path.any { c -> try { c.checkValidity(now); false } catch (_: Exception) { true } }
            return if (stale) Verdict.EXPIRED else Verdict.OTHER_CA
        }
        if (!names(leaf, host)) return Verdict.OTHER_ADDRESS
        val eku = try { leaf.extendedKeyUsage } catch (_: Exception) { null }
        if (eku != null && SERVER_AUTH !in eku) return Verdict.OTHER_CA
        return Verdict.TRUSTED
    }

    /** `host` as a URL has it (a bracketed IPv6, an IPv4, a DNS name) among the leaf's subjectAltNames. No DNS lookup. */
    private fun names(leaf: X509Certificate, host: String): Boolean {
        val bare = host.removePrefix("[").removeSuffix("]").lowercase()
        val ip = if (ipv4.matches(bare) || bare.contains(':')) try { InetAddress.getByName(bare) } catch (_: Exception) { return false } else null
        val sans = try { leaf.subjectAlternativeNames } catch (_: Exception) { null } ?: return false
        return sans.any { san ->
            val type = san[0] as Int
            val value = san[1] as? String ?: return@any false
            when {
                ip != null && type == 7 -> try { InetAddress.getByName(value) == ip } catch (_: Exception) { false }
                ip == null && type == 2 -> value.lowercase() == bare
                else -> false
            }
        }
    }

    /** The sentence the shell shows for a refusal (never for TRUSTED), each with a way that works. */
    fun message(v: Verdict): String = when (v) {
        Verdict.TRUSTED, Verdict.OTHER_CA -> "主机的 HTTPS 证书换了，和配对时的不一样，已拒绝连接。请在主机上重新生成二维码配对，或改用主机「对外访问」的 ts.net 地址。"
        Verdict.EXPIRED -> "主机的 HTTPS 证书已过期或尚未生效，已拒绝连接。请检查手机的日期和时间；时间无误时请在主机上重新生成二维码配对。"
        Verdict.OTHER_ADDRESS -> "主机的 HTTPS 证书不是签给这个地址的，已拒绝连接。请用主机二维码里的地址配对，或改用主机「对外访问」的 ts.net 地址。"
    }

    /**
     * The native client's TLS for a pinned host: the system's roots, else a trust manager whose only anchor is `ca`
     * (the host name is HttpsURLConnection's to check, as for every host).
     */
    fun socketFactory(ca: X509Certificate): SSLSocketFactory {
        val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null, null); setCertificateEntry("pinned", ca) }
        val trust = SystemOrPinned(extended(null), extended(ks))
        return SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(trust), SecureRandom()) }.socketFactory
    }

    private fun extended(ks: KeyStore?): X509ExtendedTrustManager =
        TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(ks) }
            .trustManagers.filterIsInstance<X509ExtendedTrustManager>().first()

    /** The system's verdict first; on a refusal, the pinned CA's (each with the same socket or engine, so names are checked alike). */
    private class SystemOrPinned(private val system: X509ExtendedTrustManager, private val pinned: X509ExtendedTrustManager) : X509ExtendedTrustManager() {
        private inline fun either(first: () -> Unit, second: () -> Unit) = try { first() } catch (_: CertificateException) { second() }
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) =
            either({ system.checkServerTrusted(chain, authType) }, { pinned.checkServerTrusted(chain, authType) })
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) =
            either({ system.checkServerTrusted(chain, authType, socket) }, { pinned.checkServerTrusted(chain, authType, socket) })
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) =
            either({ system.checkServerTrusted(chain, authType, engine) }, { pinned.checkServerTrusted(chain, authType, engine) })
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("server only")
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) = throw CertificateException("server only")
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) = throw CertificateException("server only")
        override fun getAcceptedIssuers() = system.acceptedIssuers + pinned.acceptedIssuers
    }

    /**
     * The one client TLS that checks nothing: GET /api/devices/ca before pairing, whose answer is kept only when its
     * hash is the QR code's pin, and `readChain`. Nothing secret is sent over it.
     */
    fun readingSocketFactory(seen: MutableList<X509Certificate>? = null): SSLSocketFactory =
        SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(Reader(seen)), SecureRandom()) }.socketFactory

    /**
     * A handshake to `host`:`port` that only reads the chain the server sends (its own certificate, Caddy's
     * intermediate): what the WebView's SslError lacks. Sends no data. Throws IOException when there is no handshake.
     */
    fun readChain(host: String, port: Int, timeoutMs: Int = 5_000): List<X509Certificate> {
        val seen = mutableListOf<X509Certificate>()
        (readingSocketFactory(seen).createSocket() as SSLSocket).use { s ->
            s.connect(java.net.InetSocketAddress(host.removePrefix("[").removeSuffix("]"), port), timeoutMs)
            s.soTimeout = timeoutMs
            s.startHandshake()
        }
        return seen.toList()
    }

    private class Reader(private val seen: MutableList<X509Certificate>?) : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw UnsupportedOperationException()
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            seen?.apply { clear(); addAll(chain) }
        }
        override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
    }
}
