package dev.polyforge.android

import org.json.JSONObject
import java.util.Locale
import kotlin.math.roundToLong

/**
 * Opening a host page (ANDLOAD; the owner's phone 2026-12-03: about 3 minutes of white page at 12–25 KB/s): what the
 * native loading screen shows from the tap to the page's first screen, and when it gives up. Pure (PageLoadTest);
 * MainActivity feeds it the open flow, WebShell's navigations and new documents, the page's boot marker (V/client README
 * 「页面启动标记」) and the embedded proxy's byte counter, and shows `view()` until `outcome` leaves Loading.
 *
 * - Ready: <html data-pf-boot="ready">; a page without the boot guard (window.__pfBoot; dev.26 hosts) once its document
 *   is complete. Only a document the shell saw start after the latest navigation counts (the bridge's hello), and only
 *   a marker read in that document: a load that was replaced (a reload) reports its own finish, which never counts.
 *   Nothing is decided from a fixed wait after a load.
 * - Failed: the page's fatal marker (any code); no byte for `stallMs` where bytes are counted (an https tailnet host
 *   through the embedded proxy: a slow link that keeps moving never times out); a loaded page that did not start within
 *   `startMs`; `capMs` of foreground time in the page phase. Clocks pause while the app is in the background (Android
 *   15+ blocks a background app's network). Before the page phase the open flow's own limits apply (awaitReady, HostApi).
 */
class PageLoad(private val now: () -> Long, val cfg: Config = Config()) {
    /**
     * stallMs 60 s: Chromium gives a proxy tunnel 10 s to connect and the ConnectionWatch's recovery (12 s quiet probe,
     * then 3 × (10 s probe + 2 s)) settles within about 50 s; a minute without one byte in the foreground is a dead link,
     * while 12 KB/s delivers a byte every few milliseconds. capMs 10 min: the owner's 1.8 MB page at 12–25 KB/s took about
     * 3 min; 10 min still lets a 6 MB page through at 10 KB/s. startMs 60 s: a loaded page renders its first screen in
     * well under a second.
     */
    data class Config(val stallMs: Long = 60_000, val startMs: Long = 60_000, val capMs: Long = 10 * 60_000, val slowAfterMs: Long = 15_000)

    enum class Step(val key: String, val label: String) {
        TAILNET("tailnet", "连接 Tailscale"), LOGIN("login", "登录主机"), DOWNLOAD("download", "下载主机页面"), START("start", "启动页面")
    }

    enum class Mark { DONE, ACTIVE, PENDING }
    data class Row(val step: Step, val mark: Mark, val ms: Long?, val detail: String?)
    /** `slow`: the page phase has taken a while, the screen explains why (first download, later from the cache). */
    data class View(val rows: List<Row>, val elapsedMs: Long, val slow: Boolean)

    /** The boot marker as WebShell reads it: `root` = the page's #root exists (not an error page), `complete` = readyState. */
    data class Marker(val boot: String?, val fatal: String?, val message: String?, val guard: Boolean, val root: Boolean, val complete: Boolean) {
        companion object {
            /** evaluateJavascript's JSON of WebShell.BOOT_PROBE; null for anything else (no document, a script error). */
            fun parse(json: String?): Marker? = try {
                val o = JSONObject(json ?: return null)
                fun str(k: String) = if (o.isNull(k)) null else o.optString(k)
                Marker(str("boot"), str("fatal"), str("message"), o.optBoolean("guard"), o.optBoolean("root"), o.optBoolean("complete"))
            } catch (_: Exception) { null }
        }
    }

    sealed class Outcome {
        object Idle : Outcome()
        object Loading : Outcome()
        object Ready : Outcome()
        /** `stop`: end the load in flight (a timeout); a fatal page stays loaded with its own screen under the error. */
        data class Failed(val title: String, val message: String, val stop: Boolean) : Outcome()
    }

    var outcome: Outcome = Outcome.Idle; private set
    /** Transitions for 「复制诊断」 (`load`), oldest first. */
    val log = ArrayDeque<String>()

    private var steps = emptyList<Step>()
    private var current = 0
    private val stepMs = HashMap<Step, Long>()
    private var stepSince = 0L
    private var begun = 0L
    private var note: String? = null
    private var gen = 0
    private var docGen = -1
    private var pagePhase = false
    private var fg = true
    private var fgSince = 0L
    private var pageFgMs = 0L
    private var lastProgress = 0L
    private var loadedAt: Long? = null
    private var base: Long? = null
    private var received: Long? = null
    private val samples = ArrayDeque<Pair<Long, Long>>()

    private fun record(what: String) {
        log.addLast("${now()} $what")
        while (log.size > 40) log.removeFirst()
    }

    /** A new open: `steps` in order, the first one active, every clock from now. */
    fun begin(steps: List<Step>) {
        this.steps = steps
        current = 0
        stepMs.clear()
        begun = now(); stepSince = begun
        note = null
        docGen = -1
        pagePhase = false
        pageFgMs = 0; fgSince = begun
        loadedAt = null
        base = null; received = null; samples.clear()
        outcome = Outcome.Loading
        record("begin ${steps.joinToString(",") { it.key }}")
    }

    /** Moves on to `s` (the steps before it are done). */
    fun step(s: Step) {
        val i = steps.indexOf(s)
        if (outcome != Outcome.Loading || i < 0 || i == current) return
        val t = now()
        if (i > current) for (k in current until i) stepMs[steps[k]] = if (k == current) t - stepSince else 0L
        current = i; stepSince = t; note = null
        record("step ${s.key}")
    }

    /** What the active step waits for (a 503 retry), null to clear. */
    fun note(text: String?) { note = text }

