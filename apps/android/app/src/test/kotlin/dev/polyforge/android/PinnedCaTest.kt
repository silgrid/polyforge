package dev.polyforge.android

import com.sun.net.httpserver.HttpsConfigurator
import com.sun.net.httpserver.HttpsServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetSocketAddress
import java.net.URL
import java.security.KeyStore
import java.util.Date
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory

/**
 * The pinned certificate (#580): the host's own self-signed certificate against the one its QR code pinned, the
 * native client's TLS for that host, and reading the chain a server sends (a WebView's SslError can lack it).
 */
class PinnedCaTest {
    private val a = TestPki.serverA
    private val now = Date()

    @Test(timeout = 60_000) fun thePinnedCertificateAloneIsTrusted() {
        assertEquals(PinnedCa.Verdict.TRUSTED, PinnedCa.verify(a.leaf, a.leaf, now))
        assertEquals("the host's certificate after a rotate", PinnedCa.Verdict.OTHER_CERT,
            PinnedCa.verify(TestPki.serverB.leaf, a.leaf, now))
        assertEquals("another host's pin", PinnedCa.Verdict.OTHER_CERT, PinnedCa.verify(a.leaf, TestPki.serverB.leaf, now))
        val day = 86_400_000L
        assertEquals("expired (the phone's clock past it)", PinnedCa.Verdict.EXPIRED, PinnedCa.verify(a.leaf, a.leaf, Date(a.leaf.notAfter.time + day)))
        assertEquals("not yet valid (the phone's clock behind)", PinnedCa.Verdict.EXPIRED, PinnedCa.verify(a.leaf, a.leaf, Date(a.leaf.notBefore.time - day)))
    }

    @Test(timeout = 60_000) fun parsePinAndDisplay() {
        val cert = PinnedCa.parse(TestPki.pemA)!!
        assertEquals(a.leaf, cert)
        assertEquals("a self-signed leaf is what is pinned, not a CA", a.leaf, PinnedCa.parse(PinnedCa.pem(a.leaf)))
        assertEquals(cert, PinnedCa.parse(PinnedCa.pem(cert)))
        val pin = PinnedCa.pin(cert)
        assertTrue(Regex("^[A-Za-z0-9_-]{43}$").matches(pin))
        assertEquals(PinnedCa.display(cert), PinnedCa.displayPin(pin))
        assertTrue(Regex("^([0-9A-F]{2}:){31}[0-9A-F]{2}$").matches(PinnedCa.display(cert)))
        assertNull("two certificates", PinnedCa.parse(TestPki.pemA + TestPki.pemB))
        assertNull("text around it", PinnedCa.parse("x\n" + TestPki.pemA))
        assertNull(PinnedCa.parse("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"))
        assertNull(PinnedCa.parse(null))
        assertNull(PinnedCa.displayPin("short"))
    }

    @Test(timeout = 60_000) fun nativeClientTrustsOnlyThePinnedCertificateAndReadChainSeesWhatTheServerSends() {
        serve(a).use { s ->
            val url = URL("https://127.0.0.1:${s.port}/x")
            assertEquals(200, get(url, PinnedCa.socketFactory(a.leaf)))
            try { get(url, PinnedCa.socketFactory(TestPki.serverB.leaf)); fail("another certificate must refuse") } catch (_: SSLException) {}
            try { get(url, null); fail("the system roots must refuse") } catch (_: SSLException) {}
            val served = PinnedCa.readChain("127.0.0.1", s.port)
            assertEquals(a.chain, served)
            assertEquals(PinnedCa.Verdict.TRUSTED, PinnedCa.verify(served[0], a.leaf))
        }
    }

    /** 已定 10: the certificate's hash is the whole decision — its names are never asked (a readdress keeps it). */
    @Test(timeout = 60_000) fun theNamesInTheCertificateAreNeverAsked() {
        serve(TestPki.serverB).use { s -> // its SAN names 192.0.2.7; the server is reached at 127.0.0.1
            assertEquals(200, get(URL("https://127.0.0.1:${s.port}/x"), PinnedCa.socketFactory(TestPki.serverB.leaf), ignoreNames = true))
        }
    }

    @Test(timeout = 60_000) fun refusalSentencesNameAWayThatWorks() {
        for (v in PinnedCa.Verdict.entries.filter { it != PinnedCa.Verdict.TRUSTED }) {
            val m = PinnedCa.message(v)
            assertNotNull(m)
            assertTrue("$v: $m", m.contains("重新生成二维码"))
        }
    }

    private class Served(val server: HttpsServer) : AutoCloseable {
        val port get() = server.address.port
        override fun close() = server.stop(0)
    }

    private fun serve(id: TestPki.Server): Served {
        val ks = KeyStore.getInstance("PKCS12").apply { load(null, null); setKeyEntry("s", id.key, CharArray(0), id.chain.toTypedArray()) }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, CharArray(0)) }
        val ctx = SSLContext.getInstance("TLS").apply { init(kmf.keyManagers, null, null) }
        val server = HttpsServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.httpsConfigurator = HttpsConfigurator(ctx)
        server.createContext("/") { ex -> ex.sendResponseHeaders(200, -1); ex.close() }
        server.start()
        return Served(server)
    }

    /** `ignoreNames`: the pinned host's connection skips the host name check, as HttpUrlTransport does (the hash decides). */
    private fun get(url: URL, factory: SSLSocketFactory?, ignoreNames: Boolean = false): Int {
        val c = url.openConnection(java.net.Proxy.NO_PROXY) as HttpsURLConnection
        if (factory != null) c.sslSocketFactory = factory
        if (ignoreNames) c.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, _ -> true }
        c.connectTimeout = 5_000; c.readTimeout = 5_000
        return try { c.responseCode } finally { c.disconnect() }
    }
}
