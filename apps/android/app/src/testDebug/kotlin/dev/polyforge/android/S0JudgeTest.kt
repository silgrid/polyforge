package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** AND-DIAG: the self-check must judge the real navigation (phone runs 1+2), not whatever callback comes first. */
class S0JudgeTest {
    private val url = "https://polyforge.tailaf005a.ts.net"

    @Test fun abortedPreviousNavigationDoesNotFinishTheNewLoad() {
        // phone run 1: a navigation to the same URL is still in flight (tunnel dial pending); loadUrl aborts it and
        // WebView posts a synthetic onPageFinished(url) (ERR_ABORTED compat) — no commit for our load yet.
        val g = NavGate(url)
        assertNull(g.onPageFinished(url, title = "about:blank"))
        assertFalse(g.done)
        g.onPageStarted(url)
        g.onCommit(url)
        val r = g.onPageFinished(url, title = "{\"error\":\"Not found.\"}")!!
        assertTrue(r.committed)
        assertEquals("{\"error\":\"Not found.\"}", r.title)
    }

    @Test fun finishForAnotherOriginIsIgnored() {
        val g = NavGate(url)
        g.onCommit("about:blank")
        assertNull(g.onPageFinished("about:blank", "about:blank"))
        assertNull(g.onPageFinished("https://other.example/", "x"))
    }

    @Test fun httpErrorIsRecordedAndStillReached() {
        val g = NavGate(url)
        g.onPageStarted(url); g.onHttpError(url + "/", 404); g.onCommit(url + "/")
        val r = g.onPageFinished(url + "/", "polyforge.tailaf005a.ts.net")!!
        assertEquals(404, r.httpStatus)
        val v = S0Judge.page(listOf(r, r), viaProxy = true, route = S0Judge.Route(connects = 1, bytesDown = 900, plainHttp = 0, otherProxyHits = 0), url = url)
        assertEquals("pass", v.result)
        assertTrue(v.notes.any { it.contains("/app/") })
    }

    @Test fun netErrorCompletesWithError() {
        val g = NavGate(url)
        val r = g.onMainFrameError(url + "/", -11, "net::ERR_TUNNEL_CONNECTION_FAILED")!!
        assertEquals("-11 net::ERR_TUNNEL_CONNECTION_FAILED", r.error)
        val v = S0Judge.page(listOf(r), viaProxy = true, route = S0Judge.Route(0, 0, 0, 0), url = url)
        assertEquals("fail", v.result)
    }

    @Test fun reusedTunnelCountsAsProxiedViaBytes() {
        // phone run 2: the tunnel from an earlier HTTPS tap is reused — no new CONNECT, but bytes flow through it.
        val ok = NavGate.Result(url, "Polyforge", 120, null, 0, null, committed = true, committedUrl = "$url/app/")
        val v = S0Judge.page(listOf(ok, ok), viaProxy = true, route = S0Judge.Route(connects = 0, bytesDown = 4096, plainHttp = 0, otherProxyHits = 0), url = "$url/app/")
        assertEquals("pass", v.result)
        assertTrue(v.notes.isEmpty())
    }

    @Test fun notCommittedIsFail() {
        val r = NavGate.Result(url, "about:blank", 7, "timeout", 0, null, committed = false, committedUrl = null)
        assertEquals("fail", S0Judge.page(listOf(r), true, S0Judge.Route(0, 0, 0, 0), url).result)
    }

    @Test fun directHostMustNotTouchTheProxy() {
        val ok = NavGate.Result("http://34.84.200.247:30080/app/", "Polyforge", 50, null, 0, null, true, "http://34.84.200.247:30080/app/")
        assertEquals("pass", S0Judge.page(listOf(ok), false, S0Judge.Route(0, 0, 0, 0), ok.url).result)
        assertEquals("fail", S0Judge.page(listOf(ok), false, S0Judge.Route(0, 0, 0, otherProxyHits = 2), ok.url).result)
    }

    @Test fun bareOriginGetsAppPath() {
        assertEquals("https://h.t.ts.net/app/", S0Judge.normalizeAppUrl("https://h.t.ts.net"))
        assertEquals("https://h.t.ts.net/app/", S0Judge.normalizeAppUrl("https://h.t.ts.net/"))
        assertEquals("http://100.64.0.5:30080/app/", S0Judge.normalizeAppUrl("http://100.64.0.5:30080"))
        assertEquals("https://h.t.ts.net/app/x", S0Judge.normalizeAppUrl("https://h.t.ts.net/app/x"))
        assertEquals("", S0Judge.normalizeAppUrl(""))
    }
}
