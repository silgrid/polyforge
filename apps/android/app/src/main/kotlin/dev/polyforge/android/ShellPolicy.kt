package dev.polyforge.android

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import org.json.JSONObject

/** Edge to edge: the colour behind the system bars is the page's canvas while the page shows and gave one, else the shell's. */
object SystemBars {
    private val hex = Regex("^#[0-9a-fA-F]{6}$")

    /** `#rrggbb` as an opaque ARGB colour; null for anything else. */
    fun canvas(value: Any?): Int? = (value as? String)?.takeIf { hex.matches(it) }?.let { (0xFF000000L or it.substring(1).toLong(16)).toInt() }

    /** Black contrasts more with `argb` than white does (WCAG relative luminance). */
    fun darkIcons(argb: Int): Boolean {
        fun linear(shift: Int): Double {
            val c = ((argb shr shift) and 0xFF) / 255.0
            return if (c <= 0.04045) c / 12.92 else Math.pow((c + 0.055) / 1.055, 2.4)
        }
        val l = 0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0)
        return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05)
    }
}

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

/** The host page uses URL.parse (Chrome 126); the bridge needs addWebMessageListener and document-start scripts. */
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

/** Images go to the photo picker, anything else to the document picker. */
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
 * window.polyforgeClient on the page: a document-start script for the active host's origin only. No credential ever crosses
 * it: `reauth` only answers true or false.
 * - The page reads a host route itself and hands over the bytes: the shell never sends a request with the page's cookie.
 * - Without ArrayBuffer messages (`binary` false) saveFile and share are left out, so the page keeps its <a download>.
 * - `onBottomInset` and `onKeyboard` are the page's word that it makes that room itself; one that never says so (an older
 *   host) keeps the padded WebView (PageEdge).
 */
object Bridge {
    const val OBJECT = "polyforgeAndroid"
    /** The hidden function the DownloadListener calls (evaluateJavascript) with an <a download>'s URL. */
    const val SAVE_FUNCTION = "__polyforgeAndroidSave"
    const val CHUNK = 262_144

