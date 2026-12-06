package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The page's host switcher (owner 12-05 「乙」): the list it sees, what a switch does first, a failed switch's reason. */
class HostSwitchTest {
    private fun host(id: String, name: String, origin: String, revoked: Boolean = false) =
        Host(id, name, origin, "d$id", "phone", addedAt = 1, revoked = revoked)

    private val a = host("aaaaaaaaaaaaaaaa", "家里", "http://192.168.1.5:30190")
    private val b = host("bbbbbbbbbbbbbbbb", "pf.tail1.ts.net", "https://pf.tail1.ts.net")
    private val c = host("cccccccccccccccc", "公司", "http://10.0.0.7:30190")
    private val d = host("dddddddddddddddd", "旧主机", "http://10.0.0.8:30190", revoked = true)
    private val e = host("eeeeeeeeeeeeeeee", "实验", "http://10.0.0.9:30190")

    @Test fun theListIsTheAppsHostsWithTheirLastLook() {
        val status = mapOf(b.id to HostStatus.Offline("连不上主机（超时）。"), c.id to HostStatus.Refused("主机拒绝了这个请求。"),
            d.id to HostStatus.Online, e.id to HostStatus.Checking)
        val list = HostSwitch.list(listOf(a, b, c, d, e), status, current = a.id)
        assertEquals(5, list.length())
        val rows = (0 until list.length()).map { list.getJSONObject(it) }
        assertEquals("the host list's order", listOf(a.id, b.id, c.id, d.id, e.id), rows.map { it.getString("id") })
        assertEquals(listOf("家里", "http://192.168.1.5:30190", true), listOf(rows[0].getString("name"), rows[0].getString("origin"), rows[0].getBoolean("current")))
        assertEquals("the page's own host, not probed yet, is online (its page loaded)", "online", rows[0].getString("status"))
        assertEquals(listOf("offline", "refused", "revoked", "checking"), rows.drop(1).map { it.getString("status") })
        assertEquals("连不上主机（超时）。", rows[1].getString("detail"))
        assertEquals("主机拒绝了这个请求。", rows[2].getString("detail"))
        assertFalse("revoked wins over an old probe", rows[3].has("detail"))
        assertFalse(rows.drop(1).any { it.getBoolean("current") })
        assertEquals("nothing known yet", "unchecked", HostSwitch.list(listOf(c), emptyMap(), a.id).getJSONObject(0).getString("status"))
        assertEquals(0, HostSwitch.list(emptyList(), status, null).length())
    }

    @Test fun switchingToTheCurrentHostDoesNothingAndUnknownOrRevokedOnesAreRefused() {
        val hosts = listOf(a, b, d)
        assertEquals(HostSwitch.Plan.Current, HostSwitch.plan(a.id, hosts, current = a.id))
        assertEquals(HostSwitch.Plan.Login(b), HostSwitch.plan(b.id, hosts, current = a.id))
        assertEquals("no page yet: any saved host is a login", HostSwitch.Plan.Login(a), HostSwitch.plan(a.id, hosts, current = null))
        val gone = HostSwitch.plan("ffffffffffffffff", hosts, a.id) as HostSwitch.Plan.Refuse
        assertEquals("not-found" to HostSwitch.NOT_FOUND, gone.code to gone.message)
        val revoked = HostSwitch.plan(d.id, hosts, a.id) as HostSwitch.Plan.Refuse
        assertEquals("revoked" to "此设备已被主机移除，请重新扫码。", revoked.code to revoked.message)
        val json = revoked.json()
        assertEquals(listOf(false, "revoked"), listOf(json.getBoolean("ok"), json.getString("code")))
        assertTrue(HostSwitch.ok().getBoolean("ok"))
    }

    /** B21 (#307): a host whose own login is still in the WebView (DeviceAuth.holds) is shown without another login. */
    @Test fun aHostThatStillHoldsItsLoginIsShownWithoutOne() {
        val hosts = listOf(a, c, d)
        assertEquals(HostSwitch.Plan.Show(c), HostSwitch.plan(c.id, hosts, current = a.id) { it == c })
        assertEquals(HostSwitch.Plan.Login(c), HostSwitch.plan(c.id, hosts, current = a.id) { it == a })
        assertEquals(HostSwitch.Plan.Current, HostSwitch.plan(a.id, hosts, current = a.id) { true })
        assertTrue("revoked stays refused", HostSwitch.plan(d.id, hosts, current = a.id) { true } is HostSwitch.Plan.Refuse)
    }

    @Test fun aFailedLoginSaysWhy() {
        assertEquals("unreachable", HostSwitch.code(HostApi.Failure.Unreachable("连接被拒绝")))
        assertEquals("unreachable", HostSwitch.code(HostApi.Failure.Reconnecting(5, "")))
        assertEquals("refused", HostSwitch.code(HostApi.Failure.Refused("Tailscale 账号不对")))
        assertEquals("failed", HostSwitch.code(HostApi.Failure.Tls("https://203.0.113.10:8443")))
        assertEquals("failed", HostSwitch.code(HostApi.Failure.PinnedTls(PinnedCa.Verdict.OTHER_CA)))
        assertEquals("failed", HostSwitch.code(HostApi.Failure.RateLimited(30)))
        assertEquals("failed", HostSwitch.code(HostApi.Failure.TooOld()))
    }

    /** End to end against a host that is not there: DeviceAuth's failure maps to 'unreachable' and the credential stays. */
    @Test fun aHostThatDoesNotAnswerIsUnreachable() {
        val f = HostApi("http://127.0.0.1:9", transport = { _, _, _, _, _ -> throw java.net.ConnectException("refused") }).login(DeviceCredential("d", "c".repeat(43)))
        val failure = (f as HostApi.Result.Err).failure
        assertEquals("unreachable", HostSwitch.code(failure))
        assertTrue(failure.message.startsWith("连不上主机"))
    }
}
