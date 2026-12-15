package dev.polyforge.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ServerSocket

/** HostApi against FakeHost (AH §3): request shapes, Set-Cookie, and every code the shell branches on. */
class HostApiTest {
    private fun <T> ok(r: HostApi.Result<T>): T = (r as? HostApi.Result.Ok)?.value ?: throw AssertionError("expected Ok, got $r: ${(r as HostApi.Result.Err).failure.message}")
    private fun err(r: HostApi.Result<*>): HostApi.Failure = (r as? HostApi.Result.Err)?.failure ?: throw AssertionError("expected Err, got $r")

    @Test fun aDirectHostsTlsRefusalNamesWhereToAddThePhone() {
        val m = HostApi.Failure.Tls("https://203.0.113.10:8443").message
        assertTrue(m, m.contains("「设置 › 主机 › 对外访问 › 手机」点「添加手机」"))
        assertEquals("主机的 HTTPS 证书无法验证，已拒绝连接。", HostApi.Failure.Tls("https://pf.tail1.ts.net").message)
    }

    @Test fun theManualScreenSaysWhereTheHostKeyShows() {
        // The host's settings: no 常规 group, the key is on 主机 › 此主机 (UI-COPY).
        assertEquals("主机密钥在电脑上主机页「设置 › 主机 › 此主机」里。也可以改用扫码，更省事。", HOST_KEY_WHERE)
    }

    @Test fun claimThenLoginAsTheContractSays() = FakeHost().use { h ->
        val api = HostApi(h.origin)
        assertFalse(ok(api.probe()).authenticated)
        val c = ok(api.claim(h.ticket(), "Pixel 7"))
        assertTrue(Regex("^[a-f0-9]{16}$").matches(c.credential.deviceId))
        assertTrue(c.session.setCookie.startsWith("pi_web_session="))
        assertTrue("attributes kept for CookieManager", c.session.setCookie.contains("HttpOnly") && c.session.setCookie.contains("SameSite=Strict"))
        val claim = h.seen.single { it.path == "/api/devices/claim" }
        assertEquals("POST", claim.method)
        assertEquals(setOf("ticket", "name", "platform"), JSONObject(claim.body).keys().asSequence().toSet())
        assertEquals("android", JSONObject(claim.body).getString("platform"))
        assertTrue(claim.headers["content-type"]!!.startsWith("application/json"))
        for (s in h.seen) {
            assertFalse("a native client sends no Origin", s.headers.containsKey("origin"))
            assertFalse(s.headers.keys.any { it.startsWith("sec-fetch") })
        }
        val s1 = ok(api.login(c.credential))
        val s2 = ok(api.login(c.credential))
        assertTrue(s1.cookie != s2.cookie)
        assertEquals("one session per device", 1, h.sessions.values.count { it == c.credential.deviceId })
        assertEquals(setOf("deviceId", "credential"), JSONObject(h.seen.last().body).keys().asSequence().toSet())
    }

    @Test fun ticketOnceOnlyAndBoundToItsOrigin() = FakeHost().use { h ->
        val api = HostApi(h.origin)
        val t = h.ticket()
        ok(api.claim(t, "P"))
        assertTrue(err(api.claim(t, "P")) is HostApi.Failure.PairingInvalid)
        assertTrue(err(api.claim(h.ticket("https://pf.tail1.ts.net"), "P")) is HostApi.Failure.OriginMismatch)
        h.full = true
        assertTrue(err(api.claim(h.ticket(), "P")) is HostApi.Failure.DevicesFull)
    }

    @Test fun removedDeviceIsDeviceInvalid() = FakeHost().use { h ->
        val api = HostApi(h.origin)
        val c = ok(api.claim(h.ticket(), "P"))
        h.revokeAll()
        val f = err(api.login(c.credential))
        assertTrue(f is HostApi.Failure.DeviceInvalid)
        assertEquals("此设备已被主机移除，请重新扫码。", f.message)
    }

    @Test fun hostCaIsKeptOnlyWhenItsHashIsThePin() = FakeHost().use { h ->
        val api = HostApi(h.origin)
        assertTrue("a host without a certificate of its own", err(api.hostCa(PinnedCa.pin(TestPki.serverA.leaf))) is HostApi.Failure.NoHostCa)
        h.caPem = TestPki.pemA
        assertEquals(TestPki.serverA.leaf, ok(api.hostCa(PinnedCa.pin(TestPki.serverA.leaf))))
        assertTrue("another certificate than the QR code's", err(api.hostCa(PinnedCa.pin(TestPki.serverB.leaf))) is HostApi.Failure.CaMismatch)
        h.caPem = "not a certificate"
        assertTrue(err(api.hostCa(PinnedCa.pin(TestPki.serverA.leaf))) is HostApi.Failure.Invalid)
        val asked = h.seen.filter { it.path == "/api/devices/ca" }
        assertTrue(asked.all { it.method == "GET" && !it.headers.containsKey("cookie") })
    }

