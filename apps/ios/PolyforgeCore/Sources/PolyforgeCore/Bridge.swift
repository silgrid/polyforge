import Foundation

/// `window.polyforgeClient` on the active host's page (plan-ios §3; contract V/client/src/shared/client-app-bridge.ts,
/// AS3 + R401): `platform: 'ios'`, `version`, `onBack(listener)`, `reauth(): Promise<boolean>`, `setThemeSource`. A
/// document-start WKUserScript (main frame only, page content world) that checks it runs on the host's origin; it talks
/// to the shell through the `polyforgeIOS` WKScriptMessageHandlerWithReply, which in turn checks the sending frame
/// (main frame, same origin). No credential ever crosses it: `reauth` answers only true or false. No `workstations.*`
/// (AS3 §5 risk 1: the page detects the Mac bridge by all 11 methods).
///
/// M-BRIDGE (dev.30, owner Q3): `saveFile` and `share` end in the share sheet (存储到"文件", 拷贝, other apps). A host
/// route (only the active origin's /api/) goes to the app as its URL, which WKDownload reads in the page's own data
/// store (its cookie, its proxy); bytes go as a `save`/`share` header, base64 `chunk`s of at most `chunkBytes` bytes,
/// each answered before the next, and an `end` with their count. `readClipboard` asks the app for UIPasteboard's text
/// (iOS may ask 「允许粘贴」 first). Host switching (owner 12-05 「乙」): `listHosts` (HostSwitch.list), `switchHost`
/// (a device login first; the page stays on a failure, with its reason), `openHostList` (the app's own list).
public enum Bridge {
    public static let handlerName = "polyforgeIOS"
    /// The hidden function the shell calls (callAsyncJavaScript) to give the page the back gesture.
    public static let backFunction = "__polyforgeIOSBack"
    /// Shell → page: ask the page's onBack listener; answers true when the page handled it.
    public static let backScript = "return (typeof window.\(backFunction) === 'function') ? window.\(backFunction)() : false;"
    /// The page's onBack gets this long before the shell goes back to the host list (AS3 §1).
    public static let backTimeoutMs = 300
    /// The page registers onBack within this long of loading, or the shell shows the 「主机页面版本较旧」 banner.
    public static let pageReadyMs = 5_000
    public static let pageTooOld = "主机页面版本较旧：返回手势和自动重新登录不可用。请把主机更新到 0.3.0-dev.26 或更新版本。"
    /// The most bytes one base64 `chunk` carries (192 KiB, 256 KiB of base64).
    public static let chunkBytes = 196_608
    /// The longest text `share` takes, and the most characters readClipboard hands over (the contract's CLIPBOARD_MAX_CHARS).
    public static let maxText = 262_144

