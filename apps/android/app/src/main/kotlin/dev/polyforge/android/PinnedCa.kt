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
 * The certificate a host signs itself. The app reads it before it sends the ticket, keeps it only when its hash is the QR
 * code's pin, and from then on trusts, for that one host only, a server whose leaf certificate *is* it. The host's name is
 * never asked: a readdress keeps the certificate, so its SAN can name an old address. The WebView verifies the system's
 * roots itself and hands `onReceivedSslError` only the server's own certificate, or none (then `readChain`).
 */
object PinnedCa {
    enum class Verdict { TRUSTED, OTHER_CERT, EXPIRED }

    /** One certificate is well under this. */
    private const val MAX_PEM = 16 * 1024
    private val block = Regex("-----BEGIN CERTIFICATE-----\\s*([A-Za-z0-9+/=\\s]+?)-----END CERTIFICATE-----")

    /** Exactly one PEM certificate; no CA flags asked (it signs itself). */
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

    fun pem(cert: X509Certificate): String =
        "-----BEGIN CERTIFICATE-----\n" + Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(cert.encoded) + "\n-----END CERTIFICATE-----\n"

    /** The QR code's form: SHA-256 of the DER, base64url without padding (43 characters). */
    fun pin(cert: X509Certificate): String = Base64.getUrlEncoder().withoutPadding().encodeToString(sha256(cert.encoded))

    /** `AB:CD:…`, as the host's settings page and the Mac app show it. */
    fun display(cert: X509Certificate): String = displayDigest(sha256(cert.encoded))

    /** null when it is no pin. */
    fun displayPin(pin: String): String? = try {
        Base64.getUrlDecoder().decode(pin).takeIf { it.size == 32 }?.let(::displayDigest)
    } catch (_: IllegalArgumentException) { null }

    private fun displayDigest(d: ByteArray) = d.joinToString(":") { "%02X".format(it) }
    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b)

    /** Only the hash and the dates decide: not the names in the SAN, not any chain, not the system's roots. */
    fun verify(leaf: X509Certificate, pinned: X509Certificate, now: Date = Date()): Verdict {
        val same = try { MessageDigest.isEqual(sha256(leaf.encoded), sha256(pinned.encoded)) } catch (_: Exception) { false }
        if (!same) return Verdict.OTHER_CERT
        return try { pinned.checkValidity(now); Verdict.TRUSTED } catch (_: Exception) { Verdict.EXPIRED }
    }

    fun message(v: Verdict): String = when (v) {
        Verdict.TRUSTED, Verdict.OTHER_CERT -> "主机的 HTTPS 证书换了，和配对时的不一样，已拒绝连接。请在主机上重新生成二维码配对。"
        Verdict.EXPIRED -> "主机的 HTTPS 证书已过期或尚未生效，已拒绝连接。请检查手机的日期和时间；时间无误时请在主机上重新生成二维码配对。"
    }

    /**
     * The pinned certificate alone decides. A refusal's reason is read afterwards from the chain the server still sends
     * (`HttpUrlTransport`'s diagnose); the caller skips the host name check too.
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
     * The one client TLS that checks nothing: GET /api/devices/ca before pairing, whose answer is kept only when its hash is the
     * QR code's pin, and `readChain`. Nothing secret is sent over it.
     */
    fun readingSocketFactory(seen: MutableList<X509Certificate>? = null): SSLSocketFactory =
        SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(Reader(seen)), SecureRandom()) }.socketFactory

    /** The server's own certificate first. Sends no data. Throws IOException when there is no handshake. */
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
