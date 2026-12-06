package dev.polyforge.android

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * ANDSTATUS (owner 12-05, a real phone): the host list said 「离线 · 连不上主机（网络错误）」 for a host that opened fine,
 * with the embedded Tailscale connected. The host list's look at each host, on virtual time: a probe without an answer
 * right after the node's path came up is tried again instead of standing on the row; 「⋯ › 刷新状态」 looks at that one
 * host again; network changes while the list is shown look again once they settle.
 */
class HostChecksTest {
    private fun host(id: String, origin: String, revoked: Boolean = false) =
        Host(id, origin.substringAfter("://"), origin, "d$id", "phone", addedAt = 1, revoked = revoked)

    private val ts = host("aaaaaaaaaaaaaaaa", "https://pf.tail1.ts.net")
    private val lan = host("bbbbbbbbbbbbbbbb", "http://192.168.1.5:30190")

    private val ok: HostApi.Result<HostApi.Probe> = HostApi.Result.Ok(HostApi.Probe(authenticated = false, deviceId = null))
    private fun err(f: HostApi.Failure): HostApi.Result<HostApi.Probe> = HostApi.Result.Err(f)

    /** One row's statuses in order, every probe call, the notes. */
    private class Rig(scope: TestScope, probe: suspend (Host, Int) -> HostApi.Result<HostApi.Probe>, var blocked: (Host) -> String? = { null }) {
        val shown = mutableMapOf<String, MutableList<HostStatus>>()
        val calls = mutableMapOf<String, Int>()
        val notes = mutableListOf<String>()
        val checks = HostChecks(scope, { scope.testScheduler.currentTime },
            probe = { h -> val n = (calls[h.id] ?: 0) + 1; calls[h.id] = n; probe(h, n) },
            blocked = { blocked(it) },
            describe = { _, f -> if (f is HostApi.Failure.Refused) "D2：" + f.message else f.message },
            publish = { id, s -> shown.getOrPut(id) { mutableListOf() } += s },
            note = { notes += it })

        fun lines(id: String) = shown[id].orEmpty().map { line(it) }
        fun last(id: String) = shown[id]?.lastOrNull()
    }

