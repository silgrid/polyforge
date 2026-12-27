package dev.polyforge.android

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CountDownLatch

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
            val port = h.origin.substringAfterLast(':')
            assertEquals("the claim's cookie is the page's first, under both names at an origin with a port",
                listOf("put ${h.origin} pi_web_session", "put ${h.origin} pi_web_session_$port"), e.jar.events.map { it.substringBefore('=') })
            assertEquals("one login, one value", 1, e.jar.events.map { it.substringAfter('=') }.distinct().size)
            assertTrue(e.auth.login(host.id) is DeviceAuth.Outcome.Ok)
            // A second scan of the same host replaces the device, keeps the entry.
            val again = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertEquals(host.id, again.id)
            assertEquals(1, e.hosts.all().size)
        }
    }

    @Test fun aHostPairedAgainKeepsTheNameItWasGiven() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertEquals("its address until it is given one", Origins.displayName(h.origin), host.name)
            e.hosts.update(host.id) { it.copy(name = "办公室") }
            assertEquals("办公室", paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!)).name)
            assertEquals("办公室", e.hosts.get(host.id)!!.name)
        }
    }

    @Test fun pinnedPairingReadsTheCertificateFirstAndKeepsItOnlyWhenThePinMatches() = runBlocking {
        FakeHost().use { h ->
            h.caPem = TestPki.pemA
            val trust = mutableListOf<java.security.cert.X509Certificate?>()
            val dir = tmp.newFolder()
            val hosts = HostStore(File(dir, "hosts.json"))
            val auth = DeviceAuth(hosts, CredentialStore(dir, SoftwareBox(), "p"), RecordingJar(), "Pixel 7",
                api = { o, ca -> trust += ca; HostApi(o) }, io = Dispatchers.IO, now = { 1000 })
            val host = paired(auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket(), pin = PinnedCa.pin(TestPki.serverA.leaf)))!!))
            assertEquals(TestPki.serverA.leaf, HostStore(File(dir, "hosts.json")).get(host.id)!!.pinnedCa)
            val paths = h.seen.map { it.path }
            assertTrue("the certificate is read before the ticket leaves the phone", paths.indexOf("/api/devices/ca") < paths.indexOf("/api/devices/claim"))
            assertEquals("probe and claim trust the pinned certificate", listOf(TestPki.serverA.leaf), trust.distinct())
            trust.clear()
            assertTrue(auth.login(host.id) is DeviceAuth.Outcome.Ok)
            assertEquals("a device login trusts it too", listOf(TestPki.serverA.leaf), trust)
        }
    }

    @Test fun aPinThatIsNotTheHostsCertificateStopsBeforeTheTicketIsSent() = runBlocking {
        FakeHost().use { h ->
            h.caPem = TestPki.pemA
            val e = Env(tmp.newFolder())
            val r = e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket(), pin = PinnedCa.pin(TestPki.serverB.leaf)))!!)
            assertTrue((r as DeviceAuth.Paired.Failed).failure is HostApi.Failure.CaMismatch)
            assertTrue("no claim", h.seen.none { it.path == "/api/devices/claim" })
            assertTrue(e.hosts.all().isEmpty())
            h.caPem = null
            val r2 = e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket(), pin = PinnedCa.pin(TestPki.serverA.leaf)))!!)
            assertTrue("a host that hands out no certificate", (r2 as DeviceAuth.Paired.Failed).failure is HostApi.Failure.NoHostCa)
            assertTrue(h.seen.none { it.path == "/api/devices/claim" })
        }
    }

    @Test fun aLinkWithoutPinStoresNoCertificate() = runBlocking {
        FakeHost().use { h ->
            h.caPem = TestPki.pemA
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            assertNull(host.ca)
            assertTrue("no certificate read without a pin", h.seen.none { it.path == "/api/devices/ca" })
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

    @Test fun aSlowHostDoesNotHoldUpAnotherHostsLogin() = runBlocking {
        FakeHost().use { ha -> FakeHost(name = "localhost").use { hb ->
            val e = Env(tmp.newFolder())
            val a = paired(e.auth.pair(Origins.pairingLink(ha.pairingUrl(ha.ticket()))!!))
            val b = paired(e.auth.pair(Origins.pairingLink(hb.pairingUrl(hb.ticket()))!!))
            val gate = CountDownLatch(1)
            ha.loginGate = gate
            val slow = async(Dispatchers.Default) { e.auth.login(a.id) }
            try {
                while (ha.inFlight.get() == 0) delay(10)
                assertTrue(e.auth.login(b.id) is DeviceAuth.Outcome.Ok)
                assertTrue("b is logged in while a's login still waits for its host", slow.isActive)
            } finally { gate.countDown() }
            assertTrue(slow.await() is DeviceAuth.Outcome.Ok)
        } }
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

    /**
     * Two hosts at one address on two ports (MULTIHOST). Each login keeps its cookie under
     * pi_web_session_<port> too, the name the host reads first (auth.ts reads it), so another host's login at the
     * same address cannot take it: switching back finds the host's own login (holds) and needs none.
     */
    @Test fun twoHostsAtOneAddressEachHoldTheirOwnLogin() = runBlocking {
        FakeHost().use { ha -> FakeHost().use { hb ->
            var now = 1_000_000L
            val dir = tmp.newFolder()
            val jar = RecordingJar()
            val auth = DeviceAuth(HostStore(File(dir, "hosts.json")), CredentialStore(dir, SoftwareBox(), "p"), jar, "Pixel 7",
                io = Dispatchers.IO, now = { now })
            val a = paired(auth.pair(Origins.pairingLink(ha.pairingUrl(ha.ticket()))!!))
            val b = paired(auth.pair(Origins.pairingLink(hb.pairingUrl(hb.ticket()))!!))
            assertTrue("b's login overwrote pi_web_session only: a's own cookie is still there", auth.holds(a))
            assertTrue(auth.holds(b))
            jar.events.clear()
            assertTrue(auth.login(a.id) is DeviceAuth.Outcome.Ok)
            assertEquals(listOf("put ${ha.origin} pi_web_session", "put ${ha.origin} pi_web_session_${ha.origin.substringAfterLast(':')}"),
                jar.events.map { it.substringBefore('=') })
            now += 43_200_000L - 5 * 60_000L // the login's Max-Age=43200 is nearly over
            assertFalse("a login about to end is not relied on", auth.holds(a))
            assertTrue(auth.holds(b) == false)
            assertTrue(auth.login(a.id) is DeviceAuth.Outcome.Ok)
            assertTrue(auth.holds(a))
            auth.forget(a.id)
            assertFalse("forget: the next open logs in again", auth.holds(a))
            assertTrue(auth.login(b.id) is DeviceAuth.Outcome.Ok)
            hb.revokeAll()
            assertTrue(auth.login(b.id) is DeviceAuth.Outcome.Revoked)
            assertFalse("a revoked host holds nothing", auth.holds(b))
            assertTrue(auth.login(a.id) is DeviceAuth.Outcome.Ok)
            assertTrue(auth.remove(a.id))
            assertFalse(auth.holds(a))
        } }
    }

    /**
     * Revoking or removing a host clears the cookies at its address, the host name's pi_web_session too: a host without
     * a port at that name (whose place that is) does not hold its login there anymore, its next open logs in.
     */
    @Test fun clearingAHostsCookiesEndsWhatTheyHeldForAnotherHostAtTheName() = runBlocking {
        FakeHost().use { h ->
            val dir = tmp.newFolder()
            val auth = DeviceAuth(HostStore(File(dir, "hosts.json")), CredentialStore(dir, SoftwareBox(), "p"), RecordingJar(), "Pixel 7",
                io = Dispatchers.IO, now = { 0 })
            val b = paired(auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            val name = java.net.URI(b.origin).host
            val a = Host("aaaaaaaaaaaaaaaa", "plain", "http://$name", "d", "p", addedAt = 1)
            auth.loggedIn(a, "pi_web_session=x; HttpOnly; Path=/; Max-Age=43200")
            assertTrue(auth.holds(a) && auth.holds(b))
            assertTrue(auth.remove(b.id))
            assertFalse("removing b cleared pi_web_session at the name: a's login there is gone", auth.holds(a))
            val c = paired(auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            auth.loggedIn(a, "pi_web_session=y; HttpOnly; Path=/; Max-Age=43200")
            h.revokeAll()
            assertTrue(auth.login(c.id) is DeviceAuth.Outcome.Revoked)
            assertFalse("revoking c cleared it too", auth.holds(a))
        }
    }

    /**
     * Without a port, the cookie's place in the WebView is the host name (cookies ignore ports and schemes): the login of
     * any other host there takes it. With a port, its own name pi_web_session_<port> is the host's alone.
     */
    @Test fun theCookiesPlaceIsTheHostNameOrTheOriginWithAPort() {
        assertEquals(listOf("pi_web_session"), HostApi.cookieNames("https://pf.tail1.ts.net"))
        assertEquals(listOf("pi_web_session", "pi_web_session_30190"), HostApi.cookieNames("http://10.0.0.7:30190"))
        val ts = Host("aaaaaaaaaaaaaaaa", "ts", "https://pf.tail1.ts.net", "d", "p", addedAt = 1)
        val other = Host("bbbbbbbbbbbbbbbb", "lan", "http://pf.tail1.ts.net:8080", "d", "p", addedAt = 1)
        val dir = tmp.newFolder()
        var now = 0L
        val auth = DeviceAuth(HostStore(File(dir, "hosts.json")), CredentialStore(dir, SoftwareBox(), "p"), RecordingJar(), "Pixel 7",
            io = Dispatchers.IO, now = { now })
        auth.loggedIn(ts, "pi_web_session=x; HttpOnly; Path=/; Max-Age=43200")
        assertTrue(auth.holds(ts))
        auth.loggedIn(other, "pi_web_session=y; HttpOnly; Path=/; Max-Age=43200")
        assertFalse("another host at the same name took the plain cookie", auth.holds(ts))
        assertTrue(auth.holds(other))
        auth.loggedIn(ts, "pi_web_session=z; HttpOnly; Path=/")
        assertFalse("no Max-Age: not relied on", auth.holds(ts))
        assertTrue("the port cookie is other's alone", auth.holds(other))
    }

    @Test fun theShellsOwnReadsUseTheLatestLoginAndLogInOnlyWhenItIsGone() = runBlocking {
        FakeHost().use { h ->
            val e = Env(tmp.newFolder())
            val host = paired(e.auth.pair(Origins.pairingLink(h.pairingUrl(h.ticket()))!!))
            h.alerts = org.json.JSONObject("""{"cells":[]}""")
            val logins = { h.seen.count { it.path == "/api/devices/login" } }
            val first = e.auth.cookie(host.id)!!
            assertTrue(first.startsWith("pi_web_session="))
            assertEquals("the pairing's login serves, no new one", 0, logins())
            assertTrue(HostApi(h.origin).alerts(first) is HostApi.Result.Ok)
            val fresh = e.auth.cookie(host.id, fresh = true)!!
            assertEquals("fresh logs in once", 1, logins())
            assertTrue(fresh != first)
            assertEquals("the WebView gets the new login too", 4, e.jar.events.size)
            assertEquals(fresh, e.auth.cookie(host.id))
            h.revokeAll()
            assertNull("a revoked device has none", e.auth.cookie(host.id, fresh = true))
            assertNull(e.auth.cookie("unknown"))
        }
    }
}
