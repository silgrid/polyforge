package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Two hosts, A and B, and one WebView: whose answer may touch the screen, and when a page is kept. */
class OpeningTest {
    private var t = 1_000_000L
    private val load = PageLoad({ t })
    private val opening = Opening(load)
    /** The host in the WebView and its navigation, as WebShell counts them. */
    private var shell: String? = null
    private var gen = 0

    private val ready = PageLoad.Marker(boot = "ready", fatal = null, message = null, guard = true, root = true, complete = true)

    /** The tap on a host: its turn once the login starts, null when its page is kept. */
    private fun tap(host: String, held: Boolean = false): Int? =
        opening.open(host, shell, held)?.also { load.begin(listOf(PageLoad.Step.LOGIN, PageLoad.Step.DOWNLOAD, PageLoad.Step.START)) }

    /** The WebView goes to `host`'s page: `downloads` it, or `shows` it. */
    private fun downloads(host: String) { shell = host; navigates(); opening.document(shell, gen) }
    private fun navigates() { opening.navigation(shell, ++gen) }
    private fun shows(host: String) { downloads(host); opening.marker(shell, gen, ready) }

    private fun reading(host: String) { assertNotNull(tap(host)); shows(host); assertTrue(opening.pageReady) }

    @Test fun anOpenLeftForTheListChangesNothingWhenItsLoginAnswers() {
        val b = tap("B")!!
        assertTrue(opening.current(b))
        opening.leave()
        assertFalse("B's login answers, whatever it says", opening.current(b))
        assertEquals("nothing was downloading: the load is given up", PageLoad.Outcome.Idle, load.outcome)

        val paired = opening.pairing()
        opening.leave()
        assertFalse("nor a pairing's end", opening.current(paired))
    }

    @Test fun theHostStillShownOpensAtOnceAfterALookAtAnother() {
        reading("A")
        opening.leave()
        val b = tap("B")!!
        opening.leave()
        assertNull("A's page is still in the WebView", tap("A", held = true))
        assertFalse(opening.current(b))
        assertNull("B's loading screen does not cover it", load.view())
        assertTrue(opening.pageReady)

        opening.leave()
        assertNotNull("its login is no longer there", tap("A", held = false))
    }

    @Test fun aKeptPageIsStillThereAfterTheListWhileItsHostIsUnreachable() {
        reading("A") // the network goes, 「连不上主机」 covers the page: its main frame did not fail
        opening.leave()
        assertNull(tap("A", held = true))
        assertTrue(opening.pageReady)
    }

    @Test fun aPageThatFailsWhileTheListIsShownOpensAgain() {
        tap("A"); downloads("A")
        opening.leave()
        assertFalse("the list says nothing about it", opening.failed(shell, watching = false))
        assertEquals(PageLoad.Outcome.Idle, load.outcome)
        assertNotNull(tap("A", held = true))

        downloads("A")
        assertTrue("on its own screen the user is told", opening.failed(shell, watching = true))
        opening.leave() // while the watch still probes the host: the load had not ended
        assertEquals(PageLoad.Outcome.Idle, load.outcome)
        assertNotNull(tap("A", held = true))
    }

    @Test fun aPageStillDownloadingGoesOnWhileTheListIsShown() {
        tap("A"); downloads("A")
        t += 5_000
        opening.leave()
        assertEquals(PageLoad.Outcome.Loading, load.outcome)
        assertNull(tap("A", held = true))
        assertEquals("the wait is not started over", 5_000L, load.view()!!.elapsedMs)
        assertEquals(PageLoad.Outcome.Ready, opening.marker(shell, gen, ready))
        assertTrue(opening.pageReady)
    }

    @Test fun thePreviousHostsPageNeverMovesTheNewHostsLoad() {
        reading("B")
        opening.leave()
        val a = tap("A")!!
        val before = load.view()
        navigates(); opening.document(shell, gen); opening.script(shell)
        assertEquals(PageLoad.Outcome.Loading, opening.marker(shell, gen, ready))
        assertFalse(opening.failed(shell, watching = true))
        assertEquals("A is still at its login", before, load.view())
        assertTrue(opening.current(a))

        shows("A")
        assertEquals(PageLoad.Outcome.Ready, load.outcome)
        assertTrue(opening.pageReady)
    }

    @Test fun aProbeOfAPageThatWasLeftIsStaleAndAFailedSwitchKeepsIt() {
        reading("A")
        val probe = opening.turn
        assertTrue("the page asks for B, whose login fails: nothing is told to Opening", opening.current(probe))
        val b = opening.entered("B")
        assertFalse("the switch went through", opening.current(probe))
        assertTrue(opening.current(b))
        shows("B")

        val second = opening.turn
        opening.leave()
        tap("B", held = true)
        assertFalse("left and back on the same page", opening.current(second))
    }

    @Test fun onlyTheHostBeingReadTakesTheScreenWhenItsLoginEnds() {
        reading("A")
        assertTrue(opening.reads("A", shell))
        opening.leave(); tap("B")
        assertFalse("A is still in the WebView, but B is being opened", opening.reads("A", shell))
        shows("B")
        assertFalse(opening.reads("A", shell))
        assertTrue(opening.reads("B", shell))
    }

    @Test fun afterTheTailscaleLoginOnlyABrokenPageIsOpenedAgain() {
        reading("A")
        assertTrue("a good page stays", opening.pageReady)
        opening.failed(shell, watching = true)
        assertFalse(opening.pageReady)

        shows("A")
        navigates()
        assertFalse("a reload is good only once its page started", opening.pageReady)
    }
}
