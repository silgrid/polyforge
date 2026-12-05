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

/**
 * The pinned CA (dev.31 HTTPS-PHONE): chain checks against the one CA a host's QR code pinned, the native client's TLS
 * for that host, and reading the chain a server sends (the WebView's SslError gives only the server's own certificate).
 */
class PinnedCaTest {
    private val a = TestPki.serverA
    private val now = Date()

    @Test(timeout = 60_000) fun theHostsOwnCaIsTrustedForItsAddressOnly() {
        assertEquals(PinnedCa.Verdict.TRUSTED, PinnedCa.verify(a.leaf, a.chain, TestPki.caA, "127.0.0.1", now))
        assertEquals("the root sent along changes nothing", PinnedCa.Verdict.TRUSTED,
            PinnedCa.verify(a.leaf, a.chain + TestPki.caA, TestPki.caA, "127.0.0.1", now))
        assertEquals("a DNS name host", PinnedCa.Verdict.TRUSTED,
            PinnedCa.verify(TestPki.serverAName.leaf, TestPki.serverAName.chain, TestPki.caA, "office.example.com", now))
        assertEquals("the same certificate for another address", PinnedCa.Verdict.OTHER_ADDRESS, PinnedCa.verify(a.leaf, a.chain, TestPki.caA, "192.0.2.7", now))
        assertEquals("the same CA's certificate for another address", PinnedCa.Verdict.OTHER_ADDRESS,
            PinnedCa.verify(TestPki.serverAOtherIp.leaf, TestPki.serverAOtherIp.chain, TestPki.caA, "127.0.0.1", now))
        assertEquals("a name host is not an IP SAN", PinnedCa.Verdict.OTHER_ADDRESS,
            PinnedCa.verify(TestPki.serverAName.leaf, TestPki.serverAName.chain, TestPki.caA, "127.0.0.1", now))
    }

    @Test(timeout = 60_000) fun anotherCaOrAMissingIntermediateIsRefused() {
        val b = TestPki.serverB
        assertEquals("the host's CA changed (another Caddy volume)", PinnedCa.Verdict.OTHER_CA, PinnedCa.verify(b.leaf, b.chain, TestPki.caA, "127.0.0.1", now))
        assertEquals("another host's CA pinned", PinnedCa.Verdict.OTHER_CA, PinnedCa.verify(a.leaf, a.chain, TestPki.caB, "127.0.0.1", now))
        assertEquals("no intermediate: nothing chains", PinnedCa.Verdict.OTHER_CA, PinnedCa.verify(a.leaf, listOf(a.leaf), TestPki.caA, "127.0.0.1", now))
        assertEquals("another CA's intermediate cannot carry the leaf", PinnedCa.Verdict.OTHER_CA,
            PinnedCa.verify(a.leaf, listOf(a.leaf, b.intermediate), TestPki.caA, "127.0.0.1", now))
    }

    @Test(timeout = 60_000) fun expiredOrNotYetValidIsRefused() {
        val day = 86_400_000L
        assertEquals("the leaf expired", PinnedCa.Verdict.EXPIRED, PinnedCa.verify(a.leaf, a.chain, TestPki.caA, "127.0.0.1", Date(a.leaf.notAfter.time + day)))
        assertEquals("not yet valid (a phone's clock behind)", PinnedCa.Verdict.EXPIRED,
            PinnedCa.verify(a.leaf, a.chain, TestPki.caA, "127.0.0.1", Date(a.leaf.notBefore.time - day)))
        assertEquals("the CA itself expired", PinnedCa.Verdict.EXPIRED, PinnedCa.verify(a.leaf, a.chain, TestPki.caA, "127.0.0.1", Date(TestPki.caA.notAfter.time + day)))
    }

    @Test(timeout = 60_000) fun parsePinAndDisplay() {
        val ca = PinnedCa.parse(TestPki.caPemA)!!
        assertEquals(TestPki.caA, ca)
        assertEquals(ca, PinnedCa.parse(PinnedCa.pem(ca)))
        val pin = PinnedCa.pin(ca)
        assertTrue(Regex("^[A-Za-z0-9_-]{43}$").matches(pin))
        assertEquals(PinnedCa.display(ca), PinnedCa.displayPin(pin))
        assertTrue(Regex("^([0-9A-F]{2}:){31}[0-9A-F]{2}$").matches(PinnedCa.display(ca)))
        assertNull("a server certificate is no CA", PinnedCa.parse(pemOf(a.leaf)))
        assertNull("two certificates", PinnedCa.parse(TestPki.caPemA + TestPki.caPemB))
        assertNull("text around it", PinnedCa.parse("x\n" + TestPki.caPemA))
        assertNull(PinnedCa.parse("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"))
        assertNull(PinnedCa.parse(null))
        assertNull(PinnedCa.displayPin("short"))
    }

    @Test(timeout = 60_000) fun nativeClientTrustsOnlyThePinnedCaAndReadChainSeesWhatTheServerSends() {
        serve(TestPki.serverA).use { s ->
            val url = URL("https://127.0.0.1:${s.port}/x")
            assertEquals(200, get(url, PinnedCa.socketFactory(TestPki.caA)))
            try { get(url, PinnedCa.socketFactory(TestPki.caB)); fail("another CA must refuse") } catch (_: SSLException) {}
            try { get(url, null); fail("the system roots must refuse") } catch (_: SSLException) {}
            val served = PinnedCa.readChain("127.0.0.1", s.port)
            assertEquals(TestPki.serverA.chain, served)
            assertEquals(PinnedCa.Verdict.TRUSTED, PinnedCa.verify(served[0], served, TestPki.caA, "127.0.0.1"))
        }
        serve(TestPki.serverAOtherIp).use { s ->
            try { get(URL("https://127.0.0.1:${s.port}/x"), PinnedCa.socketFactory(TestPki.caA)); fail("a certificate for another address must refuse") }
            catch (_: SSLException) {}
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

    private fun get(url: URL, factory: javax.net.ssl.SSLSocketFactory?): Int {
        val c = url.openConnection(java.net.Proxy.NO_PROXY) as HttpsURLConnection
        if (factory != null) c.sslSocketFactory = factory
        c.connectTimeout = 5_000; c.readTimeout = 5_000
        return try { c.responseCode } finally { c.disconnect() }
    }

    private fun pemOf(c: java.security.cert.X509Certificate) = PinnedCa.pem(c)

    @Test(timeout = 60_000) fun refusalSentencesNameAWayThatWorks() {
        for (v in PinnedCa.Verdict.entries.filter { it != PinnedCa.Verdict.TRUSTED }) {
            val m = PinnedCa.message(v)
            assertNotNull(m)
            assertTrue("$v: $m", m.contains("重新生成二维码") || m.contains("ts.net"))
        }
    }
}
