package dev.polyforge.android

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class DeviceAuthTest {
    @get:Rule val tmp = TemporaryFolder()

    private class Env(dir: File) {
        val hosts = HostStore(File(dir, "hosts.json"))
        val creds = CredentialStore(dir, SoftwareBox(), "p")
        val jar = RecordingJar()
        val auth = DeviceAuth(hosts, creds, jar, "Pixel 7", io = Dispatchers.IO, now = { 1000 })
    }

    private fun paired(r: DeviceAuth.Paired) = (r as? DeviceAuth.Paired.Ok)?.host ?: throw AssertionError("pair failed: ${(r as DeviceAuth.Paired.Failed).failure.message}")

    @Test fun pairStoresCredentialAndCookie() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertEquals(h.origin, host.origin)
            assertEquals(host.deviceId, e.creds.load(host.id)!!.deviceId)
            assertEquals("the claim's cookie is the page's first", listOf("put ${h.origin}"), e.jar.events.map { it.substringBeforeLast(' ') })
            assertTrue(e.auth.login(host.id) is DeviceAuth.Outcome.Ok)
            // A second scan of the same host replaces the device, keeps the entry.
            val again = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertEquals(host.id, again.id)
            assertEquals(1, e.hosts.all().size)
        }
    }

    @Test fun pinnedPairingReadsTheCaFirstAndKeepsItOnlyWhenTheHashMatches() = runBlocking {
        FakeHost().use { h ->
            h.caPem = TestPki.caPemA
            val trust = mutableListOf<java.security.cert.X509Certificate?>()
            val dir = tmp.newFolder()
            val hosts = HostStore(File(dir, "hosts.json"))
            val auth = DeviceAuth(hosts, CredentialStore(dir, SoftwareBox(), "p"), RecordingJar(), "Pixel 7",
                api = { o, ca -> trust += ca; HostApi(o) }, io = Dispatchers.IO, now = { 1000 })
            val host = paired(auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket(), pin = PinnedCa.pin(TestPki.caA)))!!))
            assertEquals(TestPki.caA, HostStore(File(dir, "hosts.json")).get(host.id)!!.pinnedCa)
            val paths = h.seen.map { it.path }
            assertTrue("the CA is read before the ticket leaves the phone", paths.indexOf("/api/devices/ca") < paths.indexOf("/api/devices/claim"))
            assertEquals("probe and claim trust the pinned CA", listOf(TestPki.caA), trust.distinct())
            trust.clear()
            assertTrue(auth.login(host.id) is DeviceAuth.Outcome.Ok)
            assertEquals("a device login trusts it too", listOf(TestPki.caA), trust)
        }
    }

    @Test fun aPinThatIsNotTheHostsCaStopsBeforeTheTicketIsSent() = runBlocking {
        FakeHost().use { h ->
            h.caPem = TestPki.caPemA
            val e = Env(tmp.newFolder())
            val r = e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket(), pin = PinnedCa.pin(TestPki.caB)))!!)
            assertTrue((r as DeviceAuth.Paired.Failed).failure is HostApi.Failure.CaMismatch)
            assertTrue("no claim", h.seen.none { it.path == "/api/devices/claim" })
            assertTrue(e.hosts.all().isEmpty())
            h.caPem = null
            val r2 = e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket(), pin = PinnedCa.pin(TestPki.caA)))!!)
            assertTrue("a host that hands out no CA", (r2 as DeviceAuth.Paired.Failed).failure is HostApi.Failure.NoHostCa)
            assertTrue(h.seen.none { it.path == "/api/devices/claim" })
        }
    }

    @Test fun aLinkWithoutPinStoresNoCa() = runBlocking {
        FakeHost().use { h ->
            h.caPem = TestPki.caPemA
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertNull(host.ca)
            assertTrue("no CA read without a pin", h.seen.none { it.path == "/api/devices/ca" })
        }
    }

    @Test fun usedTicketIsReportedAndNothingStored() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val link = Origins.pairingLink(h.pairingUrl(h.ticket()))!!
            paired(e.auth.pair(link))
            val e2 = Env(tmp.newFolder())
            val r = e2.auth.pair(link)
            assertTrue((r as DeviceAuth.Paired.Failed).failure is HostApi.Failure.PairingInvalid)
            assertTrue(e2.hosts.all().isEmpty())
        }
    }

    @Test fun deviceLoginsNeverOverlap() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            h.loginDelayMs = 150
            val results = (1..4).map { async(Dispatchers.Default) { e.auth.login(host.id) } }.awaitAll()
            assertTrue(results.all { it is DeviceAuth.Outcome.Ok })
            assertEquals("AH §3.7.3: one device login at a time", 1, h.maxInFlight)
            assertEquals(1, h.sessions.values.count { it == host.deviceId })
        }
    }

    @Test fun revokedDeviceLosesCredentialAndCookie() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            h.revokeAll()
            val o = e.auth.login(host.id)
            assertTrue(o is DeviceAuth.Outcome.Revoked)
            assertEquals("此设备已被主机移除，请重新扫码。", (o as DeviceAuth.Outcome.Revoked).message)
            assertNull(e.creds.load(host.id))
            assertFalse(e.creds.exists(host.id))
            assertTrue(e.hosts.get(host.id)!!.revoked)
            assertEquals("clear ${h.origin}", e.jar.events.last())
            val n = h.seen.size
            assertTrue("a revoked host is not asked again", e.auth.login(host.id) is DeviceAuth.Outcome.Revoked)
            assertEquals(n, h.seen.size)
            // A new scan brings it back.
            val back = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertFalse(back.revoked)
            assertTrue(e.auth.login(host.id) is DeviceAuth.Outcome.Ok)
        }
    }

    @Test fun offlineAndRateLimitKeepTheCredential() = runBlocking {
        val e = Env(tmp.newFolder())
        val h = FakeHost()
        val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
        h.failures = 8
        val limited = e.auth.login(host.id)
        assertTrue((limited as DeviceAuth.Outcome.Failed).failure is HostApi.Failure.RateLimited)
        h.close()
        val offline = e.auth.login(host.id)
        assertTrue((offline as DeviceAuth.Outcome.Failed).failure is HostApi.Failure.Unreachable)
        assertTrue(e.creds.exists(host.id))
        assertFalse(e.hosts.get(host.id)!!.revoked)
    }

    @Test fun manualEntryDropsTheKeySession() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val wrong = e.auth.pairWithKey(h.origin, "nope")
            assertTrue((wrong as DeviceAuth.Paired.Failed).failure is HostApi.Failure.WrongKey)
            val host = paired(e.auth.pairWithKey(h.origin, "host-key"))
            assertEquals(h.origin, host.origin)
            assertEquals("only the device session is left", listOf(host.deviceId), h.sessions.values.toList())
            assertTrue(h.seen.any { it.method == "DELETE" && it.path == "/api/web-auth" })
            assertFalse(e.hosts.all().toString().contains("host-key"))
        }
    }

    @Test fun removeTellsTheHostThenForgets() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertTrue(e.auth.remove(host.id))
            assertTrue(h.devices.isEmpty())
            assertTrue(e.hosts.all().isEmpty())
            assertFalse(e.creds.exists(host.id))
            assertEquals("clear ${h.origin}", e.jar.events.last())
        }
        // An unreachable host: removed from the phone anyway, reported as not told.
        val e = Env(tmp.newFolder())
        val h = FakeHost()
        val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
        h.close()
        assertFalse(e.auth.remove(host.id))
        assertTrue(e.hosts.all().isEmpty())
    }
}
