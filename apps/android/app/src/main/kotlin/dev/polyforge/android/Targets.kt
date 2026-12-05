package dev.polyforge.android

import java.net.URI

/** Pure helpers (JVM unit tests): which URLs go through the embedded node and what the proxy allowlist is. */
object Targets {
    data class Target(val scheme: String, val host: String, val port: Int) {
        val hostPort get() = (if (host.contains(':')) "[$host]" else host) + ":" + port
        val origin get() = "$scheme://" + (if (host.contains(':')) "[$host]" else host) +
            (if ((scheme == "http" && port == 80) || (scheme == "https" && port == 443)) "" else ":$port")
    }

    /** http(s) URL without user info → Target; anything else → null. */
    fun parse(url: String?): Target? {
        if (url.isNullOrBlank()) return null
        val u = try { URI(url.trim()) } catch (_: Exception) { return null }
        val scheme = u.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (u.rawUserInfo != null) return null
        val host = u.host?.lowercase()?.removePrefix("[")?.removeSuffix("]") ?: return null
        val port = if (u.port > 0) u.port else if (scheme == "https") 443 else 80
        return Target(scheme, host, port)
    }

    /** plan §2.2: *.ts.net, 100.64.0.0/10 and the private test domain go through the embedded node. */
    fun isTailnet(t: Target, extraSuffixes: List<String> = emptyList()): Boolean {
        if (t.host.endsWith(".ts.net")) return true
        if (extraSuffixes.any { it.isNotEmpty() && t.host.endsWith(it) }) return true
        val parts = t.host.split('.')
        if (parts.size == 4 && parts.all { p -> p.toIntOrNull()?.let { it in 0..255 } == true }) {
            val a = parts[0].toInt(); val b = parts[1].toInt()
            return a == 100 && b in 64..127
        }
        return false
    }

    /** Allowlist string for Tsbridge.setTargets. */
    fun allowlist(ts: List<Target>): String = ts.map { it.hostPort }.distinct().joinToString(",")
}
