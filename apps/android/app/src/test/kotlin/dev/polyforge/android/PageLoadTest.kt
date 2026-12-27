package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * ANDLOAD (owner's phone 2026-12-03: ~3 min of white page at 12–25 KB/s, then a false 「主机页面版本较旧」): the native
 * loading screen's model — steps, seconds waited, bytes; ready only from the page's own signals; never a fixed wait after
 * a load; a slow but moving download never times out, a stalled one does.
 */
class PageLoadTest {
    private var t = 1_000_000L
    private val load = PageLoad({ t })
    private fun pass(ms: Long) { t += ms }

    private val ready = PageLoad.Marker(boot = "ready", fatal = null, message = null, guard = true, root = true, complete = true)
    private val loading = PageLoad.Marker(boot = null, fatal = null, message = null, guard = true, root = true, complete = false)
    private val loaded = PageLoad.Marker(boot = null, fatal = null, message = null, guard = true, root = true, complete = true)
    private val dev26 = PageLoad.Marker(boot = null, fatal = null, message = null, guard = false, root = true, complete = true)
    private val errorPage = PageLoad.Marker(boot = null, fatal = null, message = null, guard = false, root = false, complete = true)

    /** Opening a tailnet host: Tailscale 2 s, login 1 s, then the page's navigation `gen` and its document. */
    private fun openTailnet(gen: Int = 1) {
        load.begin(listOf(PageLoad.Step.TAILNET, PageLoad.Step.LOGIN, PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        pass(2_000); load.step(PageLoad.Step.LOGIN)
        pass(1_000); load.navigation(gen)
        load.bytes(5_000_000) // the counter of earlier traffic is the base
        pass(300); load.document(gen)
    }

    /** The verdict at this moment (the model decides on its tick). */
    private fun failure() = load.tick() as? PageLoad.Outcome.Failed

    @Test fun nothingLoadsBeforeBegin() {
        assertEquals(PageLoad.Outcome.Idle, load.outcome)
        assertNull(load.view())
    }

    @Test fun aSlowDownloadThatKeepsMovingNeverTimesOut() {
        openTailnet()
        var total = 5_000_000L
        repeat(60) { // 10 minutes minus a bit at 16 KB/s, one reading per 9.9 s
            pass(9_900); total += 160_000; load.bytes(total)
            assertEquals(PageLoad.Outcome.Loading, load.tick())
        }
        val v = load.view()!!
        val download = v.rows.first { it.step == PageLoad.Step.DOWNLOAD }
        assertEquals(PageLoad.Mark.ACTIVE, download.mark)
        assertTrue(download.detail!!, download.detail!!.startsWith("已收到 9.2 MB"))
        assertTrue(download.detail!!, download.detail!!.contains("16 KB/s"))
    }

    @Test fun sixtySecondsWithoutAByteIsAStall() {
        openTailnet()
        load.bytes(5_300_000)
        pass(59_000)
        assertEquals(PageLoad.Outcome.Loading, load.tick())
        pass(1_000)
        val f = load.tick() as PageLoad.Outcome.Failed
        assertTrue(f.message, f.message.contains("60 秒没有收到") && f.message.contains("293 KB"))
        assertTrue(f.stop)
    }

    @Test fun theBackgroundPausesTheClocks() {
        openTailnet()
        pass(30_000)
        load.foreground(false)
        pass(5 * 60_000) // Android 15+ blocks a background app's network: no bytes, no verdict
        assertEquals(PageLoad.Outcome.Loading, load.tick())
        load.foreground(true)
        pass(59_000)
        assertEquals(PageLoad.Outcome.Loading, load.tick())
        pass(1_000)
        assertNotNull(failure())
    }

    @Test fun tenMinutesInTheForegroundIsTheCapEvenWhileBytesTrickle() {
        openTailnet()
        var total = 5_000_000L
        repeat(61) { pass(10_000); total += 1_000; load.bytes(total); load.tick() }
        val f = failure()!!
        assertTrue(f.message, f.message.contains("10 分钟"))
    }

    @Test fun withoutAByteCounterOnlyTheCapApplies() {
        load.begin(listOf(PageLoad.Step.LOGIN, PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        load.navigation(1); load.bytes(null); load.document(1)
        pass(9 * 60_000)
        assertEquals(PageLoad.Outcome.Loading, load.tick())
        assertNull(load.view()!!.rows.first { it.step == PageLoad.Step.DOWNLOAD }.detail)
        pass(60_000)
        assertNotNull(failure())
    }

    @Test fun readyOnlyFromTheBootMarker() {
        openTailnet()
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, loading))
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, loaded))
        assertEquals(PageLoad.Mark.ACTIVE, load.view()!!.rows.first { it.step == PageLoad.Step.START }.mark)
        assertEquals(PageLoad.Outcome.Ready, load.marker(1, ready))
        assertNull(load.view())
    }

    @Test fun aPageWithoutTheBootGuardIsReadyAtItsLoadEvent() {
        openTailnet()
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, dev26.copy(complete = false)))
        assertEquals(PageLoad.Outcome.Ready, load.marker(1, dev26))
    }

    @Test fun anErrorPageIsNotAnOldPage() {
        openTailnet()
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, errorPage))
    }

    @Test fun theFatalMarkerFailsWithItsCodeAndKeepsThePage() {
        openTailnet()
        val f = load.marker(1, loaded.copy(fatal = "asset-load", message = "无法加载 https://h.ts.net/app/assets/index-x.js")) as PageLoad.Outcome.Failed
        assertTrue(f.message, f.message.contains("asset-load") && f.message.contains("index-x.js"))
        assertFalse("the page's own fatal screen stays loaded", f.stop)
    }

    /**
     * The owner's timeline (and Redroid baseline-bg): a reload while the first load runs; the replaced load's finish and
     * a marker read in the old document must not count for the new navigation, and nothing decides from a fixed wait.
     */
    @Test fun signalsOfAReplacedNavigationAreIgnored() {
        openTailnet()
        pass(95_000); load.bytes(6_500_000)
        load.navigation(2) // a reload: the old document is still there until the new one exists
        assertEquals(PageLoad.Outcome.Loading, load.marker(2, dev26))
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, ready))
        pass(56); load.document(2)
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, ready))
        var total = 6_500_000L
        repeat(10) { pass(9_000); total += 150_000; load.bytes(total); assertEquals(PageLoad.Outcome.Loading, load.tick()) }
        assertEquals(PageLoad.Outcome.Ready, load.marker(2, ready))
    }

    /** Another host is opened: the WebView still shows the page before it until the new one's navigation. */
    @Test fun signalsOfThePageBeforeANewOpenAreIgnored() {
        openTailnet()
        assertEquals(PageLoad.Outcome.Ready, load.marker(1, ready))
        load.begin(listOf(PageLoad.Step.LOGIN, PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        load.document(1); load.script()
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, ready))
        assertFalse(load.inPagePhase)
        load.navigation(2)
        assertTrue(load.inPagePhase)
        load.document(2)
        assertEquals(PageLoad.Outcome.Ready, load.marker(2, ready))
        assertFalse(load.inPagePhase)
    }

    @Test fun noDocumentYetNoVerdictFromMarkers() {
        load.begin(listOf(PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        load.navigation(1)
        assertEquals(PageLoad.Outcome.Loading, load.marker(1, ready))
        load.document(1)
        assertEquals(PageLoad.Outcome.Ready, load.marker(1, ready))
    }

    @Test fun loadedButNotStartedWithinSixtySecondsFails() {
        load.begin(listOf(PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        load.navigation(1); load.bytes(null); load.document(1)
        load.marker(1, loaded)
        pass(59_000); assertEquals(PageLoad.Outcome.Loading, load.tick())
        pass(1_000)
        val f = failure()!!
        assertTrue(f.message, f.message.contains("没有完成启动"))
    }

    @Test fun theScriptStartingMovesToStart() {
        openTailnet()
        load.script()
        val rows = load.view()!!.rows
        assertEquals(PageLoad.Mark.DONE, rows.first { it.step == PageLoad.Step.DOWNLOAD }.mark)
        assertEquals(PageLoad.Mark.ACTIVE, rows.first { it.step == PageLoad.Step.START }.mark)
    }

    @Test fun theViewShowsStepsDurationsAndSecondsWaited() {
        openTailnet()
        pass(53_700); load.bytes(5_850_000)
        val v = load.view()!!
        assertEquals(listOf(PageLoad.Mark.DONE, PageLoad.Mark.DONE, PageLoad.Mark.ACTIVE, PageLoad.Mark.PENDING), v.rows.map { it.mark })
        assertEquals(listOf(2_000L, 1_000L), v.rows.take(2).map { it.ms })
        assertEquals(57_000L, v.elapsedMs)
        assertEquals("已等待 57 秒", PageLoad.elapsedText(v.elapsedMs))
        assertEquals("已等待 2 分 5 秒", PageLoad.elapsedText(125_400))
        assertTrue(v.slow)
    }

    @Test fun noSlowHintInTheFirstSeconds() {
        openTailnet()
        pass(5_000)
        assertFalse(load.view()!!.slow)
    }

    @Test fun aReloadOfAShownPageShowsTheLoadingScreenAgain() {
        openTailnet(); load.marker(1, ready)
        load.navigation(2)
        assertEquals(PageLoad.Outcome.Loading, load.outcome)
        assertEquals(listOf(PageLoad.Step.DOWNLOAD, PageLoad.Step.START), load.view()!!.rows.map { it.step })
    }

    @Test fun beforeThePagePhaseNoTimeoutFromThisModel() {
        load.begin(listOf(PageLoad.Step.TAILNET, PageLoad.Step.LOGIN, PageLoad.Step.DOWNLOAD, PageLoad.Step.START))
        pass(20 * 60_000) // Tailscale and login have their own limits (awaitReady 30 s, HostApi 10 s)
        assertEquals(PageLoad.Outcome.Loading, load.tick())
    }

    @Test fun cancelStopsLoading() {
        openTailnet()
        load.cancel()
        assertEquals(PageLoad.Outcome.Idle, load.outcome)
        assertNull(load.view())
        assertEquals(PageLoad.Outcome.Idle, load.marker(1, ready))
    }

    @Test fun theProbeResultParses() {
        val m = PageLoad.Marker.parse("""{"boot":null,"fatal":"asset-load","message":"无法加载 x.js","guard":true,"root":true,"complete":false}""")
        assertEquals(PageLoad.Marker(null, "asset-load", "无法加载 x.js", guard = true, root = true, complete = false), m)
        assertEquals("ready", PageLoad.Marker.parse("""{"boot":"ready","fatal":null,"message":null,"guard":true,"root":true,"complete":true}""")!!.boot)
        assertNull(PageLoad.Marker.parse("null"))
        assertNull(PageLoad.Marker.parse(null))
    }

    @Test fun bytesAreShownInKbThenMb() {
        assertEquals("512 KB", PageLoad.size(524_288))
        assertEquals("1.2 MB", PageLoad.size(1_258_291))
    }
}
