package dev.polyforge.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The host list's look at each host (ANDSTATUS, owner 12-05 on a real phone: 「离线 · 连不上主机（网络错误）」 for a host that
 * opened fine, the embedded Tailscale connected). Pure for the JVM tests; MainActivity hands in the probe (HostApi.probe,
 * 5 s), the node's state and the row, and runs it in its lifecycle scope (main thread).
 *
 * Why the row lied: one probe per trigger, and its result stayed. The list probes the moment the embedded node turns
 * Running (also after the background close and the restart on return), when the path to the host still needs a few
 * seconds (tsbridge lab: ≈5.2 s after a restart, longer than the probe; proxy.go saw the same on a real phone), and
 * overlapping probes landed in the order they finished, so an older failure could overwrite a newer success.
 *
 * - A probe without an answer (Failure.Unreachable) is tried again (pauses 1, 2, 4, 4… s) for up to `windowMs` while the
 *   row says 「检查中…」; the row says 离线 with the last reason only after that. An answer (online, a refusal, TLS, not
 *   Polyforge) settles at once.
 * - A host answering 503 remote-reconnecting (B15, #307): the row says 「主机正在重新连接，稍后自动恢复」 and the host is
 *   looked at again after its Retry-After (1–10 s) until it answers otherwise; after `reconnectWindowMs` the row says it
 *   is still reconnecting and how to look again.
 * - `blocked` (the embedded node does not carry the host now: closed, logging in, starting) ends a look with its sentence.
 * - A new look at a host (「⋯ › 刷新状态」, the list shown again, the node Running, a network change) replaces the one in
 *   flight, whose result never lands.
 * - Network changes while the list is shown: one look at every host after `networkDebounceMs` without another change.
 * - Every attempt without an answer and its cause go to `note` (「复制诊断」); no secret is in them.
 */
class HostChecks(
    private val scope: CoroutineScope,
    private val now: () -> Long,
    private val probe: suspend (Host) -> HostApi.Result<HostApi.Probe>,
    private val blocked: (Host) -> String?,
    private val describe: (Host, HostApi.Failure) -> String,
    private val publish: (String, HostStatus) -> Unit,
    private val note: (String) -> Unit = {},
    val cfg: Config = Config(),
) {
    data class Config(val windowMs: Long = 20_000, val firstPauseMs: Long = 1_000, val maxPauseMs: Long = 4_000, val networkDebounceMs: Long = 2_000,
        val reconnectWindowMs: Long = 60_000)

    private val looks = HashMap<String, Job>()
    private var networkWait: Job? = null

    fun checkAll(hosts: List<Host>) = hosts.forEach { check(it) }

    /** Looks at `h` now (replacing a look in flight): the node's state at once, else 「检查中…」 and then the result. */
    fun check(h: Host) {
        looks.remove(h.id)?.cancel()
        if (h.revoked) return
        blocked(h)?.let { publish(h.id, HostStatus.Offline(it)); return }
        publish(h.id, HostStatus.Checking)
        looks[h.id] = scope.launch { publish(h.id, look(h)) }
    }

    /** A network callback while the list is shown: `hosts` are looked at once the changes have settled. */
    fun networkChanged(hosts: () -> List<Host>) {
        networkWait?.cancel()
        networkWait = scope.launch {
            delay(cfg.networkDebounceMs)
            note("host list: network changed → looking at every host again")
            checkAll(hosts())
        }
    }

    private suspend fun look(h: Host): HostStatus {
        var t0 = now() // a look without an answer is bounded from here (the last answer)
        var pause = cfg.firstPauseMs
        var attempt = 0
        var reconnectingSince = -1L
        while (true) {
            attempt++
            val r = probe(h)
            val f = (r as? HostApi.Result.Err)?.failure
            if (f is HostApi.Failure.Reconnecting) {
                if (reconnectingSince < 0) { reconnectingSince = now(); publish(h.id, HostStatus.Offline(RECONNECTING)) }
                val wait = (f.retryAfterSec ?: 1).coerceIn(1, 10) * 1_000L
                if (now() + wait - reconnectingSince > cfg.reconnectWindowMs) {
                    note("host list: ${h.id} still reconnecting after ${(now() - reconnectingSince) / 1000} s")
                    return HostStatus.Offline(STILL_RECONNECTING)
                }
                delay(wait)
                blocked(h)?.let { return HostStatus.Offline(it) }
                t0 = now(); pause = cfg.firstPauseMs
                continue
            }
            if (f !is HostApi.Failure.Unreachable) {
                if (attempt > 1) note("host list: ${h.id} answered on attempt $attempt after ${(now() - t0) / 100 / 10.0} s")
                return status(h, r)
            }
            val gave = now() + pause - t0 > cfg.windowMs
            note("host list: ${h.id} attempt $attempt without an answer (${f.cause.ifEmpty { f.message }})" +
                if (gave) " → 离线 after ${(now() - t0) / 1000} s" else ", again in ${pause / 1000} s")
            if (gave) return HostStatus.Offline(describe(h, f))
            delay(pause)
            pause = minOf(pause * 2, cfg.maxPauseMs)
            blocked(h)?.let { return HostStatus.Offline(it) }
        }
    }

    private fun status(h: Host, r: HostApi.Result<HostApi.Probe>): HostStatus = when (r) {
        is HostApi.Result.Ok -> HostStatus.Online
        is HostApi.Result.Err -> when (r.failure) {
            is HostApi.Failure.Refused -> HostStatus.Refused(describe(h, r.failure))
            else -> HostStatus.Offline(describe(h, r.failure))
        }
    }

    companion object {
        const val RECONNECTING = "主机正在重新连接，稍后自动恢复"
        const val STILL_RECONNECTING = "主机仍在重新连接。稍后可在「⋯ › 刷新状态」再查看"
    }
}