    /**
     * The owner's case: the node just turned Running (the host list probes at that moment), and the path to the host
     * needs ≈5.2 s more (tsbridge lab after a node restart). A 5 s probe times out, the next one answers: the row ends
     * 在线 and never says 离线 on the way.
     */
    @Test(timeout = 10_000) fun aHostWhosePathIsStillComingUpEndsOnlineNotOffline() = runTest {
        val upAt = 5_200L
        val rig = Rig(this, { _, _ ->
            val t = testScheduler.currentTime
            if (t >= upAt) ok else { delay(minOf(5_000, upAt - t + 5_000)); if (testScheduler.currentTime >= upAt && t >= upAt) ok else err(HostApi.Failure.Unreachable("超时")) }
        })
        rig.checks.check(ts)
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "在线"), rig.lines(ts.id))
        assertEquals("one timed-out probe, then the answer", 2, rig.calls[ts.id])
    }

    /** The same with the failure the owner saw: an immediate 「网络错误」 (no answer) while the path comes up. */
    @Test(timeout = 10_000) fun anImmediateNetworkErrorWhileThePathComesUpIsTriedAgain() = runTest {
        val rig = Rig(this, { _, _ ->
            if (testScheduler.currentTime < 6_000) err(HostApi.Failure.Unreachable("网络错误", cause = "IOException: tailnet unreachable: dial tcp: no route")) else ok
        })
        rig.checks.check(ts)
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "在线"), rig.lines(ts.id))
        assertTrue("each attempt without an answer lands in 「复制诊断」 with its cause: ${rig.notes}",
            rig.notes.any { it.contains("no route") && it.contains(ts.id) })
    }

    /** A host that really does not answer: 离线 with the last reason, after a bounded look (≤ window + one probe). */
    @Test(timeout = 10_000) fun aHostThatNeverAnswersIsOfflineWithItsReasonAfterABoundedLook() = runTest {
        val rig = Rig(this, { _, _ -> delay(5_000); err(HostApi.Failure.Unreachable("超时")) })
        rig.checks.check(ts)
        advanceTimeBy(5_001)
        assertEquals("still looking after the first timeout", listOf("检查中…"), rig.lines(ts.id))
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "离线 · 连不上主机（超时）。请检查网络，或确认主机正在运行。"), rig.lines(ts.id))
        assertEquals(3, rig.calls[ts.id])
        assertTrue("done within the window plus one probe", testScheduler.currentTime <= rig.checks.cfg.windowMs + 5_000)
        val fast = Rig(this, { _, _ -> err(HostApi.Failure.Unreachable("网络错误")) })
        fast.checks.check(lan)
        advanceUntilIdle()
        assertEquals("离线 · 连不上主机（网络错误）。请检查网络，或确认主机正在运行。", line(fast.last(lan.id)!!))
        assertTrue("immediate failures: a handful of attempts, not a busy loop", fast.calls[lan.id]!! in 4..8)
    }

    /** An answer settles at once: online, a refusal (D2 wording), TLS, not Polyforge (a reconnecting host: below). */
    @Test(timeout = 10_000) fun anAnswerSettlesAtOnce() = runTest {
        for ((f, want) in listOf(
            HostApi.Failure.Refused("对外访问只放行此主机登录的 Tailscale 账号。") to "被拒绝 · D2：对外访问只放行此主机登录的 Tailscale 账号。",
            HostApi.Failure.Tls("https://pf.tail1.ts.net") to "离线 · 主机的 HTTPS 证书无法验证，已拒绝连接。",
            HostApi.Failure.NotPolyforge(404) to "离线 · 这个地址不是 Polyforge 主机（HTTP 404）。",
        )) {
            val rig = Rig(this, { _, _ -> err(f) })
            rig.checks.check(ts)
            advanceUntilIdle()
            assertEquals(f.javaClass.simpleName, listOf("检查中…", want), rig.lines(ts.id))
            assertEquals(f.javaClass.simpleName, 1, rig.calls[ts.id])
        }
        val up = Rig(this, { _, _ -> ok })
        up.checks.check(ts)
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "在线"), up.lines(ts.id))
    }

    /**
     * B15 (#307): a host answering 503 remote-reconnecting says 「稍后自动恢复」, so the row looks again after its
     * Retry-After (1–10 s) until it answers otherwise, and settles on that answer.
     */
    @Test(timeout = 10_000) fun aReconnectingHostIsLookedAtAgainUntilItIsBack() = runTest {
        val rig = Rig(this, { _, n -> if (n <= 2) err(HostApi.Failure.Reconnecting(3, "主机正在重新连接 Tailscale，请稍后重试。")) else ok })
        rig.checks.check(ts)
        advanceTimeBy(1)
        assertEquals(listOf("检查中…", "离线 · 主机正在重新连接，稍后自动恢复"), rig.lines(ts.id))
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "离线 · 主机正在重新连接，稍后自动恢复", "在线"), rig.lines(ts.id))
        assertEquals(3, rig.calls[ts.id])
        assertEquals("waited the host's Retry-After twice", 6_000L, testScheduler.currentTime)
        val bounds = Rig(this, { _, n -> err(HostApi.Failure.Reconnecting(if (n == 1) 0 else 600, "")) })
        bounds.checks.check(lan)
        advanceTimeBy(1_001)
        assertEquals("Retry-After 0 waits 1 s", 2, bounds.calls[lan.id])
        advanceTimeBy(10_000)
        assertEquals("Retry-After 600 waits 10 s", 3, bounds.calls[lan.id])
    }

    /** A host still reconnecting after `reconnectWindowMs`: the row says so and how to look again, no more probes. */
    @Test(timeout = 10_000) fun aHostStillReconnectingAfterTheWindowSaysHowToLookAgain() = runTest {
        val rig = Rig(this, { _, _ -> err(HostApi.Failure.Reconnecting(5, "")) })
        rig.checks.check(ts)
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "离线 · 主机正在重新连接，稍后自动恢复", "离线 · 主机仍在重新连接。稍后可在「⋯ › 刷新状态」再查看"),
            rig.lines(ts.id))
        assertTrue("bounded: ${testScheduler.currentTime}", testScheduler.currentTime <= rig.checks.cfg.reconnectWindowMs)
        assertTrue(rig.calls[ts.id]!! in 10..13)
    }

    /** The embedded node does not carry the host now (closed, logging in): its state, no probe; mid-look it ends the look. */
    @Test(timeout = 10_000) fun theNodesStateWinsBeforeAndDuringALook() = runTest {
        val rig = Rig(this, { _, _ -> err(HostApi.Failure.Unreachable("网络错误")) }, blocked = { "内置 Tailscale 未连接" })
        rig.checks.check(ts)
        advanceUntilIdle()
        assertEquals(listOf("离线 · 内置 Tailscale 未连接"), rig.lines(ts.id))
        assertEquals(null, rig.calls[ts.id])
        val mid = Rig(this, { _, _ -> err(HostApi.Failure.Unreachable("网络错误")) })
        mid.checks.check(ts)
        runCurrent()
        mid.blocked = { "正在连接 Tailscale…" }
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "离线 · 正在连接 Tailscale…"), mid.lines(ts.id))
        assertEquals("no probe after the node stopped carrying the host", 1, mid.calls[ts.id])
    }

    /**
     * 「⋯ › 刷新状态」: that one host is looked at again at once (检查中… first), the look in flight is replaced and its
     * late result never lands; the other host is left alone.
     */
    @Test(timeout = 10_000) fun refreshLooksAtThatHostAgainAndReplacesTheLookInFlight() = runTest {
        val rig = Rig(this, { h, n ->
            if (h.id == ts.id && n == 1) { delay(4_000); err(HostApi.Failure.Unreachable("超时")) } else { delay(100); ok }
        })
        rig.checks.checkAll(listOf(ts, lan))
        advanceTimeBy(1_000)
        assertEquals(listOf("检查中…", "在线"), rig.lines(lan.id))
        rig.checks.check(ts) // the user taps 刷新状态 on the ts host while its first probe hangs
        advanceUntilIdle()
        assertEquals(listOf("检查中…", "检查中…", "在线"), rig.lines(ts.id))
        assertEquals(2, rig.calls[ts.id])
        assertEquals("the other host is not probed again", 1, rig.calls[lan.id])
        assertFalse("the replaced look's failure never reached the row", rig.lines(ts.id).any { it.startsWith("离线") })
    }

    /** Network changes while the list is shown: one look at every host once they settle (a burst is one look). */
    @Test(timeout = 10_000) fun aSettledNetworkChangeLooksAgainOnce() = runTest {
        var down = true
        val rig = Rig(this, { _, _ -> if (down) err(HostApi.Failure.Unreachable("网络错误")) else ok })
        rig.checks.checkAll(listOf(ts, lan))
        advanceUntilIdle()
        assertTrue(rig.lines(ts.id).last().startsWith("离线"))
        val before = rig.calls.toMap()
        down = false
        repeat(3) { rig.checks.networkChanged { listOf(ts, lan) }; advanceTimeBy(300) }
        advanceUntilIdle()
        assertEquals("在线", rig.lines(ts.id).last())
        assertEquals("在线", rig.lines(lan.id).last())
        assertEquals("one look per host for the burst", before[ts.id]!! + 1, rig.calls[ts.id])
        assertEquals(before[lan.id]!! + 1, rig.calls[lan.id])
    }

    @Test(timeout = 10_000) fun aRevokedHostIsNotProbed() = runTest {
        val rig = Rig(this, { _, _ -> ok })
        rig.checks.checkAll(listOf(host("cccccccccccccccc", "http://10.0.0.8:30190", revoked = true)))
        advanceUntilIdle()
        assertTrue(rig.calls.isEmpty() && rig.shown.isEmpty())
    }
}

/** A row's line as the host list words it (Screens.kt HostCard, the whole sentence). */
private fun line(s: HostStatus) = when (s) {
    HostStatus.Checking -> "检查中…"
    HostStatus.Online -> "在线"
    is HostStatus.Offline -> "离线 · " + s.why
    is HostStatus.Refused -> "被拒绝 · " + s.why
}
