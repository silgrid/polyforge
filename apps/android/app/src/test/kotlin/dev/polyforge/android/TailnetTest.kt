package dev.polyforge.android

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** Tailnet (S9): which hosts the embedded node carries, the ProxyController plan, gates, key expiry, D2, node name. */
class TailnetTest {
    private val E = AppSettings.TsMode.EMBEDDED
    private val P = AppSettings.TsMode.PHONE_APP

    @After fun reset() { Origins.tailnetSuffix = null }

    @Test fun embeddedModeCarriesOnlyTailnetHosts() {
        assertTrue(Tailnet.carries(E, "https://polyforge.tail0000.ts.net"))
        assertTrue(Tailnet.carries(E, "http://100.101.102.103:30080"))
        assertFalse("direct IP", Tailnet.carries(E, "http://203.0.113.10:30080"))
        assertFalse("LAN", Tailnet.carries(E, "http://192.168.1.5:30080"))
        assertFalse("headscale name before the suffix is known", Tailnet.carries(E, "http://station.tse2e.test"))
        Origins.tailnetSuffix = "tse2e.test"
        assertTrue("the logged-in tailnet's MagicDNS suffix", Tailnet.carries(E, "http://station.tse2e.test"))
        assertFalse("suffix must match a whole label", Tailnet.carries(E, "http://station.xtse2e.test"))
        assertFalse("fallback mode: the phone's Tailscale App carries it, not us", Tailnet.carries(P, "https://polyforge.tail0000.ts.net"))
    }

    @Test fun tailnetHostsAreNotCleartext() {
        Origins.tailnetSuffix = "tse2e.test"
        assertFalse(Origins.isCleartext("http://station.tse2e.test"))
        assertTrue(Origins.isCleartext("http://172.31.226.1:30190"))
    }

    @Test fun proxyPlanListsOnlyTailnetHostsSorted() {
        val plan = Tailnet.proxyPlan("127.0.0.1:4711", listOf("http://203.0.113.10:30080", "https://b.tail1.ts.net",
            "http://100.64.0.7:30080", "https://a.tail1.ts.net", "https://a.tail1.ts.net"))!!
        assertEquals("127.0.0.1:4711", plan.proxy)
        assertEquals(listOf("100.64.0.7", "a.tail1.ts.net", "b.tail1.ts.net"), plan.hosts)
        assertEquals("100.64.0.7:30080,a.tail1.ts.net:443,b.tail1.ts.net:443", plan.allowlist)
        assertNull("no tailnet host: no override", Tailnet.proxyPlan("127.0.0.1:4711", listOf("http://203.0.113.10:30080")))
        assertNull("no proxy yet", Tailnet.proxyPlan("", listOf("https://a.tail1.ts.net")))
    }

    @Test fun adminConsole() {
        assertEquals(Tailnet.ADMIN_DEFAULT, Tailnet.adminUrl(""))
        assertEquals("https://hs.example/admin", Tailnet.adminUrl("https://hs.example/"))
    }

    @Test fun keyExpiryWarnsSevenDaysAhead() {
        val now = Instant.parse("2026-12-02T12:00:00Z").toEpochMilli()
        assertEquals(Tailnet.Expiry.None, Tailnet.expiry(now, ""))
        assertEquals(Tailnet.Expiry.None, Tailnet.expiry(now, "2027-05-31T00:00:00Z"))
        assertEquals(Tailnet.Expiry.Soon(3), Tailnet.expiry(now, "2026-12-05T12:00:00Z"))
        assertEquals(Tailnet.Expiry.Soon(7), Tailnet.expiry(now, "2026-12-09T12:00:00Z"))
        assertEquals(Tailnet.Expiry.None, Tailnet.expiry(now, "2026-12-09T12:00:01Z"))
        assertEquals("part of a day counts as a day", Tailnet.Expiry.Soon(1), Tailnet.expiry(now, "2026-12-02T13:00:00Z"))
        assertEquals(Tailnet.Expiry.Expired, Tailnet.expiry(now, "2026-12-01T00:00:00Z"))
        assertEquals(Tailnet.Expiry.None, Tailnet.expiry(now, "garbage"))
        assertTrue(Tailnet.expiryText(Tailnet.Expiry.Soon(3))!!.contains("3 天后到期"))
        assertNull(Tailnet.expiryText(Tailnet.Expiry.None))
    }

    @Test fun gatesFollowTheBackendState() {
        assertEquals(Tailnet.Gate.Ready, Tailnet.gate(true, "Running", "", false, null, ""))
        assertEquals(Tailnet.Gate.NeedsLogin("https://login.tailscale.com/a/x", false), Tailnet.gate(true, "NeedsLogin", "https://login.tailscale.com/a/x", false, null, ""))
        assertEquals(Tailnet.Gate.NeedsApproval(Tailnet.ADMIN_DEFAULT), Tailnet.gate(true, "NeedsMachineAuth", "", false, null, ""))
        assertEquals(Tailnet.Gate.Starting, Tailnet.gate(true, "Starting", "", false, null, ""))
        assertEquals(Tailnet.Gate.Starting, Tailnet.gate(false, "Stopped", "", false, null, ""))
        assertTrue(Tailnet.gate(false, "NoState", "", false, "boom", "") is Tailnet.Gate.Failed)
        assertTrue(Tailnet.gateText(Tailnet.Gate.NeedsApproval(Tailnet.ADMIN_DEFAULT)).startsWith("等待管理员批准"))
        assertTrue(Tailnet.gateText(Tailnet.Gate.NeedsLogin("", true)).contains("到期"))
    }

    @Test fun d2HintNamesTheAccountAndTheWayOut() {
        val host = "对外访问只放行此主机登录的 Tailscale 账号。请用该账号的设备打开，或在主机的「设置 › 主机 › 对外访问」中放宽为 tailnet 所有成员。"
        val h = Tailnet.d2Hint(host, "alice@example.com")
        assertTrue(h.startsWith(host))
        assertTrue(h.contains("alice@example.com"))
        assertTrue(h.contains("退出登录"))
        // The host's page as its 设置 names it since polyforge#314 (no 常规 group).
        assertTrue(h.contains("「设置 → 主机 → 对外访问」") && !h.contains("常规"))
        assertTrue(Tailnet.d2Hint("", null).startsWith("主机拒绝了这台手机的 Tailscale 账号"))
    }

    @Test fun nodeNames() {
        assertEquals("polyforge-2602brt18c", Tailnet.nodeName("", "2602BRT18C"))
        assertEquals("polyforge-pixel-7-pro", Tailnet.nodeName(null, "Pixel 7 Pro"))
        assertEquals("my-phone", Tailnet.nodeName("  My Phone!! ", "x"))
        assertEquals(63, Tailnet.nodeName("a".repeat(100), null).length)
        assertEquals("polyforge-android", Tailnet.nodeName("---", null))
    }
}