    @Test fun olderHostHasNoCaRoute() = FakeHost(legacy = true).use { h ->
        assertTrue(err(HostApi(h.origin).hostCa(PinnedCa.pin(TestPki.serverA.leaf))) is HostApi.Failure.NoHostCa)
    }

    @Test fun rateLimitCarriesRetryAfter() = FakeHost().use { h ->
        val api = HostApi(h.origin)
        repeat(8) { assertTrue(err(api.claim("x".repeat(43), "P")) is HostApi.Failure.PairingInvalid) }
        val f = err(api.claim(h.ticket(), "P"))
        assertTrue(f is HostApi.Failure.RateLimited)
        assertEquals(42, (f as HostApi.Failure.RateLimited).retryAfterSec)
        assertTrue(f.message.contains("42 秒"))
    }

    @Test fun olderHostIsTooOldNotRevoked() = FakeHost(legacy = true).use { h ->
        val api = HostApi(h.origin)
        assertTrue(err(api.claim("t".repeat(43), "P")) is HostApi.Failure.TooOld)
        assertTrue("a dev.25 401 must not delete the credential", err(api.login(DeviceCredential("0123456789abcdef", "c".repeat(43)))) is HostApi.Failure.TooOld)
    }

    @Test fun manualPathSignsInPairsAndSignsOut() = FakeHost().use { h ->
        val api = HostApi(h.origin)
        assertTrue(err(api.signIn("wrong")) is HostApi.Failure.WrongKey)
        val s = ok(api.signIn("host-key"))
        val p = ok(api.pairing(s))
        assertEquals(h.origin, p.origin)
        val link = Origins.pairingLink(p.url)!!
        val c = ok(api.claim(link.ticket, "P"))
        assertTrue(err(api.pairing(c.session)) is HostApi.Failure.NeedsHostKey)
        api.signOut(s)
        assertEquals("the key session ends", 1, h.sessions.size)
        assertTrue(api.removeSelf(c.credential.deviceId, c.session))
        assertTrue(h.devices.isEmpty())
    }

    @Test fun unreachableAndNotPolyforge() {
        val port = ServerSocket(0).use { it.localPort }
        assertTrue(err(HostApi("http://127.0.0.1:$port").probe()) is HostApi.Failure.Unreachable)
        val s = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        s.createContext("/") { ex -> val b = "<html>router</html>".toByteArray(); ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) } }
        s.start()
        try {
            val api = HostApi("http://127.0.0.1:${s.address.port}")
            assertTrue(err(api.probe()) is HostApi.Failure.NotPolyforge)
            assertTrue(err(api.claim("t".repeat(43), "P")) is HostApi.Failure.NotPolyforge)
        } finally { s.stop(0) }
    }

    @Test fun refusalWordedByTheHostIsShown() {
        val s = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        s.createContext("/") { ex ->
            val b = JSONObject().put("error", "此 Tailscale 账号不能访问这台主机。").put("outcome", "refused").toString().toByteArray()
            ex.sendResponseHeaders(403, b.size.toLong()); ex.responseBody.use { it.write(b) }
        }
        s.start()
        try {
            val f = err(HostApi("http://127.0.0.1:${s.address.port}").probe())
            assertTrue(f is HostApi.Failure.Refused)
            assertEquals("此 Tailscale 账号不能访问这台主机。", f.message)
        } finally { s.stop(0) }
    }

    @Test fun alertsReadWithTheSessionCookie() = FakeHost().use { h ->
        val api = HostApi(h.origin)
        val c = ok(api.claim(h.ticket(), "Pixel 7"))
        h.alerts = JSONObject("""{"cells":[{"profile":"team","alerts":[]}]}""")
        assertEquals(listOf("team"), ok(api.alerts(c.session.cookie)).map { it.profile })
        val read = h.seen.last()
        assertEquals("GET /api/alerts", "${read.method} ${read.path}")
        assertTrue(read.headers["cookie"]!!.startsWith("pi_web_session="))
        assertTrue("an ended login", err(api.alerts("pi_web_session=stale")) is HostApi.Failure.LoggedOut)
        h.alerts = null
        assertTrue("a host before alerts", err(api.alerts(c.session.cookie)) is HostApi.Failure.NoAlerts)
        h.alerts = JSONObject("""{"rows":[]}""")
        assertTrue(err(api.alerts(c.session.cookie)) is HostApi.Failure.Invalid)
    }
}