    static func jsString(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s], options: [])) ?? Data("[\"\"]".utf8)
        let arr = String(decoding: data, as: UTF8.self)
        return String(arr.dropFirst().dropLast()) // ["…"] → "…"
    }

    /// The shim for the host at `origin` (injected at document start, main frame only).
    public static func shim(version: String, origin: String) -> String {
        """
        (() => {
          if (window.top !== window || window.polyforgeClient) return;
          if (location.origin !== \(jsString(origin))) return;
          const port = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(handlerName);
          if (!port) return;
          let back = null, seq = 0;
          const CHUNK = \(chunkBytes), MAX_TEXT = \(maxText);
          const send = (m) => port.postMessage(m);
          Object.defineProperty(window, \(jsString(backFunction)), {
            value: () => { try { return back ? back() === true : false; } catch (e) { return false; } },
            enumerable: false, configurable: false, writable: false,
          });
          const failure = (code, message, status) => status ? { ok: false, code, message, status } : { ok: false, code, message };
          const result = (v) => v && v.ok === true ? { ok: true } : failure(v && v.code || 'failed', v && v.message || '未能保存。', v && v.status);
          const hostRoute = (url) => {
            let u;
            try { u = new URL(url, location.origin); } catch { return null; }
            return u.origin === location.origin && u.pathname.startsWith('/api/') && !u.username && !u.password ? u : null;
          };
          const base64 = (bytes) => {
            let s = '';
            for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
            return btoa(s);
          };
          async function bytesOut(header, blob) {
            const id = ++seq;
            if (await send(Object.assign({ id }, header)) !== true) return failure('failed', '未能保存。');
            let size = 0;
            for (let at = 0; at < blob.size; at += CHUNK) {
              const part = new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer());
              if (await send({ t: 'chunk', id, data: base64(part) }) !== true) return failure('failed', '文件没有传完整，未能保存。');
              size += part.length;
            }
            return result(await send({ t: 'end', id, size }));
          }
          async function file(t, source, name, mime) {
            name = typeof name === 'string' ? name : '';
            mime = typeof mime === 'string' ? mime : '';
            if (source && source.bytes instanceof Blob) return bytesOut({ t, name, mime: mime || source.bytes.type }, source.bytes);
            const url = source && typeof source.url === 'string' ? hostRoute(source.url) : null;
            if (!url) return failure('refused', '只能保存当前主机的文件。');
            return result(await send({ t, id: ++seq, url: url.href, name, mime }));
          }
          let queue = Promise.resolve();
          const serial = (job) => {
            const run = queue.then(job).catch(() => failure('failed', '未能保存。'));
            queue = run;
            return run;
          };
          window.polyforgeClient = Object.freeze({
            platform: 'ios',
            version: \(jsString(version)),
            onBack(listener) {
              back = listener;
              send({ t: 'onBack' }).catch(() => {});
              return () => { if (back === listener) back = null; };
            },
            reauth() { return send({ t: 'reauth' }).then((v) => v === true, () => false); },
            setThemeSource(theme) {
              if (theme !== 'system' && theme !== 'light' && theme !== 'dark') throw new TypeError('Invalid theme source.');
              send({ t: 'theme', value: theme }).catch(() => {});
            },
            saveFile(source, name, mime) { return serial(() => file('save', source, name, mime)); },
            share(input) {
              if (input && typeof input.text === 'string') {
                const text = input.text;
                return serial(async () => text.length > MAX_TEXT ? failure('refused', '文字太长，无法分享。') : result(await send({ t: 'share', id: ++seq, text })));
              }
              return serial(() => file('share', input && input.source, input && input.name, input && input.mime));
            },
            readClipboard() {
              return send({ t: 'clipboard' }).then((v) => v && typeof v.text === 'string' ? { text: v.text, truncated: v.truncated === true } : null, () => null);
            },
            listHosts() { return send({ t: 'hosts' }).then((v) => Array.isArray(v) ? v : [], () => []); },
            switchHost(host) {
              if (typeof host !== 'string') return Promise.resolve({ ok: false, code: 'not-found', message: '这台主机已不在 App 的主机列表里。' });
              const no = (v) => ({ ok: false, code: v && v.code || 'failed', message: v && v.message || '未能切换主机。' });
              return send({ t: 'switch', host }).then((v) => v && v.ok === true ? { ok: true } : no(v), () => no(null));
            },
            openHostList() { send({ t: 'hostList' }).catch(() => {}); },
          });
          send({ t: 'hello' }).catch(() => {});
        })();
        """
    }

    /// A transfer's header: a file into the share sheet as `name` (`kind` .save or .shareFile; from `url`, a host route,
    /// or from the bytes that follow), or a text to share.
    public struct Transfer: Equatable, Sendable {
        public enum Kind: Equatable, Sendable { case save, shareFile, shareText }
        public let kind: Kind
        public let id: Int
        public let name: String
        public let mime: String
        /// A host route (absolute): WKDownload reads it; nil when bytes follow (or for a text).
        public let url: String?
        public let text: String?
    }

    public enum Message: Equatable, Sendable {
        case hello
        case onBack
        case reauth
        case theme(String)
        case transfer(Transfer)
        /// The next bytes of transfer `id` (decoded from base64).
        case chunk(id: Int, data: Data)
        /// Transfer `id` sent `size` bytes in all.
        case end(id: Int, size: Int)
        case clipboard
        case hosts
        /// switchHost: to the saved host with this id (an unknown one is answered 'not-found').
        case switchHost(String)
        case hostList
    }

    /// A message body from the page (WKScriptMessage.body); nil for anything malformed or unknown.
    public static func parse(_ body: Any) -> Message? {
        guard let o = body as? [String: Any], let t = o["t"] as? String else { return nil }
        let id = o["id"] as? Int
        switch t {
        case "hello" where o.count == 1: return .hello
        case "onBack" where o.count == 1: return .onBack
        case "reauth" where o.count == 1: return .reauth
        case "clipboard" where o.count == 1: return .clipboard
        case "hosts" where o.count == 1: return .hosts
        case "hostList" where o.count == 1: return .hostList
        case "switch" where o.count == 2:
            guard let host = o["host"] as? String, host.count <= 64 else { return nil }
            return .switchHost(host)
        case "theme" where o.count == 2:
            guard let v = o["value"] as? String, ["system", "light", "dark"].contains(v) else { return nil }
            return .theme(v)
        case "save", "share":
            guard let id else { return nil }
            if t == "share", o.count == 3, let text = o["text"] as? String, text.count <= maxText {
                return .transfer(Transfer(kind: .shareText, id: id, name: "", mime: "text/plain", url: nil, text: text))
            }
            guard let name = o["name"] as? String, let mime = o["mime"] as? String, name.count <= 1024, mime.count <= 256 else { return nil }
            let url = o["url"] as? String
            guard o.count == (url == nil ? 4 : 5), url == nil || o["url"] is String else { return nil }
            return .transfer(Transfer(kind: t == "save" ? .save : .shareFile, id: id, name: name, mime: mime, url: url, text: nil))
        case "chunk" where o.count == 3:
            guard let id, let b64 = o["data"] as? String, b64.count <= (chunkBytes / 3 + 1) * 4, let data = Data(base64Encoded: b64) else { return nil }
            return .chunk(id: id, data: data)
        case "end" where o.count == 3:
            guard let id, let size = o["size"] as? Int, size >= 0 else { return nil }
            return .end(id: id, size: size)
        default: return nil
        }
    }

