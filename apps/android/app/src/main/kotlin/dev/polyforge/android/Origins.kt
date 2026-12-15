package dev.polyforge.android

import java.net.URI

/**
 * Pure URL rules of the shell (JVM unit tests): host origins, the pairing link of the host's QR code (AH §3.1), which
 * WebView navigations stay inside the app, and when a host is shown as 「明文」 (plan-android §2.6).
 */
object Origins {
    private val ipv4 = Regex("""^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$""")
    private val label = Regex("""^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$""")
    private val ticketRe = Regex("""^v1\.([A-Za-z0-9_-]{43})(?:\.([A-Za-z0-9_-]{43}))?$""")

    /** A host name the shell accepts: an FQDN or single label (letters, digits, hyphens), IPv4, or a bracketed IPv6. */
    fun validHost(host: String): Boolean {
        if (host.startsWith("[") && host.endsWith("]")) {
            val inner = host.substring(1, host.length - 1)
            return inner.contains(':') && inner.all { it.isLetterOrDigit() || it == ':' || it == '.' }
        }
        if (ipv4.matches(host)) return true
        if (host.length > 253 || host.endsWith(".")) return false
        val parts = host.split('.')
        if (parts.all { p -> p.isNotEmpty() && p.all { it.isDigit() } }) return false // a malformed IPv4
        return parts.all { label.matches(it) }
    }

    /** `scheme://host[:port]` with the default port dropped, lowercase; null for anything but http(s) without user info. */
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

    /** The host part of an origin, without brackets (as Targets has it). */
    fun target(origin: String): Targets.Target? = Targets.parse(origin)

    /**
     * What the user typed into 「手动填写」: an address with or without scheme (no scheme = http, the LAN/IP case of the
     * owner's example), optionally followed by `/` or `/app/…`. Query, fragment and other paths are refused, so the
     * shell never guesses which page was meant.
     */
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

    /** `pin`: the SHA-256 of the host's own certificate (base64url) when it serves HTTPS with the one it signed itself
     * (PinnedCa), else null (a tailnet host's public certificate, a plain http host). */
    data class PairingLink(val origin: String, val ticket: String, val pin: String? = null) {
        override fun toString() = "PairingLink($origin, ticket=…, pin=$pin)" // the ticket never reaches a log
    }

    /**
     * The host's QR code (AH §3.1, plan §3.1 step 5), strictly: `http(s)://host[:port]/app/pair#v1.<43 base64url>`, no
     * user info, no query, nothing else in the path; a host serving HTTPS with the certificate it signed itself
     * (#580) appends `.<43 base64url>`, that certificate's SHA-256 (PinnedCa). Anything else is not a pairing code.
     */
    fun pairingLink(text: String?): PairingLink? {
        if (text == null) return null
        val s = text
        if (s.length > 512 || s.any { it.isWhitespace() || it.code < 0x20 }) return null
        val u = try { URI(s) } catch (_: Exception) { return null }
        val scheme = u.scheme ?: return null
        if (scheme != "http" && scheme != "https") return null // exactly lowercase, as the host writes it
        if (u.rawUserInfo != null || u.rawQuery != null) return null
        if (u.rawPath != "/app/pair") return null
        val m = ticketRe.matchEntire(u.rawFragment ?: return null) ?: return null
        val o = origin("$scheme://${u.rawAuthority}") ?: return null
        if (u.host == null || u.host != u.host.lowercase()) return null
        return PairingLink(o, m.groupValues[1], m.groupValues[2].ifEmpty { null })
    }

    /**
     * A host's own address code (owner 2026-12-03): the 「对外访问」 block shows the host's URL as a QR code for opening it
     * in the phone's browser; scanned here it is not a pairing code. An http(s) URL with the host's root or a page under
     * /app/ (not /app/pair), no user info. Returns its origin, null for anything else.
     */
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

    /**
     * The logged-in tailnet's MagicDNS suffix (embedded node, AppSettings.tsSuffix): a custom control server such as
     * Headscale names hosts outside *.ts.net. null = only *.ts.net and 100.64.0.0/10.
     */
    @Volatile var tailnetSuffix: String? = null

    /** Tailnet hosts (*.ts.net, 100.64.0.0/10, the tailnet's suffix) are carried in WireGuard: never shown as cleartext. */
    fun isTailnet(origin: String): Boolean = target(origin)?.let { t ->
        Targets.isTailnet(t, listOfNotNull(tailnetSuffix?.trim('.')?.takeIf { it.isNotEmpty() }?.let { ".$it" }))
    } ?: false

    /** 「明文」: plain http to anything but a tailnet address. */
    fun isCleartext(origin: String): Boolean = origin.startsWith("http://") && !isTailnet(origin)

    /** The page every host shows. */
    fun appUrl(origin: String) = "$origin/app/"

    /**
     * Mac's allowsAppNavigation (desktop/src/main/workstation-url.ts): the active host's own origin, http(s), no user
     * info, a path under /app/ without encoded separators. Everything else leaves the WebView.
     */
    fun allowsAppNavigation(activeOrigin: String?, url: String): Boolean {
        if (activeOrigin == null) return false
        val u = try { URI(url) } catch (_: Exception) { return false }
        if (u.rawUserInfo != null) return false
        if (origin(url) != activeOrigin) return false
        val path = u.rawPath ?: return false
        return path.startsWith("/app/") && !Regex("%(2f|5c)", RegexOption.IGNORE_CASE).containsMatchIn(path)
    }

    /**
     * A preview of the active host (station preview.ts), which the app opens in its own preview
     * screen with the host's login (PreviewActivity) instead of a Custom Tab: that origin's /preview/<port>/ pages, http(s),
     * no user info, no encoded separator (the Mac app's isPreviewPage, desktop/src/main/workstation-url.ts).
     */
    fun isPreviewPage(activeOrigin: String?, url: String): Boolean {
        if (activeOrigin == null) return false
        val u = try { URI(url) } catch (_: Exception) { return false }
        if (u.rawUserInfo != null || origin(url) != activeOrigin) return false
        val path = u.rawPath ?: return false
        val port = Regex("^/preview/([1-9][0-9]{0,4})/").find(path)?.groupValues?.get(1)?.toInt() ?: return false
        return port <= 65_535 && !Regex("%(2f|5c)", RegexOption.IGNORE_CASE).containsMatchIn(path)
    }

    /**
     * M-BRIDGE: a route of the active host a file may be saved from: its own origin, a path under /api/ without dot
     * segments or encoded separators, no user info. Anything else (another host, the page itself) is refused.
     */
    fun hostRoute(activeOrigin: String?, url: String): Boolean {
        if (activeOrigin == null) return false
        val u = try { URI(url) } catch (_: Exception) { return false }
        if (u.rawUserInfo != null || origin(url) != activeOrigin) return false
        val path = u.rawPath ?: return false
        return path.startsWith("/api/") && path.split('/').none { it == "." || it == ".." } &&
            !Regex("%(2e|2f|5c)", RegexOption.IGNORE_CASE).containsMatchIn(path)
    }

    /** A link the page opens that may go to the system browser: http(s) only (no intent:, file:, javascript:…). */
    fun externalAllowed(url: String): Boolean {
        val scheme = try { URI(url).scheme?.lowercase() } catch (_: Exception) { null }
        return scheme == "http" || scheme == "https"
    }

    /** A short display name for a new host: host[:port] (two hosts on one IP differ by port). */
    fun displayName(origin: String): String = origin.substringAfter("://")
}
