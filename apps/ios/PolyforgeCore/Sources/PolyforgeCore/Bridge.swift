import Foundation

/// `window.polyforgeClient` on the active host's page (plan-ios §3; contract V/client/src/shared/client-app-bridge.ts,
/// AS3 + R401): `platform: 'ios'`, `version`, `onBack(listener)`, `reauth(): Promise<boolean>`, `setThemeSource`. A
/// document-start WKUserScript (main frame only, page content world) that checks it runs on the host's origin; it talks
/// to the shell through the `polyforgeIOS` WKScriptMessageHandlerWithReply, which in turn checks the sending frame
/// (main frame, same origin). No credential ever crosses it: `reauth` answers only true or false. No `workstations.*`
/// (AS3 §5 risk 1: the page detects the Mac bridge by all 11 methods).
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
          let back = null;
          const send = (m) => port.postMessage(m);
          Object.defineProperty(window, \(jsString(backFunction)), {
            value: () => { try { return back ? back() === true : false; } catch (e) { return false; } },
            enumerable: false, configurable: false, writable: false,
          });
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
          });
          send({ t: 'hello' }).catch(() => {});
        })();
        """
    }

    public enum Message: Equatable, Sendable {
        case hello
        case onBack
        case reauth
        case theme(String)
    }

    /// A message body from the page (WKScriptMessage.body); nil for anything malformed or unknown.
    public static func parse(_ body: Any) -> Message? {
        guard let o = body as? [String: Any], let t = o["t"] as? String, o.count <= 2 else { return nil }
        switch t {
        case "hello": return .hello
        case "onBack": return .onBack
        case "reauth": return .reauth
        case "theme":
            guard let v = o["value"] as? String, ["system", "light", "dark"].contains(v) else { return nil }
            return .theme(v)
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