/// WKFrameInfo.securityOrigin (protocol, host, port; port 0 = the scheme's default) of a main frame equals the
    /// active host's origin. Anything else (an iframe, another origin after a stray navigation) is refused.
    public static func accepts(isMainFrame: Bool, scheme: String, host: String, port: Int, active: String?) -> Bool {
        guard isMainFrame, let active else { return false }
        let h = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let o = Origins.origin("\(scheme)://\(h)" + (port > 0 ? ":\(port)" : ""))
        return o != nil && o == active
    }
}

/// The edge-swipe back gesture after the page had its turn (plan-ios §2.4): there is no "go to background" on iOS, so
/// whatever the page does not handle goes back to the host list — the list (and settings) is always reachable.
public enum BackPolicy {
    public enum Action: Equatable, Sendable { case handledByPage, hostList }
    public static func afterPage(handled: Bool) -> Action { handled ? .handledByPage : .hostList }
}

/// When a main-frame load really finished (port of the Android S0Judge NavGate, AND-DIAG §1): only a commit seen after
/// this load started, followed by a finish, counts — a stale finish of a superseded navigation does not. A provisional
/// failure (network, TLS) also completes the load.
public struct NavGate: Sendable {
    public enum Result: Equatable, Sendable {
        case committed(url: String, httpStatus: Int?)
        case failed(String)
    }

    var started = false
    var committedURL: String?
    var status: Int?
    public private(set) var result: Result?

    public init() {}

    public mutating func start() { started = true; committedURL = nil; status = nil; result = nil }
    /// decidePolicyFor navigationResponse: the main frame's HTTP status.
    public mutating func response(status s: Int) { if started { status = s } }
    public mutating func commit(url: String) { if started { committedURL = url } }
    /// didFinish: ignored unless this load committed.
    public mutating func finish() {
        guard started, let u = committedURL, result == nil else { return }
        result = .committed(url: u, httpStatus: status)
    }
    public mutating func fail(_ error: String) {
        guard started, result == nil else { return }
        result = .failed(error)
    }
}
