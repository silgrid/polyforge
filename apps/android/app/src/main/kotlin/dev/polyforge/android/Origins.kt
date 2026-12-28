package dev.polyforge.android

import java.net.URI

object Origins {
    private val ipv4 = Regex("""^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$""")
    private val label = Regex("""^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$""")
    private val ticketRe = Regex("""^v1\.([A-Za-z0-9_-]{43})(?:\.([A-Za-z0-9_-]{43}))?$""")

    fun validHost(host: String): Boolean {
        if (host.startsWith("[") && host.endsWith("]")) {
            val inner = host.substring(1, host.length - 1)
            return inner.contains(':') && inner.all { it.isLetterOrDigit() || it == ':' || it == '.' }
        }
        if (ipv4.matches(host)) return true
        if (host.length > 253 || host.endsWith(".")) return false
        val parts = host.split('.')
        if (parts.all { p -> p.isNotEmpty() && p.all { it.isDigit() } }) return false
        return parts.all { label.matches(it) }
    }

    fun origin(url: String?): String? {
        if (url.isNullOrBlank()) return null
        val u = try { URI(url.trim()) } catch (_: Exception) { return null }
        val scheme = u.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (u.rawUserInfo != null) return null
        val rawHost = u.host ?: return null
        val host = rawHost.lowercase()
        if (!validHost(host)) return null
        val port = u.port
        if (port == 0 || port > 65535) return null
        val default = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
        return "$scheme://$host" + if (port < 0 || default) "" else ":$port"
    }

    fun manualOrigin(input: String): String? {
        var s = input.trim()
        if (s.isEmpty() || s.any { it.isWhitespace() }) return null
        if (!s.contains("://")) s = "http://$s"
        val u = try { URI(s) } catch (_: Exception) { return null }
        if (u.rawQuery != null || u.rawFragment != null) return null
        val path = u.rawPath ?: ""
        if (path.isNotEmpty() && path != "/" && path != "/app" && !path.startsWith("/app/")) return null
        return origin(s)
    }

    data class PairingLink(val origin: String, val ticket: String, val pin: String? = null) {
        override fun toString() = "PairingLink($origin, ticket=…, pin=$pin)"
    }

    fun pairingLink(text: String?): PairingLink? {
        if (text == null) return null
        val s = text
        if (s.length > 512 || s.any { it.isWhitespace() || it.code < 0x20 }) return null
        val u = try { URI(s) } catch (_: Exception) { return null }
        val scheme = u.scheme ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (u.rawUserInfo != null || u.rawQuery != null) return null
        if (u.rawPath != "/app/pair") return null
        val m = ticketRe.matchEntire(u.rawFragment ?: return null) ?: return null
        val o = origin("$scheme://${u.rawAuthority}") ?: return null
        if (u.host == null || u.host != u.host.lowercase()) return null
        return PairingLink(o, m.groupValues[1], m.groupValues[2].ifEmpty { null })
    }

    fun hostAddressCode(text: String?): String? {
        if (text == null || text.length > 512 || text.any { it.isWhitespace() || it.code < 0x20 }) return null
        if (pairingLink(text) != null) return null
        val u = try { URI(text) } catch (_: Exception) { return null }
        if (u.rawUserInfo != null) return null
        val path = u.rawPath ?: ""
        if (path == "/app/pair") return null
        if (path.isNotEmpty() && path != "/" && path != "/app" && !path.startsWith("/app/")) return null
        return origin(text)
    }

    @Volatile var tailnetSuffix: String? = null

    fun isTailnet(origin: String): Boolean = Targets.parse(origin)?.let { t ->
        Targets.isTailnet(t, listOfNotNull(tailnetSuffix?.trim('.')?.takeIf { it.isNotEmpty() }?.let { ".$it" }))
    } ?: false

    fun isCleartext(origin: String): Boolean = origin.startsWith("http://") && !isTailnet(origin)

    fun appUrl(origin: String) = "$origin/app/"

    fun allowsAppNavigation(activeOrigin: String?, url: String): Boolean {
        if (activeOrigin == null) return false
        val u = try { URI(url) } catch (_: Exception) { return false }
        if (u.rawUserInfo != null) return false
        if (origin(url) != activeOrigin) return false
        val path = u.rawPath ?: return false
        return path.startsWith("/app/") && !Regex("%(2f|5c)", RegexOption.IGNORE_CASE).containsMatchIn(path)
    }

    fun isPreviewPage(activeOrigin: String?, url: String): Boolean {
        if (activeOrigin == null) return false
        val u = try { URI(url) } catch (_: Exception) { return false }
        if (u.rawUserInfo != null || origin(url) != activeOrigin) return false
        val path = u.rawPath ?: return false
        val port = Regex("^/preview/([1-9][0-9]{0,4})/").find(path)?.groupValues?.get(1)?.toInt() ?: return false
        return port <= 65_535 && !Regex("%(2f|5c)", RegexOption.IGNORE_CASE).containsMatchIn(path)
    }

    fun externalAllowed(url: String): Boolean {
        val scheme = try { URI(url).scheme?.lowercase() } catch (_: Exception) { null }
        return scheme == "http" || scheme == "https"
    }

    fun displayName(origin: String): String = origin.substringAfter("://")
}
