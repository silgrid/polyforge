package dev.polyforge.android

import java.io.ByteArrayInputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.Date
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * The certificate a host serves HTTPS with (one self-signed certificate, no CA and no chain). The host's pairing
 * QR code carries that certificate's SHA-256 (`Origins.PairingLink.pin`); the app reads the certificate before it
 * sends the ticket (GET /api/devices/ca, `HostApi.hostCa`), keeps it only when its hash is the pin, and from then on
 * trusts — for that one host only — a server whose leaf certificate *is* it, valid at the handshake. The host's name
 * is never asked: the certificate is the host's only one and a readdress keeps it, so its SAN can name an old
 * address. The route, the hosts.json key and the QR pin format keep their established names (`ca`, `PinnedCa`).
 *
 * The native client gets this from `socketFactory`; the WebView verifies the system's roots itself and hands its
 * `onReceivedSslError` only the server's own certificate, which is all the check needs — or the shell reads the chain
 * the server sends with a handshake of its own (`readChain`) when the error carried none (WebShell). Pure JVM: JVM
 * tests (TestPki).
 */
object PinnedCa {
    /** Why a certificate is refused, each with the way that works again (the shell's sentences: `message`). */
    enum class Verdict { TRUSTED, OTHER_CERT, EXPIRED }

    /** One certificate, well under this (as the station's openssl req -x509 makes it). */
    private const val MAX_PEM = 16 * 1024
    private val block = Regex("-----BEGIN CERTIFICATE-----\\s*([A-Za-z0-9+/=\\s]+?)-----END CERTIFICATE-----")

    /** The certificate as the host hands it: exactly one PEM certificate, no CA flags asked (it signs itself). */
    fun parse(pem: String?): X509Certificate? {
        if (pem == null || pem.length > MAX_PEM) return null
        val blocks = block.findAll(pem).toList()
        if (blocks.size != 1 || pem.replace(block, "").isNotBlank()) return null
        return try {
            CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(Base64.getMimeDecoder().decode(blocks[0].groupValues[1]))) as X509Certificate
        } catch (_: Exception) {
            null
        }
    }

    /** The PEM hosts.json keeps. */
    fun pem(cert: X509Certificate): String =
        "-----BEGIN CERTIFICATE-----\n" + Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(cert.encoded) + "\n-----END CERTIFICATE-----\n"

    /** The QR code's form: SHA-256 of the certificate (DER), base64url without padding (43 characters). */
    fun pin(cert: X509Certificate): String = Base64.getUrlEncoder().withoutPadding().encodeToString(sha256(cert.encoded))

    /** The fingerprint people compare: `AB:CD:…`, as the host's settings page and the Mac app show it. */
    fun display(cert: X509Certificate): String = displayDigest(sha256(cert.encoded))

    /** A pin (base64url SHA-256) shown as `display` shows a certificate's; null when it is no pin. */
    fun displayPin(pin: String): String? = try {
        Base64.getUrlDecoder().decode(pin).takeIf { it.size == 32 }?.let(::displayDigest)
    } catch (_: IllegalArgumentException) { null }

    private fun displayDigest(d: ByteArray) = d.joinToString(":") { "%02X".format(it) }
    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b)

    /**
     * Whether `leaf` is the pinned certificate itself — its SHA-256 equals the pinned one's — and valid at `now`.
     * Nothing else is asked: not the names in its SAN (a readdress keeps the certificate), not any chain, not the
     * system's roots. The hash is the whole decision.
     */
    fun verify(leaf: X509Certificate, pinned: X509Certificate, now: Date = Date()): Verdict {
        val same = try { MessageDigest.isEqual(sha256(leaf.encoded), sha256(pinned.encoded)) } catch (_: Exception) { false }
        if (!same) return Verdict.OTHER_CERT
        return try { pinned.checkValidity(now); Verdict.TRUSTED } catch (_: Exception) { Verdict.EXPIRED }
    }

    /** The sentence the shell shows for a refusal (never for TRUSTED), each with a way that works. */
    fun message(v: Verdict): String = when (v) {
        Verdict.TRUSTED, Verdict.OTHER_CERT -> "主机的 HTTPS 证书换了，和配对时的不一样，已拒绝连接。请在主机上重新生成二维码配对。"
        Verdict.EXPIRED -> "主机的 HTTPS 证书已过期或尚未生效，已拒绝连接。请检查手机的日期和时间；时间无误时请在主机上重新生成二维码配对。"
    }

    /**
     * The native client's TLS for a pinned host: the pinned certificate alone decides — the server's leaf must be it,
     * valid at the handshake. A refusal's reason is read afterwards from the chain the server still sends
     * (`HttpUrlTransport`'s diagnose); the host's name is not asked here either (the caller skips that check too).
     */
    fun socketFactory(pinned: X509Certificate): SSLSocketFactory {
        val digest = sha256(pinned.encoded)
        val trust = object : X509TrustManager {
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull() ?: throw CertificateException("no certificate")
                val served = try { sha256(leaf.encoded) } catch (_: Exception) { ByteArray(0) }
                if (!MessageDigest.isEqual(served, digest)) throw CertificateException("not the pinned certificate")
                leaf.checkValidity() // its own exception is the handshake's; diagnose names EXPIRED
            }
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("server only")
            override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
        }
        return SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(trust), SecureRandom()) }.socketFactory
    }

    /**
     * The one client TLS that checks nothing: GET /api/devices/ca before pairing, whose answer is kept only when its
     * hash is the QR code's pin, and `readChain`. Nothing secret is sent over it.
     */
    fun readingSocketFactory(seen: MutableList<X509Certificate>? = null): SSLSocketFactory =
        SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(Reader(seen)), SecureRandom()) }.socketFactory

    /**
     * A handshake to `host`:`port` that only reads the chain the server sends (its own certificate first): what the
     * WebView's SslError can lack. Sends no data. Throws IOException when there is no handshake.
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
