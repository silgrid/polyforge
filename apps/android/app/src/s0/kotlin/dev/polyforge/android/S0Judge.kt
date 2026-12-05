package dev.polyforge.android

/**
 * One WebView load as the S0 self-check sees it (pure, JVM-tested). AND-DIAG: WebView posts onPageFinished for
 * navigations that never commit — the ERR_ABORTED compat callback of a navigation the new loadUrl cancelled (phone
 * run 1: 7 ms, title of the old page 'about:blank') and, with IgnoreDuplicateNavs, synthetic ones for ignored duplicate
 * loads. So a load is finished only by onPageFinished for the target origin AFTER a main-frame commit of that origin
 * seen since this load started, or by a main-frame net error / SSL error for it.
 */
class NavGate(val url: String, private val clock: () -> Long = { System.nanoTime() / 1_000_000 }) {
    data class Result(
        val url: String, val title: String, val ms: Long, val error: String?, val httpStatus: Int, val ssl: String?,
        val committed: Boolean, val committedUrl: String?,
    )

    private val origin = Targets.parse(url)?.origin
    private val startAt = clock()
    var started = false; private set
    var committedUrl: String? = null; private set
    var httpStatus = 0; private set
    var done = false; private set

    fun sameOrigin(u: String?) = origin != null && Targets.parse(u)?.origin == origin

    fun onPageStarted(u: String) { if (sameOrigin(u)) started = true }

    /** doUpdateVisitedHistory / onPageCommitVisible: the main frame committed u. */
    fun onCommit(u: String) { if (sameOrigin(u)) committedUrl = u }

    fun onHttpError(u: String, status: Int) { if (sameOrigin(u)) httpStatus = status }

    /** null = not ours (no commit since this load started, or another origin): keep waiting. */
    fun onPageFinished(u: String, title: String): Result? {
        if (done || !sameOrigin(u) || committedUrl == null) return null
        return finish(title, null, null)
    }

    fun onMainFrameError(u: String, code: Int, description: String): Result? {
        if (done || !sameOrigin(u)) return null
        return finish("", "$code $description", null)
    }

    fun onSslError(u: String, primary: Int, title: String): Result? {
        if (done || !sameOrigin(u)) return null
        return finish(title, "ssl", "primary=$primary")
    }

    fun timeout(title: String) = finish(title, "timeout", null)

    private fun finish(title: String, error: String?, ssl: String?): Result {
        done = true
        return Result(url, title, clock() - startAt, error, httpStatus, ssl, committedUrl != null, committedUrl)
    }
}

/** Verdicts of the self-check page items (pure). */
object S0Judge {
    /** Proxy deltas during the loads: per-target connects / tunnel bytes / plain http, and other proxy hits. */
    data class Route(val connects: Long, val bytesDown: Long, val plainHttp: Long, val otherProxyHits: Long)

    data class Verdict(val result: String, val reached: Boolean, val routeOk: Boolean, val notes: List<String>)

    /**
     * reached: every load committed the target origin without a net or TLS error — ANY HTTP status counts (the host
     * answered; a 404 means "wrong path", not "no connectivity"). Route: via the proxy = a new CONNECT, plain http, or
     * bytes through an existing tunnel (a reload normally reuses the tunnel: phone run 2); direct = no proxy traffic.
     */
    fun page(results: List<NavGate.Result>, viaProxy: Boolean, route: Route, url: String): Verdict {
        val reached = results.isNotEmpty() && results.all { it.committed && it.error == null && it.ssl == null }
        val routeOk = if (viaProxy) route.connects + route.plainHttp > 0 || route.bytesDown > 0 else route.otherProxyHits == 0L
        val notes = mutableListOf<String>()
        val status = results.maxOfOrNull { it.httpStatus } ?: 0
        if (reached && status >= 400) notes += "host reached (HTTP $status); Polyforge pages live under /app/ — use ${normalizeAppUrl(url)}"
        else if (appPathMissing(url)) notes += "URL has no path; Polyforge pages live under /app/ — use ${normalizeAppUrl(url)}"
        return Verdict(if (reached && routeOk) "pass" else "fail", reached, routeOk, notes)
    }

    fun appPathMissing(url: String): Boolean {
        val u = try { java.net.URI(url.trim()) } catch (_: Exception) { return false }
        return Targets.parse(url) != null && (u.rawPath.isNullOrEmpty() || u.rawPath == "/")
    }

    /** "https://host" or "https://host/" → "https://host/app/"; anything with a path stays as it is. */
    fun normalizeAppUrl(url: String): String {
        val t = url.trim()
        if (!appPathMissing(t)) return t
        return t.trimEnd('/') + "/app/"
    }
}
