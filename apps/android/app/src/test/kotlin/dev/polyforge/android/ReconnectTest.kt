package dev.polyforge.android

import dev.polyforge.android.ConnectionWatch.Action
import dev.polyforge.android.ConnectionWatch.Net
import dev.polyforge.android.ConnectionWatch.State
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** AND4: the reconnect state machine, the 503 retry budget and the background settings. */
class ReconnectTest {
    private var t = 1_000_000L
    private val w = ConnectionWatch({ t })
    private val wifi = Net(100, "wlan0", "wifi", true)
    private val cell = Net(200, "rmnet_data0", "cellular", true)

    private fun probes(a: List<Action>) = a.filterIsInstance<Action.Probe>()
    private fun settle(a: List<Action>) = a.filterIsInstance<Action.Settle>().single().delayMs

    private fun watching() { w.setActive(true, wifi) }

    @Test fun eventsWhileNotWatchingOnlyLog() {
        assertTrue(w.network("available", cell).isEmpty())
        assertEquals(cell, w.stable)
        assertTrue(w.log.last().contains("network available"))
    }

    @Test fun ipv6RotationOnTheSameNetworkIsAQuietProbeOnlyAndAWorkingProbeEndsIt() {
        watching()
        assertEquals(1_500, settle(w.network("link", wifi)))
        t += 400
        assertEquals(1_500, settle(w.network("link", wifi))) // debounced: one settle for the burst
        t += 1_500
        val a = w.settled(wifi)
        assertTrue(a.none { it is Action.CloseTunnels || it is Action.Bar || it is Action.Reload })
        val p = probes(a).single()
        assertFalse(p.waitNode)
        assertEquals(12_000, p.timeoutMs)
        assertTrue(w.probed(p.gen, true, "5 ms").isEmpty())
        assertEquals(State.Idle, w.state)
        assertTrue(w.log.any { it.contains("same default network") })
    }

    @Test fun aFlapThatComesBackWithinTheDebounceIsNotAChange() {
        watching()
        w.network("available", cell); t += 300
        w.network("available", wifi); t += 1_500
        val a = w.settled(wifi)
        assertTrue(a.none { it is Action.CloseTunnels })
        assertTrue(w.probed(probes(a).single().gen, true, "").isEmpty())
    }

    @Test fun anotherDefaultNetworkClosesTunnelsButShowsNothingWhenTheProbeWorks() {
        watching()
        w.network("available", cell); t += 1_500
        val a = w.settled(cell)
        assertEquals("default network changed", a.filterIsInstance<Action.CloseTunnels>().single().why)
        assertTrue(a.none { it is Action.Bar })
        assertTrue(w.probed(probes(a).single().gen, true, "").none { it is Action.Bar || it is Action.Reload })
        assertEquals(cell, w.stable)
    }

    @Test fun aFailedProbeStartsRecoveryWithTheBarAndNeverReloadsAKeptPage() {
        watching()
        w.network("available", cell); t += 1_500
        val first = probes(w.settled(cell)).single()
        val r = w.probed(first.gen, false, "timeout")
        assertTrue(r.contains(Action.Bar(true)))
        val again = probes(r).single()
        assertTrue(again.waitNode)
        val ok = w.probed(again.gen, true, "")
        assertEquals(listOf<Action>(Action.Bar(false)), ok)
        assertEquals(State.Idle, w.state)
    }

    @Test fun repeatedFailuresShowTheErrorStateAndRetryKeepsThePage() {
        watching()
        var a = w.network("link", wifi); t += 1_500
        a = w.settled(wifi)
        a = w.probed(probes(a).single().gen, false, "x")           // recovery start
        a = w.probed(probes(a).single().gen, false, "x")           // 1/3
        a = w.probed(probes(a).single().gen, false, "x")           // 2/3
        a = w.probed(probes(a).single().gen, false, "x")           // 3/3
        assertTrue(a.contains(Action.Bar(false)))
        assertEquals(ConnectionWatch.UNREACHABLE, a.filterIsInstance<Action.Error>().single().message)
        assertTrue(w.state is State.Failed)
        val retry = w.retry()
        assertTrue(retry.contains(Action.HideError) && retry.contains(Action.Bar(true)))
        assertTrue(w.probed(probes(retry).single().gen, true, "").none { it is Action.Reload })
    }

