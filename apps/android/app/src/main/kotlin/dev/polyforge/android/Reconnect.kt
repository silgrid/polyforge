package dev.polyforge.android

import java.time.Instant

/**
 * What the shell does when the network moves under a tailnet host's page, the embedded node comes back, or the page's main
 * frame fails. Pure (JVM tests): the Activity feeds events and executes the returned actions.
 * - Never reload the page to "reconnect": it keeps its state, and its own reconnection, the proxy's CONNECT retry (≤ 8 s) and
 *   the re-auth bring it back. Only a page whose main frame failed is reloaded, each time after a probe succeeded.
 * - Another Network or interface after a settled burst closes the stale tunnels. Either way a quiet probe decides; only a
 *   failed one starts the recovery (Bar), and only repeated failures show the error state, which goes on probing.
 */
class ConnectionWatch(private val now: () -> Long, val cfg: Config = Config()) {
    data class Config(
        val debounceMs: Long = 1_500,
        val maxSettleMs: Long = 5_000,
        /** No bar yet: covers tsnet's rebind after a real change. */
        val quietProbeMs: Long = 12_000,
        /** With the bar shown; `maxFailedProbes` of them before the error state. */
        val recoveryProbeMs: Long = 10_000,
        val maxFailedProbes: Int = 3,
        val retryPauseMs: Long = 2_000,
        val failedPauseMs: Long = 10_000,
        val logSize: Int = 120,
    )

    /** No address in it: it goes to the diagnostics. */
    data class Net(val handle: Long, val iface: String?, val transports: String, val validated: Boolean) {
        override fun toString() = "net=$handle iface=${iface ?: "?"} transports=${transports.ifEmpty { "-" }}${if (validated) " validated" else ""}"
    }

    sealed class Action {
        /** (Re)arm the one settle timer; the Activity calls settled() when it fires. */
        data class Settle(val delayMs: Long) : Action()
        /** Waits for Running first when `waitNode`; report with probed(gen, …). */
        data class Probe(val gen: Int, val timeoutMs: Long, val delayMs: Long, val waitNode: Boolean) : Action()
        data class CloseTunnels(val why: String) : Action()
        data class Bar(val show: Boolean) : Action()
        data class Error(val message: String) : Action()
        object HideError : Action()
        data class Reload(val why: String) : Action()
    }

    sealed class State {
        object Idle : State()
        data class Settling(val first: Long, val kinds: Set<String>) : State()
        data class Checking(val real: Boolean) : State()
        data class Recovering(val failures: Int, val pageBroken: Boolean, val noNetwork: Boolean) : State()
        data class Failed(val pageBroken: Boolean) : State()
    }

    var state: State = State.Idle; private set
    /** The default network at the last settled burst (what "same network" is compared with). */
    var stable: Net? = null; private set
    /** A tailnet host's page is shown and the embedded node carries it. Otherwise events are only logged. */
    var active = false; private set
    private var gen = 0
    private var autoReloads = 0
    /**
     * In the background Android may block the app's network (15+: onBlockedStatusChanged) and MIUI freezes processes: probing
     * there only produces false failures, so events are noted and judged once the app is back.
     */
    var foreground = true; private set
    private var changedWhileAway = false
    val log = ArrayDeque<String>()
    var onNote: (String) -> Unit = {}

    fun note(what: String) {
        onNote(what)
        log.addLast("${Instant.ofEpochMilli(now())} $what")
        while (log.size > cfg.logSize) log.removeFirst()
    }

    fun setActive(on: Boolean, current: Net?): List<Action> {
        if (on == active) return emptyList()
        active = on
        note(if (on) "watch on ($current)" else "watch off")
        if (!on) {
            val wasShowing = state is State.Recovering || state is State.Failed
            state = State.Idle; gen++
            return if (wasShowing) listOf(Action.Bar(false)) else emptyList()
        }
        stable = current
        state = State.Idle
        return emptyList()
    }

    /** Back in front after network events: one settled check. */
    fun setForeground(on: Boolean): List<Action> {
        if (on == foreground) return emptyList()
        foreground = on
        if (!on) {
            changedWhileAway = false
            if (state == State.Idle) return emptyList()
            note("background: checks paused (checked again on return)")
            changedWhileAway = true
            gen++
            if (state is State.Failed) return emptyList() // the error state stays on the screen
            val recovering = state as? State.Recovering
            if (recovering?.pageBroken != true) state = State.Idle // a broken page still needs its reload
            return if (recovering != null) listOf(Action.Bar(false)) else emptyList()
        }
        if (!active || !changedWhileAway) return emptyList()
        changedWhileAway = false
        if (state is State.Failed) return probeFailed(0)
        if ((state as? State.Recovering)?.pageBroken == true) {
            state = State.Recovering(0, pageBroken = true, noNetwork = false)
            return listOf(Action.Bar(true), Action.Probe(++gen, cfg.recoveryProbeMs, 0, waitNode = true))
        }
        note("foreground after network events in the background → check")
        state = State.Settling(now(), setOf("while away"))
        return listOf(Action.Settle(cfg.debounceMs))
    }