    /** WebShell issued navigation `gen` for the page (load, reload): the page phase; a shown page loads again. */
    fun navigation(gen: Int) {
        if (outcome != Outcome.Loading) begin(listOf(Step.DOWNLOAD, Step.START))
        this.gen = gen
        if (!pagePhase) { pagePhase = true; fgSince = now(); pageFgMs = 0 }
        loadedAt = null
        step(Step.DOWNLOAD)
        progress()
        record("navigation $gen")
    }

    /** The document of navigation `gen` exists (the bridge's hello from the page's origin). */
    fun document(gen: Int) {
        if (outcome != Outcome.Loading || gen != this.gen) return
        docGen = gen
        progress()
        record("document $gen")
    }

    /** The page's script runs (it registered the back button: the first thing main.tsx does). */
    fun script() {
        if (outcome != Outcome.Loading || docGen != gen) return
        step(Step.START)
        progress()
    }

    /** A boot-marker reading from navigation `gen`'s document; anything else is ignored. */
    fun marker(gen: Int, m: Marker): Outcome {
        if (outcome != Outcome.Loading || gen != this.gen || docGen != gen) return outcome
        when {
            m.fatal != null -> fail("主机页面无法启动", "页面报告启动失败（代码 ${m.fatal}）：${(m.message ?: "").take(300)}", stop = false)
            m.boot == "ready" -> ready()
            !m.guard && m.root && m.complete -> ready() // dev.26: no boot guard, its load event is all there is
            m.complete && loadedAt == null -> { loadedAt = now(); step(Step.START); progress(); record("loaded") }
        }
        return outcome
    }

    /** The proxy's cumulative byte count for the host (null: not counted, e.g. a direct or plain-http host). */
    fun bytes(total: Long?) {
        if (outcome != Outcome.Loading || !pagePhase) return
        if (total == null) { if (base == null) received = null; return }
        val b = base ?: total.also { base = it }
        val r = total - b
        if (r > (received ?: 0L)) progress()
        received = r
        samples.addLast(now() to r)
        while (samples.size > 2 && now() - samples[1].first >= 5_000) samples.removeFirst()
    }

    fun foreground(on: Boolean) {
        if (on == fg) return
        val t = now()
        if (!on && pagePhase) pageFgMs += t - fgSince
        fg = on
        if (on) { fgSince = t; lastProgress = t; loadedAt = loadedAt?.let { t } }
        record(if (on) "foreground" else "background")
    }

    /** The timeouts (call about twice a second while Loading). */
    fun tick(): Outcome {
        if (outcome != Outcome.Loading || !pagePhase || !fg) return outcome
        val t = now()
        val got = received
        val l = loadedAt
        when {
            pageFgMs + (t - fgSince) >= cfg.capMs ->
                fail("主机页面加载超时", "10 分钟仍未加载完${got?.let { "（已收到 ${size(it)}）" } ?: ""}。网络太慢，请换个网络后重试。", stop = true)
            l != null && t - l >= cfg.startMs ->
                fail("主机页面没有启动", "页面已经下载完，但 ${cfg.startMs / 1000} 秒内没有完成启动。请重试；仍然这样时，请点「复制诊断」发给维护者。", stop = true)
            got != null && t - lastProgress >= cfg.stallMs ->
                fail("主机页面加载超时", "已经 ${cfg.stallMs / 1000} 秒没有收到主机页面的数据（已收到 ${size(got)}）。网络可能断了或太慢，请检查网络后重试。", stop = true)
        }
        return outcome
    }

    /** A load in flight is no longer waited for (an error or a Tailscale gate is shown instead); other outcomes stay. */
    fun cancel() {
        if (outcome != Outcome.Loading) return
        record("cancel")
        outcome = Outcome.Idle
    }

    /** The resume check may reload only a page that had started; a page still loading is never reloaded for being blank. */
    fun blankCheckAllowed() = outcome == Outcome.Ready

    fun view(): View? {
        if (outcome != Outcome.Loading) return null
        val t = now()
        val rows = steps.mapIndexed { i, s ->
            when {
                i < current -> Row(s, Mark.DONE, stepMs[s], null)
                i > current -> Row(s, Mark.PENDING, null, null)
                else -> Row(s, Mark.ACTIVE, null, note ?: if (s == Step.DOWNLOAD) received?.let { "已收到 ${size(it)}${speed()?.let { v -> " · $v" } ?: ""}" } else null)
            }
        }
        val pageMs = if (pagePhase) pageFgMs + (if (fg) t - fgSince else 0) else 0
        return View(rows, t - begun, pagePhase && pageMs >= cfg.slowAfterMs)
    }

    private fun speed(): String? {
        if (samples.size < 2) return null
        val (t0, b0) = samples.first()
        val (t1, b1) = samples.last()
        if (t1 - t0 < 2_000) return null
        return "${((b1 - b0) * 1000.0 / (t1 - t0) / 1024).roundToLong()} KB/s"
    }

    private fun progress() { lastProgress = now() }

    private fun ready() {
        stepMs[steps[current]] = now() - stepSince
        outcome = Outcome.Ready
        record("ready after ${now() - begun} ms${received?.let { ", $it bytes" } ?: ""}")
    }

    private fun fail(title: String, message: String, stop: Boolean) {
        outcome = Outcome.Failed(title, message, stop)
        record("failed: $title")
    }

    companion object {
        fun size(bytes: Long): String =
            if (bytes < 1_048_576) "${(bytes / 1024.0).roundToLong()} KB" else String.format(Locale.ROOT, "%.1f MB", bytes / 1_048_576.0)

        fun elapsedText(ms: Long): String {
            val s = ms / 1000
            return if (s < 60) "已等待 $s 秒" else "已等待 ${s / 60} 分 ${s % 60} 秒"
        }
    }
}