    /** CONN-BAR: 「立即重试」 on the page's bar probes at once during a recovery, retries the error state, and is a no-op otherwise. */
    @Test fun retryNowFromThePageProbesAtOnce() {
        watching()
        assertTrue("nothing to retry while all is well", w.retryNow().isEmpty())
        val start = w.nodeRestarted()
        val first = probes(start).single()
        val now = probes(w.retryNow()).single()
        assertEquals(0, now.delayMs)
        assertTrue(now.waitNode)
        assertTrue("the earlier probe is stale now", w.probed(first.gen, false, "late").isEmpty())
        assertTrue(w.state is State.Recovering && (w.state as State.Recovering).failures == 0)
        assertTrue(w.probed(now.gen, true, "").contains(Action.Bar(false)))
        // No network at all: nothing to probe through until one is back.
        w.network("lost", null); t += 1_500
        assertTrue(w.settled(null).contains(Action.Bar(true)))
        assertTrue(w.retryNow().isEmpty())
    }

    @Test fun retryNowOnTheErrorStateIsItsRetry() {
        watching()
        w.network("link", wifi); t += 1_500
        var a = w.settled(wifi)
        repeat(4) { a = w.probed(probes(a).single().gen, false, "x") }
        assertTrue(w.state is State.Failed)
        val r = w.retryNow()
        assertTrue(r.contains(Action.HideError) && r.contains(Action.Bar(true)))
        assertEquals(0, probes(r).single().delayMs)
    }

    @Test fun aNetworkEventWhileFailedTriesAgainByItself() {
        watching()
        w.network("link", wifi); t += 1_500
        var a = w.settled(wifi)
        repeat(4) { a = w.probed(probes(a).single().gen, false, "x") }
        assertTrue(w.state is State.Failed)
        val b = w.network("available", cell)
        assertTrue(b.contains(Action.HideError) && probes(b).single().waitNode)
    }

    @Test fun aStaleProbeIsIgnored() {
        watching()
        w.network("link", wifi); t += 1_500
        val old = probes(w.settled(wifi)).single()
        w.network("available", cell) // a new burst while the probe runs
        assertTrue(w.probed(old.gen, false, "late").isEmpty())
        assertTrue(w.state is State.Settling)
    }

    @Test fun noNetworkWaitsForOneThenProbes() {
        watching()
        w.network("lost", null); t += 1_500
        val a = w.settled(null)
        assertTrue(a.contains(Action.Bar(true)) && probes(a).isEmpty())
        val b = w.network("available", cell)
        assertTrue(probes(b).single().waitNode)
        assertTrue(w.probed(probes(b).single().gen, true, "").contains(Action.Bar(false)))
    }

    @Test fun nodeRestartAfterABackgroundCloseRecoversWithoutReloading() {
        watching()
        val a = w.nodeRestarted()
        assertTrue(a.contains(Action.Bar(true)))
        assertEquals("node restarted", a.filterIsInstance<Action.CloseTunnels>().single().why)
        assertEquals(listOf<Action>(Action.Bar(false)), w.probed(probes(a).single().gen, true, ""))
    }

    @Test fun aFailedMainFrameReloadsOnceAfterAWorkingProbeThenGivesUp() {
        watching()
        val a = w.pageFailed("ERR_TUNNEL_CONNECTION_FAILED")
        val ok = w.probed(probes(a).single().gen, true, "")
        assertTrue(ok.any { it is Action.Reload })
        val again = w.pageFailed("ERR_TUNNEL_CONNECTION_FAILED") // the reload failed too
        assertTrue(again.any { it is Action.Error })
        w.retry().let { r -> assertTrue(w.probed(probes(r).single().gen, true, "").any { it is Action.Reload }) }
        w.pageLoaded()
        assertTrue(probes(w.pageFailed("x")).isNotEmpty()) // budget back after a good load
    }

    @Test fun stoppingTheWatchHidesTheBar() {
        watching()
        w.nodeRestarted()
        assertEquals(listOf<Action>(Action.Bar(false)), w.setActive(false, wifi))
        assertEquals(State.Idle, w.state)
    }

