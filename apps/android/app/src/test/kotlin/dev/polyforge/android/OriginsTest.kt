package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OriginsTest {
    private val t = "A".repeat(20) + "b_-" + "9".repeat(20) // 43 base64url characters

    @Test fun origins() {
        assertEquals("http://203.0.113.10:30080", Origins.origin("http://203.0.113.10:30080/app/"))
        assertEquals("https://host.tail1.ts.net", Origins.origin("https://Host.tail1.ts.net:443/app/"))
        assertEquals("http://h.example", Origins.origin("http://h.example:80"))
        assertEquals("http://[fd7a:115c:a1e0::1]:8080", Origins.origin("http://[fd7a:115c:a1e0::1]:8080/"))
        assertNull(Origins.origin("ftp://h/"))
        assertNull(Origins.origin("http://u:p@h/"))
        assertNull(Origins.origin("http://999.1.1.1/"))
        assertNull(Origins.origin("http://bad_host/"))
        assertNull(Origins.origin("javascript:alert(1)"))
    }

    @Test fun manualEntry() {
        assertEquals("http://203.0.113.10:30080", Origins.manualOrigin("203.0.113.10:30080"))
        assertEquals("http://203.0.113.10:30080", Origins.manualOrigin(" http://203.0.113.10:30080/app/ "))
        assertEquals("https://pf.tail1.ts.net", Origins.manualOrigin("https://pf.tail1.ts.net/"))
        assertNull(Origins.manualOrigin("http://h/other"))
        assertNull(Origins.manualOrigin("http://h/app/?x=1"))
        assertNull(Origins.manualOrigin("http://h/#frag"))
        assertNull(Origins.manualOrigin("h h"))
        assertNull(Origins.manualOrigin(""))
        assertEquals("two hosts on one IP get different names", "10.0.0.1:30191", Origins.displayName("http://10.0.0.1:30191"))
        assertEquals("pf.tail1.ts.net", Origins.displayName("https://pf.tail1.ts.net"))
    }

    @Test fun pairingLinkStrict() {
        val l = Origins.pairingLink("http://203.0.113.10:30080/app/pair#v1.$t")!!
        assertEquals("http://203.0.113.10:30080", l.origin)
        assertEquals(t, l.ticket)
        assertFalse("the ticket never reaches toString", l.toString().contains(t))
        assertEquals("https://pf.tail1.ts.net", Origins.pairingLink("https://pf.tail1.ts.net/app/pair#v1.$t")!!.origin)
        for (bad in listOf(
            "http://h/app/pair#v1.${t.dropLast(1)}", "http://h/app/pair#v1.$t=", "http://h/app/pair#v2.$t", "http://h/app/pair?x#v1.$t",
            "http://u@h/app/pair#v1.$t", "http://h/app/pair/#v1.$t", "http://h/app/#v1.$t", "polyforge://pair/$t",
            "HTTP://h/app/pair#v1.$t", "http://H/app/pair#v1.$t", "http://h/app/pair#v1.$t\n", "file:///app/pair#v1.$t",
            "http://h:0/app/pair#v1.$t", "http://h.example./app/pair#v1.$t", "", "not a url",
        )) assertNull(bad, Origins.pairingLink(bad))
    }

    @Test fun pairingLinkMayCarryTheHostsCaPin() {
        val pin = "Ab_-" + "x".repeat(39)
        val l = Origins.pairingLink("https://203.0.113.10:8443/app/pair#v1.$t.$pin")!!
        assertEquals("https://203.0.113.10:8443", l.origin)
        assertEquals(t, l.ticket)
        assertEquals(pin, l.pin)
        assertFalse("the ticket never reaches toString", l.toString().contains(t))
        assertNull("no pin: a ts.net or http host", Origins.pairingLink("https://pf.tail1.ts.net/app/pair#v1.$t")!!.pin)
        for (bad in listOf(
            "https://h/app/pair#v1.$t.", "https://h/app/pair#v1.$t.${pin.dropLast(1)}", "https://h/app/pair#v1.$t.$pin.$pin",
            "https://h/app/pair#v1.$t.$pin=", "https://h/app/pair#v1.$t.${pin}x", "https://h/app/pair#v1.$t:$pin",
        )) assertNull(bad, Origins.pairingLink(bad))
    }

    @Test fun cleartextBadge() {
        assertTrue(Origins.isCleartext("http://203.0.113.10:30080"))
        assertTrue(Origins.isCleartext("http://192.168.1.5:30141"))
        assertFalse(Origins.isCleartext("https://203.0.113.10"))
        assertFalse("tailnet IP: WireGuard", Origins.isCleartext("http://100.101.102.103:30141"))
        assertFalse("tailnet name", Origins.isCleartext("http://pf.tail1.ts.net"))
        assertTrue("outside 100.64/10", Origins.isCleartext("http://100.128.0.1"))
    }

    @Test fun navigationStaysOnTheActiveHostsApp() {
        val o = "http://172.31.226.1:30190"
        assertTrue(Origins.allowsAppNavigation(o, "$o/app/"))
        assertTrue(Origins.allowsAppNavigation(o, "$o/app/sessions?x=1#y"))
        assertFalse("other port, same IP", Origins.allowsAppNavigation(o, "http://172.31.226.1:30191/app/"))
        assertFalse("https of the same host", Origins.allowsAppNavigation(o, "https://172.31.226.1:30190/app/"))
        assertFalse(Origins.allowsAppNavigation(o, "$o/api/web-auth"))
        assertFalse(Origins.allowsAppNavigation(o, "$o/app%2f..%2fapi"))
        assertFalse(Origins.allowsAppNavigation(o, "$o/app/..%5capi"))
        assertFalse(Origins.allowsAppNavigation(o, "http://u@172.31.226.1:30190/app/"))
        assertFalse(Origins.allowsAppNavigation(null, "$o/app/"))
        assertTrue(Origins.externalAllowed("https://github.com/x"))
        assertFalse(Origins.externalAllowed("intent://x#Intent;end"))
        assertFalse(Origins.externalAllowed("file:///sdcard/x"))
    }

    /** AND4 (owner 2026-12-03): the host's own address QR (「对外访问」 block) is recognised, not taken for a pairing code. */
    @Test fun hostAddressCode() {
        assertEquals("https://pf.tail1.ts.net", Origins.hostAddressCode("https://pf.tail1.ts.net"))
        assertEquals("https://pf.tail1.ts.net", Origins.hostAddressCode("https://pf.tail1.ts.net/"))
        assertEquals("https://pf.tail1.ts.net", Origins.hostAddressCode("https://pf.tail1.ts.net/app/"))
        assertEquals("http://203.0.113.10:30080", Origins.hostAddressCode("http://203.0.113.10:30080/app/sessions/x"))
        for (bad in listOf("https://pf.tail1.ts.net/app/pair#v1.$t", "https://pf.tail1.ts.net/app/pair", "https://example.com/other",
            "WIFI:S:home;T:WPA;P:secret;;", "https://u:p@pf.tail1.ts.net/", "hello", null)) assertNull(bad, Origins.hostAddressCode(bad))
    }

    /**
     * B4 (#307): a preview (dev.31 PREVIEW, station preview.ts) opens in the app's own preview screen with the host's login,
     * not in a Custom Tab: only the active host's /preview/<port>/ pages (the Mac app's isPreviewPage, workstation-url.ts).
     */
    @Test fun aPreviewIsTheActiveHostsOwnPreviewPage() {
        val origin = "https://office.example.com:8443"
        for (u in listOf("$origin/preview/5173/", "$origin/preview/5173/src/main.ts?t=1#x", "$origin/preview/65535/")) {
            assertTrue(u, Origins.isPreviewPage(origin, u))
        }
        assertTrue(Origins.isPreviewPage("http://192.168.1.5:30190", "http://192.168.1.5:30190/preview/3000/"))
        for (u in listOf("$origin/preview/5173", "$origin/preview/0/", "$origin/preview/05173/", "$origin/preview/abc/", "$origin/preview/65536/",
            "$origin/app/", "$origin/api/preview/ports", "$origin/preview/5173%2f..%2fapp/", "$origin/preview/5173/%5C..", "https://evil.example.com:8443/preview/5173/",
            "https://office.example.com/preview/5173/", "https://user@office.example.com:8443/preview/5173/", "blob:$origin/preview/5173/", "not a url")) {
            assertFalse(u, Origins.isPreviewPage(origin, u))
        }
        assertFalse("no active host", Origins.isPreviewPage(null, "$origin/preview/5173/"))
        assertFalse("a preview is not an app page", Origins.allowsAppNavigation(origin, "$origin/preview/5173/"))
    }
}
