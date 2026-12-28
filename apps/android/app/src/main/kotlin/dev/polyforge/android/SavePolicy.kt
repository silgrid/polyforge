package dev.polyforge.android

import org.json.JSONObject

/** The rules behind saveFile, share and readClipboard, pure for the JVM tests; Saves.kt is the Android half. */
object SaveNames {
    /** Characters, the extension included. */
    const val MAX = 120
    private val compound = Regex("""\.tar\.(gz|xz|bz2|zst)$""", RegexOption.IGNORE_CASE)
    /** Control characters and what file systems or the share targets refuse; a slash never reaches here (cut before). */
    private val bad = Regex("""[\u0000-\u001f\u007f<>:"|?*\\]""")
    private val extensions = mapOf(
        "text/plain" to "txt", "text/markdown" to "md", "text/csv" to "csv", "text/html" to "html", "application/json" to "json",
        "image/png" to "png", "image/jpeg" to "jpg", "image/gif" to "gif", "image/webp" to "webp", "image/svg+xml" to "svg",
        "application/pdf" to "pdf", "application/zip" to "zip", "application/gzip" to "gz", "application/x-gzip" to "gz",
        "application/x-tar" to "tar",
    )

    fun extensionFor(mime: String): String? = extensions[mime.substringBefore(';').trim().lowercase()]

    fun split(name: String): Pair<String, String> {
        compound.find(name)?.let { if (it.range.first > 0) return name.substring(0, it.range.first) to name.substring(it.range.first) }
        val dot = name.lastIndexOf('.')
        return if (dot > 0) name.substring(0, dot) to name.substring(dot) else name to ""
    }

    fun clean(raw: String, mime: String): String {
        var s = raw.substringAfterLast('/').replace(bad, "_").replace(Regex("""\s+"""), " ").trim(' ', '.')
        if (s.isEmpty()) s = "download"
        var (base, ext) = split(s)
        if (ext.length > 16) { base += ext; ext = "" }
        if (ext.isEmpty()) ext = extensionFor(mime)?.let { ".$it" } ?: ""
        base = safeTake(base, MAX - ext.length).trimEnd(' ', '.')
        return base.ifEmpty { "download" } + ext
    }

    fun unique(name: String, taken: (String) -> Boolean): String {
        if (!taken(name)) return name
        val (base, ext) = split(name)
        for (i in 1..999) {
            val candidate = "$base ($i)$ext"
            if (!taken(candidate)) return candidate
        }
        return "$base (${System.currentTimeMillis()})$ext"
    }

    /** Never splits a surrogate pair. */
    fun safeTake(s: String, n: Int): String {
        if (s.length <= n) return s
        val end = if (n > 0 && Character.isHighSurrogate(s[n - 1])) n - 1 else n
        return s.substring(0, maxOf(0, end))
    }
}

/**
 * An older host page's <a download> of a data: URL is decoded here: the page cannot fetch one (its Content-Security-Policy
 * allows connect-src 'self' only, which is also why a blob: one cannot be saved).
 */
object DataUrls {
    /** The type is '' when the URL names none; null for anything that is not a well-formed data: URL. */
    fun decode(url: String): Pair<String, ByteArray>? {
        if (!url.regionMatches(0, "data:", 0, 5, ignoreCase = true)) return null
        val comma = url.indexOf(',')
        if (comma < 0) return null
        val meta = url.substring(5, comma)
        val body = url.substring(comma + 1)
        val base64 = meta.endsWith(";base64", ignoreCase = true)
        val mime = meta.substringBefore(';').trim().lowercase()
        val bytes = try {
            if (base64) java.util.Base64.getDecoder().decode(String(percentDecode(body), Charsets.ISO_8859_1).filterNot { it == ' ' || it == '\n' || it == '\r' || it == '\t' }) else percentDecode(body)
        } catch (_: IllegalArgumentException) { return null }
        return mime to bytes
    }

    /** A '+' stays a '+', unlike a form's encoding. */
    private fun percentDecode(s: String): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (c == '%') {
                if (i + 3 > s.length) throw IllegalArgumentException("bad escape")
                val hex = s.substring(i + 1, i + 3).toIntOrNull(16) ?: throw IllegalArgumentException("bad escape")
                out.write(hex); i += 3
            } else {
                val end = if (Character.isHighSurrogate(c) && i + 1 < s.length) i + 2 else i + 1
                out.write(s.substring(i, end).toByteArray(Charsets.UTF_8)); i = end
            }
        }
        return out.toByteArray()
    }
}