    fun shim(version: String, binary: Boolean = true): String = """
(() => {
  if (window.top !== window || window.polyforgeClient) return;
  const port = window.$OBJECT;
  if (!port) return;
  let seq = 0, back = null, connection = null, down, inset = null, bottom, keyboard = null, height;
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
    } else if (m.t === 'inset') {
      bottom = typeof m.bottom === 'number' && m.bottom >= 0 ? m.bottom : 0;
      if (inset) { try { inset(bottom); } catch (e) {} }
    } else if (m.t === 'keyboard') {
      height = m.height;
      if (keyboard) { try { keyboard(height); } catch (e) {} }
    }
  };
  const answer = (id) => new Promise((resolve) => pending.set(id, resolve));
  const call = (method) => { const id = ++seq; const reply = answer(id); send({ t: 'call', id, method }); return reply; };
  const failure = (code, message, status) => status ? { ok: false, code, message, status } : { ok: false, code, message };
  const result = (v) => v && v.ok === true ? { ok: true } : failure(v && v.code || 'failed', v && v.message || '未能保存。', v && v.status);
  const origin = location.origin;
  const hostRoute = (url) => {
    let u;
    try { u = new URL(url, origin); } catch { return null; }
    return u.origin === origin && u.pathname.startsWith('/api/') && !u.username && !u.password ? u : null;
  };
  const dispositionName = (value) => {
    const m = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value || '') || /filename\s*=\s*"?([^";]+)"?/i.exec(value || '');
    if (!m) return '';
    try { return decodeURIComponent(m[1].trim()); } catch { return m[1].trim(); }
  };
  async function* blobChunks(blob) {
    for (let at = 0; at < blob.size; at += $CHUNK) yield new Uint8Array(await blob.slice(at, at + $CHUNK).arrayBuffer());
  }
  async function* bodyChunks(body) {
    if (!body) return;
    const reader = body.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) return; yield value; }
  }
  async function stream(header, chunks) {
    const id = ++seq;
    const reply = answer(id);
    send(Object.assign({}, header, { id }));
    let size = 0;
    try {
      for await (const chunk of chunks) {
        for (let at = 0; at < chunk.byteLength; at += $CHUNK) {
          const part = chunk.slice(at, at + $CHUNK);
          port.postMessage(part.buffer);
          size += part.byteLength;
        }
      }
      send({ t: 'end', id, size });
    } catch (e) {
      send({ t: 'end', id, size, abort: true });
    }
    return result(await reply);
  }
  async function file(t, source, name, mime, extra) {
    name = typeof name === 'string' ? name : '';
    mime = typeof mime === 'string' ? mime : '';
    if (source && source.bytes instanceof Blob) return stream(Object.assign({ t, name, mime: mime || source.bytes.type }, extra), blobChunks(source.bytes));
    const url = source && typeof source.url === 'string' ? hostRoute(source.url) : null;
    if (!url) return failure('refused', '只能保存当前主机的文件。');
    let r;
    try { r = await fetch(url.href, { redirect: 'error', cache: 'no-store' }); } catch (e) { return failure('failed', '无法连接主机，未能保存。'); }
    if (!r.ok) {
      if (r.body) r.body.cancel().catch(() => {});
      return failure('failed', '主机拒绝了下载（HTTP ' + r.status + '）。', r.status);
    }
    return stream(Object.assign({ t, name: name || dispositionName(r.headers.get('content-disposition')),
      mime: mime || (r.headers.get('content-type') || '').split(';')[0].trim() }, extra), bodyChunks(r.body));
  }
  let queue = Promise.resolve();
  const serial = (job) => { const run = queue.then(job); queue = run.catch(() => {}); return run; };
  const binary = $binary;
  if (binary) Object.defineProperty(window, '$SAVE_FUNCTION', {
    value: (url, name, mime) => { serial(() => file('save', { url }, name, mime, { fallback: true })).catch(() => {}); },
    enumerable: false, configurable: false, writable: false,
  });
  const files = binary ? {
    saveFile(source, name, mime) { return serial(() => file('save', source, name, mime, {})); },
    share(input) {
      if (input && typeof input.text === 'string') {
        const text = input.text;
        return serial(() => stream({ t: 'share', text: true, name: '', mime: 'text/plain' }, (async function* () { yield new TextEncoder().encode(text); })()));
      }
      return serial(() => file('share', input && input.source, input && input.name, input && input.mime, {}));
    },
  } : {};
  window.polyforgeClient = Object.freeze(Object.assign({
    platform: 'android',
    version: ${JSONObject.quote(version)},
    onBack(listener) {
      back = listener;
      send({ t: 'onBack' });
      return () => { if (back === listener) back = null; };
    },
    reauth() { return call('reauth').then((value) => value === true); },
    setThemeSource(theme, canvas) {
      if (theme !== 'system' && theme !== 'light' && theme !== 'dark') throw new TypeError('Invalid theme source.');
      send(typeof canvas === 'string' ? { t: 'theme', value: theme, canvas } : { t: 'theme', value: theme });
    },
    onConnection(listener) {
      connection = listener;
      if (down !== undefined) { try { listener(down); } catch (e) {} }
      return () => { if (connection === listener) connection = null; };
    },
    retryConnection() { send({ t: 'retry' }); },
    onBottomInset(listener) {
      inset = listener;
      if (bottom !== undefined) { try { listener(bottom); } catch (e) {} }
      send({ t: 'edge' });
      return () => { if (inset === listener) inset = null; };
    },
    onKeyboard(listener) {
      keyboard = listener;
      if (height !== undefined) { try { listener(height); } catch (e) {} }
      send({ t: 'keyboard' });
      return () => { if (keyboard === listener) keyboard = null; };
    },
    readClipboard() {
      return call('clipboard').then((v) => v && typeof v.text === 'string' ? { text: v.text, truncated: v.truncated === true } : null);
    },
    listHosts() { return call('hosts').then((v) => Array.isArray(v) ? v : []); },
    switchHost(host) {
      if (typeof host !== 'string') return Promise.resolve({ ok: false, code: 'not-found', message: '这台主机已不在 App 的主机列表里。' });
      const id = ++seq;
      const reply = answer(id);
      send({ t: 'switch', id, host });
      return reply.then((v) => v && v.ok === true ? { ok: true } : { ok: false, code: v && v.code || 'failed', message: v && v.message || '未能切换主机。' });
    },
    openHostList() { send({ t: 'hostList' }); },
  }, files));
  send({ t: 'hello' });
})();
""".trimIndent()

    enum class Kind { SAVE, SHARE_FILE, SHARE_TEXT }

    sealed class Message {
        object Hello : Message()
        object OnBack : Message()
        data class Back(val id: Int, val handled: Boolean) : Message()
        /** `method`: reauth (answers a boolean) or clipboard (answers the clipboard's text, CLIPBOARD_MAX_CHARS at most). */
        data class Call(val id: Int, val method: String) : Message()
        /** `canvas`: the page's --canvas for a palette it picked, opaque ARGB; null when none. */
        data class Theme(val value: String, val canvas: Int? = null) : Message()
        object Retry : Message()
        /** The name and type as the page gave them (cleaned later, SaveNames). `fallback`: the DownloadListener's. */
        data class Begin(val id: Int, val kind: Kind, val name: String, val mime: String, val fallback: Boolean = false) : Message()
        /** `aborted`: the page could not read all the bytes. */
        data class End(val id: Int, val size: Long, val aborted: Boolean) : Message()
        /** `host`: a saved host's id; an unknown one is answered 'not-found'. */
        data class Switch(val id: Int, val host: String) : Message()
        object HostList : Message()
        object Edge : Message()
        object Keyboard : Message()
    }