    /** `kind`: available/lost/link/caps/blocked; `current`: the default network after it (null = none). */
    fun network(kind: String, current: Net?): List<Action> {
        note("network $kind ${current ?: "none"}" + if (!foreground) " (background)" else "")
        if (!active) { stable = current; return emptyList() }
        if (!foreground) { changedWhileAway = true; return emptyList() }
        return when (val s = state) {
            is State.Settling -> {
                state = s.copy(kinds = s.kinds + kind)
                listOf(Action.Settle(minOf(cfg.debounceMs, maxOf(0, s.first + cfg.maxSettleMs - now()))))
            }
            State.Idle, is State.Checking -> {
                gen++ // a quiet probe in flight answers for the old situation
                state = State.Settling(now(), setOf(kind))
                listOf(Action.Settle(cfg.debounceMs))
            }
            is State.Recovering -> {
                if (s.noNetwork && current != null) {
                    state = s.copy(noNetwork = false)
                    stable = current
                    note("recovery: a network is back, probing")
                    listOf(Action.Probe(++gen, cfg.recoveryProbeMs, cfg.debounceMs, waitNode = true))
                } else {
                    if (current == null) state = s.copy(noNetwork = true)
                    val real = isReal(stable, current)
                    if (current != null) stable = current
                    if (real) listOf(Action.CloseTunnels("default network changed during recovery")) else emptyList()
                }
            }
            is State.Failed -> {
                if (current == null) return emptyList()
                note("recovery: network event while failed, trying again")
                stable = current
                state = State.Recovering(0, s.pageBroken, false)
                listOf(Action.HideError, Action.Bar(true), Action.Probe(++gen, cfg.recoveryProbeMs, cfg.debounceMs, waitNode = true))
            }
        }
    }

    fun settled(current: Net?): List<Action> {
        val s = state as? State.Settling ?: return emptyList()
        if (current == null) {
            note("settled: no network → recovery start (waiting for a network)")
            state = State.Recovering(0, pageBroken = false, noNetwork = true)
            return listOf(Action.Bar(true), Action.CloseTunnels("no network"))
        }
        val real = isReal(stable, current)
        val before = stable
        stable = current
        state = State.Checking(real)
        return if (real) {
            note("settled ${s.kinds.sorted()}: default network changed ($before → $current) → close tunnels, quiet probe")
            listOf(Action.CloseTunnels("default network changed"), Action.Probe(++gen, cfg.quietProbeMs, 0, waitNode = false))
        } else {
            note("settled ${s.kinds.sorted()}: same default network → quiet probe")
            listOf(Action.Probe(++gen, cfg.quietProbeMs, 0, waitNode = false))
        }
    }

    /** `g`: the gen of its Probe action; stale ones are ignored. */
    fun probed(g: Int, ok: Boolean, detail: String): List<Action> {
        if (g != gen) { note("probe (stale) ${if (ok) "ok" else "failed"} $detail"); return emptyList() }
        return when (val s = state) {
            is State.Checking -> if (ok) {
                note("probe ok $detail → nothing to do")
                state = State.Idle
                emptyList()
            } else {
                note("probe failed $detail → recovery start")
                state = State.Recovering(0, pageBroken = false, noNetwork = false)
                listOf(Action.Bar(true), Action.CloseTunnels("probe failed"), Action.Probe(++gen, cfg.recoveryProbeMs, 0, waitNode = true))
            }
            is State.Recovering -> if (ok) {
                recovered(s.pageBroken, detail)
            } else {
                val f = s.failures + 1
                if (f >= cfg.maxFailedProbes) {
                    note("probe failed $detail ($f/${cfg.maxFailedProbes}) → failed: error state")
                    fail(s.pageBroken)
                } else {
                    note("probe failed $detail ($f/${cfg.maxFailedProbes}), again")
                    state = s.copy(failures = f)
                    listOf(Action.Probe(++gen, cfg.recoveryProbeMs, cfg.retryPauseMs, waitNode = true))
                }
            }
            // A probe that fails again is not noted: a long outage would push its start out of the log.
            is State.Failed -> if (ok) listOf(Action.HideError) + recovered(s.pageBroken, detail) else probeFailed(cfg.failedPauseMs)
            else -> emptyList()
        }
    }

    private fun recovered(pageBroken: Boolean, detail: String): List<Action> {
        note("recovered: probe ok $detail" + if (pageBroken) " → reload (the page's main frame had failed)" else " → page kept")
        state = State.Idle
        if (!pageBroken) return listOf(Action.Bar(false))
        autoReloads++
        return listOf(Action.Bar(false), Action.Reload("main frame failed during the outage"))
    }