/** The clipboard is read only within WINDOW_MS of the user's last touch on the page (the tap on 「粘贴」 that made it ask). */
object ClipboardGate {
    const val WINDOW_MS = 1_500L
    /** As the contract's CLIPBOARD_MAX_CHARS (desktop/src/shared/client-app-bridge.ts). */
    const val MAX_CHARS = 262_144

    /** Both on one clock (SystemClock.uptimeMillis, MotionEvent.eventTime); 0 = no touch yet. */
    fun allowed(now: Long, lastTouchUp: Long): Boolean = lastTouchUp > 0 && now >= lastTouchUp && now - lastTouchUp <= WINDOW_MS

    fun value(text: CharSequence?): JSONObject? {
        if (text.isNullOrEmpty()) return null
        val s = text.toString()
        val cut = SaveNames.safeTake(s, MAX_CHARS)
        return JSONObject().put("text", cut).put("truncated", cut.length < s.length)
    }
}

/**
 * A transfer is a Begin, the bytes as ArrayBuffer messages and an End with their count; one at a time. Each ends in exactly
 * one Outcome, at its End, or when the next Begin or a new document cuts it off. `open` may throw Refused; a failed
 * transfer's sink is abandoned and its further bytes are dropped. Not thread-safe: one thread drives it (Saves' I/O thread).
 */
class Transfers(private val open: (Bridge.Message.Begin) -> Sink) {
    interface Sink {
        fun write(bytes: ByteArray)
        /** Makes the file final and returns what the shell does next with it (Saves). */
        fun finish(): Any
        /** Removes what was written. */
        fun abandon()
    }

    /** The page reads the message as is (code 'refused'). */
    class Refused(message: String) : Exception(message)

    sealed class Outcome {
        abstract val begin: Bridge.Message.Begin
        data class Done(override val begin: Bridge.Message.Begin, val result: Any, val size: Long) : Outcome()
        /** `code` and `message` as the page's AppFileResult has them. */
        data class Failed(override val begin: Bridge.Message.Begin, val code: String, val message: String) : Outcome() {
            fun json(): JSONObject = JSONObject().put("ok", false).put("code", code).put("message", message)
        }
    }

    private class Current(val begin: Bridge.Message.Begin) {
        var sink: Sink? = null
        var count = 0L
        var failure: Pair<String, String>? = null
    }

    private var current: Current? = null

    /** One still open is cut off (its End never came) and returned as Failed. */
    fun begin(b: Bridge.Message.Begin): Outcome? {
        val cut = reset()
        val c = Current(b)
        current = c
        try { c.sink = open(b) } catch (e: Refused) { c.failure = "refused" to (e.message ?: WRITE_FAILED) } catch (_: Exception) { c.failure = "failed" to WRITE_FAILED }
        return cut
    }

    /** Dropped when no transfer is open or it already failed. */
    fun bytes(data: ByteArray) {
        val c = current ?: return
        val sink = c.sink
        if (c.failure != null || sink == null) return
        try {
            sink.write(data)
            c.count += data.size
        } catch (e: Exception) {
            c.failure = if (e is Refused) "refused" to (e.message ?: WRITE_FAILED) else "failed" to WRITE_FAILED
            sink.abandon()
        }
    }

    /** Done once every byte the page counted arrived and the sink took them; null for another id. */
    fun end(e: Bridge.Message.End): Outcome? {
        val c = current ?: return null
        if (c.begin.id != e.id) return null
        current = null
        c.failure?.let { return Outcome.Failed(c.begin, it.first, it.second) }
        val sink = c.sink!!
        if (e.aborted || e.size != c.count) {
            sink.abandon()
            return Outcome.Failed(c.begin, "failed", if (e.aborted) READ_FAILED else INTERRUPTED)
        }
        return try { Outcome.Done(c.begin, sink.finish(), c.count) } catch (_: Exception) {
            sink.abandon()
            Outcome.Failed(c.begin, "failed", WRITE_FAILED)
        }
    }

    /** The page went away mid-transfer: the open one fails. */
    fun reset(): Outcome? {
        val c = current ?: return null
        current = null
        if (c.failure == null) c.sink?.abandon()
        return Outcome.Failed(c.begin, "failed", INTERRUPTED)
    }

    companion object {
        const val INTERRUPTED = "文件没有传完整，未能保存。"
        const val READ_FAILED = "页面读取文件时出错，未能保存。"
        const val WRITE_FAILED = "无法写入文件，未能保存。"
    }
}
