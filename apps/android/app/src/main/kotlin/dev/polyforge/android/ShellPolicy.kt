package dev.polyforge.android

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import org.json.JSONObject

/** The back button after the page had its turn (plan §2.2, AS3 §1). */
object BackPolicy {
    enum class Action { HANDLED_BY_PAGE, HOST_LIST, BACKGROUND }

    /** `pageHandled`: the page's onBack answered true within 300 ms (false or no answer: the shell goes on). */
    fun afterPage(pageHandled: Boolean, hostCount: Int): Action = when {
        pageHandled -> Action.HANDLED_BY_PAGE
        hostCount > 1 -> Action.HOST_LIST
        else -> Action.BACKGROUND
    }

    const val PAGE_TIMEOUT_MS = 300L
}

/**
 * The WebView this shell needs (plan §2.2 版本门槛): the host page uses URL.parse (Chrome 126) and
 * Promise.withResolvers (119); the bridge needs addWebMessageListener and document-start scripts.
 */
object WebViewGate {
    const val MIN_MAJOR = 126

    fun major(versionName: String?): Int = versionName?.substringBefore('.')?.trim()?.toIntOrNull() ?: 0

    /** Null when usable, else the sentence to show. */
    fun refusal(versionName: String?, hasMessageListener: Boolean, hasStartScript: Boolean): String? {
        val m = major(versionName)
        if (m < MIN_MAJOR) {
            return "手机上的「Android System WebView」版本过旧（${versionName ?: "未知"}），Polyforge 需要 $MIN_MAJOR 或更新版本。请在应用商店更新「Android System WebView」后重新打开。"
        }
        if (!hasMessageListener || !hasStartScript) return "手机上的 WebView 缺少 Polyforge 需要的功能，请更新「Android System WebView」。"
        return null
    }
}

/** onShowFileChooser's `accept` (plan §2.2): images go to the photo picker, anything else to the document picker. */
object FileChooserPolicy {
    sealed class Kind {
        object Images : Kind()
        data class Documents(val mimeTypes: List<String>) : Kind()
    }

    private val extMime = mapOf(
        "png" to "image/png", "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "gif" to "image/gif", "webp" to "image/webp",
        "pdf" to "application/pdf", "txt" to "text/plain", "md" to "text/markdown", "json" to "application/json",
    )

    fun kind(acceptTypes: Array<String>?): Kind {
        val mimes = acceptTypes.orEmpty().flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
            .map { if (it.startsWith(".")) extMime[it.drop(1)] ?: "*/*" else it }
        if (mimes.isNotEmpty() && mimes.all { it.startsWith("image/") }) return Kind.Images
        return Kind.Documents(if (mimes.isEmpty() || mimes.contains("*/*")) listOf("*/*") else mimes.distinct())
    }
}

/** The QR decoder behind 「从图片识别」 and the camera's frames (ZXing, A10). */
object QrImage {
    private val hints = mapOf(
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.TRY_HARDER to true,
    )

    /** `argb`: width × height pixels; null when no QR code is found. */
    fun decode(width: Int, height: Int, argb: IntArray): String? {
        val reader = MultiFormatReader().apply { setHints(hints) }
        val source = RGBLuminanceSource(width, height, argb)
        for (src in listOf(source, source.invert())) {
            try { return reader.decodeWithState(BinaryBitmap(HybridBinarizer(src))).text } catch (_: NotFoundException) { } finally { reader.reset() }
        }
        return null
    }
}

/**
 * window.polyforgeClient on the active host's page (plan §2.3, AS3 §1, R401): a document-start script injected only
 * for the active host's origin, talking to the shell through the `polyforgeAndroid` web message listener (same origin
 * rule). No credential ever crosses it: `reauth` only answers true or false. CONN-BAR: the shell's recovery of the way
 * to the host reaches the page's one connection bar (`onConnection`, the last value replayed to a new listener), and
 * the bar's 「立即重试」 comes back as `retryConnection`.
 */
object Bridge {
    const val OBJECT = "polyforgeAndroid"

    fun shim(version: String): String = """
(() => {
  if (window.top !== window || window.polyforgeClient) return;
  const port = window.$OBJECT;
  if (!port) return;
  let seq = 0, back = null, connection = null, down;
  const pending = new Map();
  const send = (m) => port.postMessage(JSON.stringify(m));
  port.onmessage = (event) => {
    let m;
    try { m = JSON.parse(event.data); } catch { return; }
    if (m.t === 'reply') {
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); p(m.value); }
    } else if (m.t === 'back') {
      let handled = false;
      try { handled = back ? back() === true : false; } catch (e) { handled = false; }
      send({ t: 'back', id: m.id, handled });
    } else if (m.t === 'connection') {
      down = m.down === true;
      if (connection) { try { connection(down); } catch (e) {} }
    }
  };
  const call = (method) => new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); send({ t: 'call', id, method }); });
  window.polyforgeClient = Object.freeze({
    platform: 'android',
    version: ${JSONObject.quote(version)},
    onBack(listener) {
      back = listener;
      send({ t: 'onBack' });
      return () => { if (back === listener) back = null; };
    },
    reauth() { return call('reauth').then((value) => value === true); },
    setThemeSource(theme) {
      if (theme !== 'system' && theme !== 'light' && theme !== 'dark') throw new TypeError('Invalid theme source.');
      send({ t: 'theme', value: theme });
    },
    onConnection(listener) {
      connection = listener;
      if (down !== undefined) { try { listener(down); } catch (e) {} }
      return () => { if (connection === listener) connection = null; };
    },
    retryConnection() { send({ t: 'retry' }); },
  });
  send({ t: 'hello' });
})();
""".trimIndent()

    sealed class Message {
        object Hello : Message()
        object OnBack : Message()
        data class Back(val id: Int, val handled: Boolean) : Message()
        data class Call(val id: Int, val method: String) : Message()
        data class Theme(val value: String) : Message()
        /** The page's connection bar: 「立即重试」. */
        object Retry : Message()
    }

    /** A message from the page; null for anything malformed or unknown. */
    fun parse(data: String?): Message? {
        if (data == null || data.length > 4096) return null
        val o = try { JSONObject(data) } catch (_: Exception) { return null }
        return when (o.optString("t")) {
            "hello" -> Message.Hello
            "onBack" -> Message.OnBack
            "back" -> if (o.has("id")) Message.Back(o.optInt("id"), o.optBoolean("handled")) else null
            "call" -> o.optString("method").takeIf { it == "reauth" }?.let { Message.Call(o.optInt("id"), it) }
            "theme" -> o.optString("value").takeIf { it in setOf("system", "light", "dark") }?.let { Message.Theme(it) }
            "retry" -> Message.Retry
            else -> null
        }
    }

    fun reply(id: Int, value: Boolean) = JSONObject().put("t", "reply").put("id", id).put("value", value).toString()
    fun backRequest(id: Int) = JSONObject().put("t", "back").put("id", id).toString()
    fun connection(down: Boolean) = """{"t":"connection","down":$down}"""
}

/**
 * CONN-BAR: the shell recovering the way to the host (ConnectionWatch's recovery, a 503 wait), as the page's connection
 * bar hears it: each change once, and a new document (hello) the current value. `post` sends to the page's bridge.
 */
class PageConnection(private val post: (String) -> Unit) {
    var down = false; private set

    fun set(value: Boolean) {
        if (value == down) return
        down = value
        post(Bridge.connection(value))
    }

    fun hello() = post(Bridge.connection(down))
}
