package dev.polyforge.android

import org.json.JSONObject
import java.util.Locale
import kotlin.math.roundToLong

/**
 * What the native loading screen shows until the page's first screen, and when it gives up. Pure (PageLoadTest).
 * - Ready: <html data-pf-boot="ready">; a page without the boot guard (window.__pfBoot) once its document is complete.
 *   Only a marker read in a document that started after the latest navigation counts (the bridge's hello): a load that a
 *   reload replaced reports its own finish.
 * - Failed: the page's fatal marker; no byte for `stallMs` where bytes are counted; a loaded page that did not start within
 *   `startMs`; `capMs` in the page phase. Clocks pause in the background: Android 15+ blocks a background app's network.
 */
class PageLoad(private val now: () -> Long, val cfg: Config = Config()) {
    /**
     * stallMs: Chromium gives a proxy tunnel 10 s to connect and the ConnectionWatch's recovery settles within about 50 s, so a
     * minute without one byte is a dead link, while 12 KB/s delivers a byte every few milliseconds. capMs: a 1.8 MB page at
     * 12–25 KB/s takes about 3 min; 10 min still lets a 6 MB page through at 10 KB/s. startMs: a loaded page renders its first
     * screen in well under a second.
     */
    data class Config(val stallMs: Long = 60_000, val startMs: Long = 60_000, val capMs: Long = 10 * 60_000, val slowAfterMs: Long = 15_000)

    enum class Step(val key: String, val label: String) {
        TAILNET("tailnet", "连接 Tailscale"), LOGIN("login", "登录主机"), DOWNLOAD("download", "下载主机页面"), START("start", "启动页面")
    }

    enum class Mark { DONE, ACTIVE, PENDING }
    data class Row(val step: Step, val mark: Mark, val ms: Long?, val detail: String?)
    data class View(val rows: List<Row>, val elapsedMs: Long, val slow: Boolean)

    /** `root` = the page's #root exists (not an error page), `complete` = readyState. */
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
    /** The page itself is on its way (navigation issued), not a step before it. */
    val inPagePhase get() = outcome == Outcome.Loading && pagePhase
    /** For 「复制诊断」, oldest first. */
    val log = ArrayDeque<String>()

    private var steps = emptyList<Step>()
    private var current = 0
    private val stepMs = HashMap<Step, Long>()
    private var stepSince = 0L
    private var begun = 0L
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

    /** Every clock starts from now; signals of the page before it do not count. */
    fun begin(steps: List<Step>) {
        this.steps = steps
        current = 0
        stepMs.clear()
        begun = now(); stepSince = begun
        gen = 0; docGen = -1
        pagePhase = false
        pageFgMs = 0; fgSince = begun
        loadedAt = null
        base = null; received = null; samples.clear()
        outcome = Outcome.Loading
        record("begin ${steps.joinToString(",") { it.key }}")
    }

    fun step(s: Step) {
        val i = steps.indexOf(s)
        if (outcome != Outcome.Loading || i < 0 || i == current) return
        val t = now()
        if (i > current) for (k in current until i) stepMs[steps[k]] = if (k == current) t - stepSince else 0L
        current = i; stepSince = t
        record("step ${s.key}")
    }

    /** A page that already showed loads again. */
    fun navigation(gen: Int) {
        if (outcome != Outcome.Loading) begin(listOf(Step.DOWNLOAD, Step.START))
        this.gen = gen
        if (!pagePhase) { pagePhase = true; fgSince = now(); pageFgMs = 0 }
        loadedAt = null
        step(Step.DOWNLOAD)
        progress()
        record("navigation $gen")
    }

    /** The bridge's hello from the page's origin. */
    fun document(gen: Int) {
        if (outcome != Outcome.Loading || gen != this.gen) return
        docGen = gen
        progress()
        record("document $gen")
    }

    /** The page registered the back button: the first thing main.tsx does. */
    fun script() {
        if (outcome != Outcome.Loading || docGen != gen) return
        step(Step.START)
        progress()
    }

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

    /** `total` is cumulative; null: not counted, e.g. a direct or plain-http host. */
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

    /** Call about twice a second while Loading. */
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

    /** An error or a Tailscale gate is shown instead; other outcomes stay. */
    fun cancel() {
        if (outcome != Outcome.Loading) return
        record("cancel")
        outcome = Outcome.Idle
    }

    fun view(): View? {
        if (outcome != Outcome.Loading) return null
        val t = now()
        val rows = steps.mapIndexed { i, s ->
            when {
                i < current -> Row(s, Mark.DONE, stepMs[s], null)
                i > current -> Row(s, Mark.PENDING, null, null)
                else -> Row(s, Mark.ACTIVE, null, if (s == Step.DOWNLOAD) received?.let { "已收到 ${size(it)}${speed()?.let { v -> " · $v" } ?: ""}" } else null)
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