    private fun fail(pageBroken: Boolean): List<Action> {
        state = State.Failed(pageBroken)
        return listOf(Action.Bar(false), Action.Error(UNREACHABLE)) + probeFailed(cfg.failedPauseMs)
    }

    /** In the background the next probe waits for the return. */
    private fun probeFailed(delayMs: Long): List<Action> {
        if (!foreground) { changedWhileAway = true; return emptyList() }
        return listOf(Action.Probe(++gen, cfg.recoveryProbeMs, delayMs, waitNode = true))
    }

    /** The node needs Running and a path before the page's requests flow. */
    fun nodeRestarted(): List<Action> {
        note("node restarted after a background close → recovery start")
        if (!active) return emptyList()
        changedWhileAway = false
        val failed = state as? State.Failed
        val pageBroken = failed?.pageBroken ?: (state as? State.Recovering)?.pageBroken ?: false
        state = State.Recovering(0, pageBroken, noNetwork = false)
        return listOfNotNull(Action.HideError.takeIf { failed != null }, Action.Bar(true), Action.CloseTunnels("node restarted"),
            Action.Probe(++gen, cfg.recoveryProbeMs, 0, waitNode = true))
    }

    /**
     * Whether a failed main frame is the watch's to bring back, not an error to show: no answer from the host (`httpStatus` 0),
     * or, after the watch's own reload, a proxy in front of it saying it is not up yet.
     */
    fun recovers(httpStatus: Int, tls: Boolean) = active && !tls && (httpStatus == 0 || httpStatus in 502..504 && autoReloads > 0)

    /** A page that already got one automatic reload and failed again shows the error at once. */
    fun pageFailed(detail: String): List<Action> {
        note("page main frame failed: $detail")
        if (!active) return emptyList()
        return when (val s = state) {
            is State.Recovering -> { state = s.copy(pageBroken = true); emptyList() }
            is State.Failed -> { state = State.Failed(true); emptyList() }
            else -> if (autoReloads >= 1) {
                note("→ failed: error state (the automatic reload did not help)")
                fail(pageBroken = true)
            } else {
                note("→ recovery start (reload once the host answers)")
                state = State.Recovering(0, pageBroken = true, noNetwork = false)
                listOf(Action.Bar(true), Action.Probe(++gen, cfg.recoveryProbeMs, 0, waitNode = true))
            }
        }
    }

    /** The automatic-reload budget is back. */
    fun pageLoaded() { autoReloads = 0 }

    /** Keeps the page; one whose main frame failed reloads on success. */
    fun retry(): List<Action> {
        val s = state as? State.Failed ?: return emptyList()
        note("retry (user)")
        state = State.Recovering(0, s.pageBroken, false)
        return listOf(Action.HideError, Action.Bar(true), Action.Probe(++gen, cfg.recoveryProbeMs, 0, waitNode = true))
    }

    /** 「立即重试」 on the page's connection bar: during a recovery it probes now, and the earlier probe goes stale. */
    fun retryNow(): List<Action> = when (val s = state) {
        is State.Failed -> retry()
        is State.Recovering -> if (s.noNetwork) emptyList() else {
            note("retry now (page)")
            listOf(Action.Probe(++gen, cfg.recoveryProbeMs, 0, waitNode = true))
        }
        else -> emptyList()
    }

    fun reset(): List<Action> {
        val showing = state is State.Recovering
        state = State.Idle; gen++; autoReloads = 0
        note("reset (user)")
        return if (showing) listOf(Action.Bar(false)) else emptyList()
    }

    companion object {
        const val UNREACHABLE = "经内置 Tailscale 多次尝试都没有连通。请检查手机网络，或确认主机在线。页面已保留，正在自动重试，连通后会自己回到页面。"

        /** No network before = nothing to compare with = real. */
        fun isReal(before: Net?, after: Net?): Boolean {
            if (after == null) return before != null
            if (before == null) return true
            if (before.handle != after.handle) return true
            return before.iface != null && after.iface != null && before.iface != after.iface
        }
    }
}

object BackgroundPolicy {
    const val DEFAULT_MINUTES = 10
    const val MIN_MINUTES = 1
    const val MAX_MINUTES = 60

    fun clampMinutes(m: Int) = m.coerceIn(MIN_MINUTES, MAX_MINUTES)

    /** null = never (the keep-alive service runs). */
    fun closeAfterMs(minutes: Int, keepAlive: Boolean, debugOverrideSec: Int?): Long? = when {
        keepAlive -> null
        debugOverrideSec != null && debugOverrideSec > 0 -> debugOverrideSec * 1000L
        else -> clampMinutes(minutes) * 60_000L
    }

    fun minutesText(m: Int) = if (m >= 60) "1 小时" else "$m 分钟"
}