    /** Redroid bg2: Android blocks a background app's network; probing there failed 4× and showed the error state. */
    @Test fun inTheBackgroundEventsWaitForTheForeground() {
        watching()
        w.network("link", wifi); t += 1_500
        val p = probes(w.settled(wifi)).single()
        assertTrue(w.setForeground(false).isEmpty())            // a quiet check in flight is dropped silently (no bar)
        assertTrue(w.probed(p.gen, false, "blocked").isEmpty())
        assertTrue(w.network("blocked", wifi).isEmpty())
        assertTrue(w.network("unblocked", wifi).isEmpty())
        assertEquals(State.Idle, w.state)
        val back = w.setForeground(true)
        assertEquals(1_500, settle(back))
        t += 1_500
        assertTrue(probes(w.settled(wifi)).single().timeoutMs > 0)
    }

    @Test fun backgroundHidesTheBarAndChecksAgainOnReturn() {
        watching()
        assertTrue(w.setForeground(false).isEmpty())
        assertTrue("nothing happened: nothing to do", w.setForeground(true).isEmpty())
        w.nodeRestarted()
        assertEquals(listOf<Action>(Action.Bar(false)), w.setForeground(false))
        assertEquals(1_500, settle(w.setForeground(true)))     // the interrupted recovery is checked again
    }

    @Test fun realChangeRule() {
        assertTrue(ConnectionWatch.isReal(wifi, cell))
        assertFalse(ConnectionWatch.isReal(wifi, wifi.copy(validated = false, transports = "wifi+vpn")))
        assertTrue(ConnectionWatch.isReal(wifi, wifi.copy(iface = "wlan1")))
        assertFalse(ConnectionWatch.isReal(wifi, wifi.copy(iface = null)))
        assertTrue(ConnectionWatch.isReal(null, wifi))
        assertTrue(ConnectionWatch.isReal(wifi, null))
    }

    @Test fun theLogIsARingBuffer() {
        repeat(500) { w.note("n$it") }
        assertEquals(w.cfg.logSize, w.log.size)
        assertTrue(w.log.last().endsWith("n499"))
    }

    // ---------------------------------------------------------------- 503 remote-reconnecting

    @Test fun unavailableHonoursRetryAfterUpToSixtySeconds() {
        val r = UnavailableRetry({ t })
        assertEquals(2_000L, r.next(2)); t += 2_000
        assertEquals(10_000L, r.next(120)); t += 10_000 // clamped
        assertEquals(1_000L, r.next(0)); t += 1_000
        assertEquals(2_000L, r.next(null))
        t += 44_000                              // 57 s waited
        assertEquals(2_000L, r.next(2)); t += 2_000 // 59 s
        assertNull(r.next(2))                    // 61 s would pass the 60 s cap
        r.reset()
        assertFalse(r.waiting)
        assertEquals(2_000L, r.next(2))
    }

    // ---------------------------------------------------------------- background settings

    @Test fun backgroundCloseDelay() {
        assertEquals(10, BackgroundPolicy.DEFAULT_MINUTES)
        assertEquals(1, BackgroundPolicy.clampMinutes(0))
        assertEquals(60, BackgroundPolicy.clampMinutes(600))
        assertEquals(600_000L, BackgroundPolicy.closeAfterMs(10, keepAlive = false, debugOverrideSec = null))
        assertEquals(60_000L, BackgroundPolicy.closeAfterMs(-5, keepAlive = false, debugOverrideSec = 0))
        assertEquals(15_000L, BackgroundPolicy.closeAfterMs(10, keepAlive = false, debugOverrideSec = 15))
        assertNull(BackgroundPolicy.closeAfterMs(10, keepAlive = true, debugOverrideSec = 15))
        assertTrue(BackgroundPolicy.serviceWanted(keepAlive = true, embedded = true, nodeStarted = true))
        assertFalse(BackgroundPolicy.serviceWanted(keepAlive = true, embedded = true, nodeStarted = false))
        assertFalse(BackgroundPolicy.serviceWanted(keepAlive = false, embedded = true, nodeStarted = true))
        assertFalse(BackgroundPolicy.serviceWanted(keepAlive = true, embedded = false, nodeStarted = true))
        assertEquals("1 小时", BackgroundPolicy.minutesText(60))
    }
}
