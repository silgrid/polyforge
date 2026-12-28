package dev.polyforge.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The host list's look at each host, pure for the JVM tests; MainActivity runs it in its lifecycle scope (main thread).
 * A probe without an answer is tried again for up to `windowMs` before the row says 离线: right after the embedded node
 * turns Running, the path to the host needs a few seconds more than one probe lasts (≈5.2 s in the tsbridge lab). Any
 * answer settles at once. A new look at a host replaces the one in flight, whose result never lands: probes finish out of
 * order, and an older failure must not overwrite a newer success. `blocked`: why the embedded node does not carry the
 * host now. `note` gets every attempt without an answer, for 「复制诊断」 (no secret).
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
    data class Config(val windowMs: Long = 20_000, val firstPauseMs: Long = 1_000, val maxPauseMs: Long = 4_000, val networkDebounceMs: Long = 2_000)

    private val looks = HashMap<String, Job>()
    private var networkWait: Job? = null

    fun checkAll(hosts: List<Host>) = hosts.forEach { check(it) }

    /** Replaces a look in flight. */
    fun check(h: Host) {
        looks.remove(h.id)?.cancel()
        if (h.revoked) return
        blocked(h)?.let { publish(h.id, HostStatus.Offline(it)); return }
        publish(h.id, HostStatus.Checking)
        looks[h.id] = scope.launch { publish(h.id, look(h)) }
    }

    /** `hosts` are looked at once, when the changes have settled. */
    fun networkChanged(hosts: () -> List<Host>) {
        networkWait?.cancel()
        networkWait = scope.launch {
            delay(cfg.networkDebounceMs)
            note("host list: network changed → looking at every host again")
            checkAll(hosts())
        }
    }

    private suspend fun look(h: Host): HostStatus {
        val t0 = now() // a look without an answer is bounded from here
        var pause = cfg.firstPauseMs
        var attempt = 0
        while (true) {
            attempt++
            val r = probe(h)
            val f = (r as? HostApi.Result.Err)?.failure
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
}
