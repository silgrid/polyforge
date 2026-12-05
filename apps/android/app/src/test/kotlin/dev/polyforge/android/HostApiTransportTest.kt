package dev.polyforge.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * HostApi over the embedded node (S9): TsTransport hands each request to Tsbridge.fetch as (method, URL, headers JSON,
 * body) and turns its JSON reply or failure kind into what HostApi branches on (tsbridge/fetch.go; Go test
 * TestFetchThroughNode covers the other side).
 */
class HostApiTransportTest {
    data class Call(val method: String, val url: String, val headers: JSONObject, val body: String?)

    private class FakeFetch(val reply: (Call) -> JSONObject) {
        val calls = mutableListOf<Call>()
        val transport = TsTransport { m, u, h, b, _ -> Call(m, u, JSONObject(h), b?.decodeToString()).also { calls += it }.let { reply(it).toString() } }
    }

    private fun ok(status: Int, body: JSONObject, vararg headers: Pair<String, String>) = JSONObject().put("status", status).put("body", body.toString())
        .put("headers", JSONObject().apply { headers.forEach { (k, v) -> put(k, JSONArray().put(v)) } })

    private val origin = "https://polyforge.tail0000.ts.net"

    @Test fun requestsGoThroughFetchAndRepliesComeBack() {
        val f = FakeFetch { c ->
            when {
                c.url.endsWith("/api/web-auth") -> ok(200, JSONObject().put("enabled", true).put("authenticated", false))
                else -> ok(200, JSONObject().put("expiresAt", 1), "set-cookie" to "pi_web_session=abc; HttpOnly; SameSite=Strict; Secure; Path=/")
            }
        }
        val api = HostApi(origin, f.transport)
        assertTrue(api.probe() is HostApi.Result.Ok)
        val s = (api.login(DeviceCredential("0123456789abcdef", "x".repeat(43))) as HostApi.Result.Ok).value
        assertEquals("pi_web_session=abc", s.cookie)
        assertTrue("attributes kept for CookieManager", s.setCookie.contains("Secure"))
        val (probe, login) = f.calls
        assertEquals("GET" to "$origin/api/web-auth", probe.method to probe.url)
        assertEquals(null, probe.body)
        assertEquals("POST" to "$origin/api/devices/login", login.method to login.url)
        assertEquals("application/json", login.headers.getString("Content-Type"))
        assertEquals(setOf("deviceId", "credential"), JSONObject(login.body!!).keys().asSequence().toSet())
        assertTrue("no Origin from a native client", !login.headers.has("Origin"))
    }

    @Test fun failureKindsMapToWhatTheShellShows() {
        for ((kind, check) in listOf<Pair<String, (HostApi.Failure) -> Boolean>>(
            "tls" to { it is HostApi.Failure.Tls },
            "timeout" to { it is HostApi.Failure.Unreachable && it.message.contains("超时") },
            "unreachable" to { it is HostApi.Failure.Unreachable },
            "refused" to { it is HostApi.Failure.Unreachable },
            "too-large" to { it is HostApi.Failure.Unreachable },
        )) {
            val f = FakeFetch { JSONObject().put("kind", kind).put("error", "go says $kind") }
            val r = HostApi(origin, f.transport).probe()
            val fl = (r as HostApi.Result.Err).failure
            assertTrue("$kind → ${fl.javaClass.simpleName}", check(fl))
            // ANDSTATUS: the node's own error stays with the failure for 「复制诊断」 (the shown sentence is unchanged).
            if (fl is HostApi.Failure.Unreachable && kind != "too-large") assertTrue(fl.cause, fl.cause.contains("go says $kind"))
            val l = HostApi(origin, f.transport).login(DeviceCredential("0123456789abcdef", "x".repeat(43)))
            assertTrue("$kind: the credential is kept (no device-invalid)", (l as HostApi.Result.Err).failure !is HostApi.Failure.DeviceInvalid)
        }
    }

    @Test fun theHostsD2RefusalStaysARefusalWithItsText() {
        val d2 = "对外访问只放行此主机登录的 Tailscale 账号。"
        val f = FakeFetch { ok(403, JSONObject().put("error", d2)) }
        val fl = (HostApi(origin, f.transport).probe() as HostApi.Result.Err).failure
        assertTrue(fl is HostApi.Failure.Refused)
        assertEquals(d2, fl.message)
    }

    /** AND4: 503 remote-reconnecting (host switching versions, tailscaled restarting) is retryable, a 403 stays D2. */
    @Test fun reconnectingHostIsRetryableAndA403StaysARefusal() {
        val body = JSONObject().put("error", "主机正在重新连接 Tailscale，请稍后重试。").put("code", "remote-reconnecting")
        var status = 503
        val f = FakeFetch { if (status == 503) ok(503, body, "retry-after" to "2") else ok(403, JSONObject().put("error", "对外访问只放行此主机登录的 Tailscale 账号。")) }
        val api = HostApi(origin, f.transport)
        val cred = DeviceCredential("0123456789abcdef", "x".repeat(43))
        for (r in listOf(api.probe(), api.login(cred))) {
            val e = (r as HostApi.Result.Err).failure
            assertTrue(e.javaClass.simpleName, e is HostApi.Failure.Reconnecting)
            assertEquals(2, (e as HostApi.Failure.Reconnecting).retryAfterSec)
        }
        status = 403
        val e = (api.login(cred) as HostApi.Result.Err).failure
        assertTrue(e is HostApi.Failure.Refused)
        assertTrue(Tailnet.d2Hint(e.message, "owner").contains("当前登录的账号是 owner"))
    }

    /** A 503 without Retry-After or the code (the station shutting down) is a plain server error. */
    @Test fun plain503IsAServerError() {
        val f = FakeFetch { ok(503, JSONObject().put("error", "主机正在关闭。")) }
        val e = (HostApi(origin, f.transport).probe() as HostApi.Result.Err).failure
        assertTrue(e is HostApi.Failure.Server)
    }
}
