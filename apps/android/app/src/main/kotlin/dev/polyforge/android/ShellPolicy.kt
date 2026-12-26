package dev.polyforge.android

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import org.json.JSONObject

/**
 * The system bars over the host page (SHELLFIX): edge to edge, so the colour behind them shows — the page's canvas
 * while the page itself shows and it gave one (a palette it picked, 雾青 among them), the shell's own canvas otherwise.
 */
object SystemBars {
    private val hex = Regex("^#[0-9a-fA-F]{6}$")

    /** setThemeSource's canvas, `#rrggbb`, as an opaque ARGB colour; null for anything else. */
    fun canvas(value: Any?): Int? = (value as? String)?.takeIf { hex.matches(it) }?.let { (0xFF000000L or it.substring(1).toLong(16)).toInt() }

    /** Dark icons over `argb`: black contrasts more with it than white does (WCAG relative luminance). */
    fun darkIcons(argb: Int): Boolean {
        fun linear(shift: Int): Double {
            val c = ((argb shr shift) and 0xFF) / 255.0
            return if (c <= 0.04045) c / 12.92 else Math.pow((c + 0.055) / 1.055, 2.4)
        }
        val l = 0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0)
        return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05)
    }
}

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
 *
 * M-BRIDGE: `saveFile` and `share` move a file's bytes to the shell as a `save`/`share` header, ArrayBuffer
 * messages of at most CHUNK bytes and an `end` with the count, one transfer at a time (Transfers). A host route is read
 * by the page itself — its own login, its own way to the host (the embedded node's proxy for a tailnet host) — so the
 * shell never sends a request with the page's cookie; only the active origin's /api/ is taken. `readClipboard` is a
 * call the shell answers from ClipboardManager right after a touch (ClipboardGate). `__polyforgeAndroidSave` is the
 * DownloadListener's way back in: an <a download> of a host route the page did not hand to saveFile (an older host
 * page) is read by the page the same way. Without ArrayBuffer messages (`binary` false) saveFile and share are left
 * out, so the page keeps its <a download>.
 *
 * Host switching (「乙」): `listHosts` answers the app's saved hosts (HostSwitch.list), `switchHost` logs
 * the device in to another one first and only then replaces the page (a failure leaves the page as it is, with its
 * reason), `openHostList` goes back to the app's own list (adding a host stays there).
 *
 * `onBottomInset` is a page's word that it pads its own bottom: only then does the WebView reach under the navigation
 * bar, and the page hears that bar's height (PageEdge); a page that never says it (an older host) keeps the padded
 * WebView. `onKeyboard` is its word that it makes room for the keyboard itself: the WebView keeps its size under it, and
 * the page hears the height the keyboard ends at, once as it starts to move.
 */
object Bridge {
    const val OBJECT = "polyforgeAndroid"
    /** The hidden function the DownloadListener calls (evaluateJavascript) with an <a download>'s URL. */
    const val SAVE_FUNCTION = "__polyforgeAndroidSave"
    /** The largest ArrayBuffer message the shim sends. */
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

    /** What a transfer carries: a file into 「下载」, a file or a text for the share sheet. */
    enum class Kind { SAVE, SHARE_FILE, SHARE_TEXT }

    sealed class Message {
        object Hello : Message()
        object OnBack : Message()
        data class Back(val id: Int, val handled: Boolean) : Message()
        /** `method`: reauth (answers a boolean) or clipboard (answers the clipboard's text, CLIPBOARD_MAX_CHARS at most). */
        data class Call(val id: Int, val method: String) : Message()
        /** setThemeSource: `canvas` the page's --canvas for a palette it picked (雾青 among them), opaque ARGB; null when none. */
        data class Theme(val value: String, val canvas: Int? = null) : Message()
        /** The page's connection bar: 「立即重试」. */
        object Retry : Message()
        /** A transfer's header: the file's name and type as the page gave them (cleaned later, SaveNames). `fallback`: the DownloadListener's. */
        data class Begin(val id: Int, val kind: Kind, val name: String, val mime: String, val fallback: Boolean = false) : Message()
        /** A transfer's end: `size` bytes sent, or the page could not read them all (`aborted`). */
        data class End(val id: Int, val size: Long, val aborted: Boolean) : Message()
        /** switchHost: to the saved host `host` (its id; an unknown one is answered 'not-found'). */
        data class Switch(val id: Int, val host: String) : Message()
        /** openHostList: back to the app's own host list. */
        object HostList : Message()
        /** onBottomInset: the page pads its own bottom, so the WebView may reach under the navigation bar. */
        object Edge : Message()
        /** onKeyboard: the page makes room for the keyboard itself, so the WebView keeps its size under it. */
        object Keyboard : Message()
    }

    private val callable = setOf("reauth", "clipboard", "hosts")

    /** A message from the page; null for anything malformed or unknown. */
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
    /** A reply carrying an object (a transfer's result, the clipboard), an array (the hosts) or null. */
    fun reply(id: Int, value: Any?) = JSONObject().put("t", "reply").put("id", id).put("value", value ?: JSONObject.NULL).toString()
    fun backRequest(id: Int) = JSONObject().put("t", "back").put("id", id).toString()
    fun connection(down: Boolean) = """{"t":"connection","down":$down}"""
    /** The navigation bar's height the page pads, in CSS pixels. */
    fun bottomInset(px: Int) = """{"t":"inset","bottom":$px}"""
    /** The height the keyboard ends at over the page, in CSS pixels; 0 when it goes. */
    fun keyboard(px: Int) = """{"t":"keyboard","height":$px}"""
    /** The DownloadListener's call into the page (evaluateJavascript). */
    fun saveCall(url: String, name: String, mime: String) =
        "window.$SAVE_FUNCTION && window.$SAVE_FUNCTION(${JSONObject.quote(url)}, ${JSONObject.quote(name)}, ${JSONObject.quote(mime)})"
}

/**
 * CONN-BAR: the shell recovering the way to the host (ConnectionWatch's recovery), as the page's connection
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

/** Which bottom insets pad the WebView: all (bars and keyboard), the keyboard alone, or none. */
enum class WebBottom { ALL, KEYBOARD, NONE }

/**
 * The page under the navigation bar and the keyboard: a document that declared it pads its own bottom (onBottomInset)
 * hears the bar's height, one that declared the keyboard (onKeyboard) the height that ends at, each change once; a new
 * document (hello) is undeclared until it says so, and keeps the padded WebView.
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
         * The navigation bar's height for the page, in dp (its CSS pixels): what a keyboard that pads the WebView leaves
         * of it; the whole bar for a page that covers it with the keyboard's height itself, `imePx` not even read (it
         * changes on every frame of the keyboard's way).
         */
        fun pageBottom(web: WebBottom, navPx: Int, density: Float, imePx: () -> Int): Int =
            if (density <= 0f) 0 else Math.round((navPx - if (web == WebBottom.NONE) 0 else imePx()).coerceAtLeast(0) / density)
    }
}