    private val callable = setOf("reauth", "clipboard", "hosts")

    /** null for anything malformed or unknown. */
    fun parse(data: String?): Message? {
        if (data == null || data.length > 4096) return null
        val o = try { JSONObject(data) } catch (_: Exception) { return null }
        return when (o.optString("t")) {
            "hello" -> Message.Hello
            "onBack" -> Message.OnBack
            "back" -> if (o.has("id")) Message.Back(o.optInt("id"), o.optBoolean("handled")) else null
            "call" -> o.optString("method").takeIf { it in callable && o.has("id") }?.let { Message.Call(o.optInt("id"), it) }
            "theme" -> o.optString("value").takeIf { it in setOf("system", "light", "dark") }?.let { Message.Theme(it, SystemBars.canvas(o.opt("canvas"))) }
            "retry" -> Message.Retry
            "save", "share" -> {
                if (!o.has("id") || o.opt("name") !is String || o.opt("mime") !is String) return null
                val kind = when {
                    o.optString("t") == "save" -> Kind.SAVE
                    o.optBoolean("text") -> Kind.SHARE_TEXT
                    else -> Kind.SHARE_FILE
                }
                Message.Begin(o.optInt("id"), kind, o.getString("name"), o.getString("mime"), kind == Kind.SAVE && o.optBoolean("fallback"))
            }
            "end" -> if (o.has("id") && o.has("size")) Message.End(o.optInt("id"), o.optLong("size", -1), o.optBoolean("abort")) else null
            "switch" -> (o.opt("host") as? String)?.takeIf { o.has("id") && it.length <= 64 }?.let { Message.Switch(o.optInt("id"), it) }
            "hostList" -> Message.HostList
            "edge" -> Message.Edge
            "keyboard" -> Message.Keyboard
            else -> null
        }
    }

    fun reply(id: Int, value: Boolean) = JSONObject().put("t", "reply").put("id", id).put("value", value).toString()
    fun reply(id: Int, value: Any?) = JSONObject().put("t", "reply").put("id", id).put("value", value ?: JSONObject.NULL).toString()
    fun backRequest(id: Int) = JSONObject().put("t", "back").put("id", id).toString()
    fun connection(down: Boolean) = """{"t":"connection","down":$down}"""
    /** In CSS pixels. */
    fun bottomInset(px: Int) = """{"t":"inset","bottom":$px}"""
    /** The height the keyboard ends at, in CSS pixels; 0 when it goes. */
    fun keyboard(px: Int) = """{"t":"keyboard","height":$px}"""
    fun saveCall(url: String, name: String, mime: String) =
        "window.$SAVE_FUNCTION && window.$SAVE_FUNCTION(${JSONObject.quote(url)}, ${JSONObject.quote(name)}, ${JSONObject.quote(mime)})"
}

/** ConnectionWatch's recovery as the page's connection bar hears it: each change once, and a new document the current value. */
class PageConnection(private val post: (String) -> Unit) {
    var down = false; private set

    fun set(value: Boolean) {
        if (value == down) return
        down = value
        post(Bridge.connection(value))
    }

    fun hello() = post(Bridge.connection(down))
}

enum class WebBottom { ALL, KEYBOARD, NONE }

/**
 * What a page that pads its own bottom (onBottomInset) or makes room for the keyboard (onKeyboard) hears, each change once.
 * A new document is undeclared until it says so, and keeps the padded WebView.
 */
class PageEdge(private val post: (String) -> Unit) {
    var declared = false; private set
    var keyboardDeclared = false; private set
    private var bottom = 0
    private var keyboard = 0

    fun declare() {
        declared = true
        post(Bridge.bottomInset(bottom))
    }

    fun declareKeyboard() {
        keyboardDeclared = true
        post(Bridge.keyboard(keyboard))
    }

    fun set(px: Int) {
        if (px == bottom) return
        bottom = px
        if (declared) post(Bridge.bottomInset(px))
    }

    fun setKeyboard(px: Int) {
        if (px == keyboard) return
        keyboard = px
        if (keyboardDeclared) post(Bridge.keyboard(px))
    }

    fun hello() { declared = false; keyboardDeclared = false }

    val web get() = when {
        keyboardDeclared -> WebBottom.NONE
        declared -> WebBottom.KEYBOARD
        else -> WebBottom.ALL
    }

    companion object {
        /**
         * In dp, the page's CSS pixels: the part of the bar a keyboard that pads the WebView leaves; the whole bar for a page that
         * covers it with the keyboard's height itself. `imePx` is not read then: it changes on every frame of the keyboard's way.
         */
        fun pageBottom(web: WebBottom, navPx: Int, density: Float, imePx: () -> Int): Int =
            if (density <= 0f) 0 else Math.round((navPx - if (web == WebBottom.NONE) 0 else imePx()).coerceAtLeast(0) / density)
    }
}
