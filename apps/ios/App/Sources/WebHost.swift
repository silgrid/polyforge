// MAC-ONLY: WebKit, Network, UIKit (iOS SDK). Not compiled on Linux.
//
// The WKWebView host container (plan-ios §2.3.3, §2.4, §3): one WKWebView and one WKWebsiteDataStore(forIdentifier:)
// per host (cookies, storage and proxy configuration never shared between hosts, even two on one IP); a tailnet host's
// store gets the HTTP CONNECT proxy of the embedded node (127.0.0.1, random credential, no failover to direct); the
// bridge shim at document start; navigation kept to the host's /app/; the edge-swipe back gesture asks the page first.
import Network
import PolyforgeCore
import SwiftUI
import UIKit
import WebKit

/// Events the web container reports to the app model.
@MainActor
protocol WebHostEvents: AnyObject {
    func reauth(hostId: String) async -> Bool
    func theme(_ value: String)
    func mainFrameFailed(hostId: String, status: Int?, message: String)
    func pageLoaded(hostId: String)
    func pageReady(hostId: String, bridgeSeen: Bool)
    func backToList()
    func openExternal(_ url: URL)
    func renderGoneTooOften(hostId: String)
}

/// WKWebsiteDataStore per host, the cookie side of DeviceAuth (CookieSink).
final class WebCookies: CookieSink, @unchecked Sendable {
    /// Called before a host's store is removed: its WKWebView must be gone first (remove(forIdentifier:) fails while a
    /// web view uses the store).
    var beforeClear: (@MainActor (PairedHost) -> Void)?

    func put(host: PairedHost, setCookie: String) async { await putOnMain(host, setCookie) }
    func clear(host: PairedHost) async { await clearOnMain(host) }

    @MainActor private func putOnMain(_ host: PairedHost, _ setCookie: String) async {
        guard let url = URL(string: host.origin + "/") else { return }
        // Foundation's own Set-Cookie parser keeps HttpOnly/SameSite; CookieSpec is the fallback (S0 item 7 checks both).
        var cookies = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": setCookie], for: url)
        if cookies.isEmpty, let p = CookieSpec.parse(setCookie)?.properties(origin: host.origin), let c = HTTPCookie(properties: p) {
            cookies = [c]
        }
        let store = WKWebsiteDataStore(forIdentifier: host.storeId)
        for c in cookies { await store.httpCookieStore.setCookie(c) }
    }

    @MainActor private func clearOnMain(_ host: PairedHost) async {
        beforeClear?(host)
        do { try await WKWebsiteDataStore.remove(forIdentifier: host.storeId) } catch {
            // Still in use or already gone: clear its records instead.
            let store = WKWebsiteDataStore(forIdentifier: host.storeId)
            await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
        }
    }
}

/// window.polyforgeClient's native side (WKScriptMessageHandlerWithReply): checks the sending frame, answers reauth.
@MainActor
final class BridgeHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var page: HostPage?

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let page else { return replyHandler(nil, "gone") }
        let o = message.frameInfo.securityOrigin
        guard Bridge.accepts(isMainFrame: message.frameInfo.isMainFrame, scheme: o.protocol, host: o.host, port: o.port, active: page.host.origin),
              let m = Bridge.parse(message.body) else { return replyHandler(nil, "refused") }
        switch m {
        case .hello: replyHandler(true, nil)
        case .onBack: page.bridgeSeen = true; replyHandler(true, nil)
        case .theme(let v): page.events?.theme(v); replyHandler(true, nil)
        case .reauth:
            Task { @MainActor in
                let ok = await page.events?.reauth(hostId: page.host.id) ?? false
                replyHandler(ok, nil)
            }
        }
    }
}

/// One host's page: its WKWebView, data store, bridge and navigation rules.
@MainActor
final class HostPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    let host: PairedHost
    let route: Route
    let webView: WKWebView
    weak var events: WebHostEvents?
    var bridgeSeen = false
    private var nav = NavGate()
    private var crashes: [Date] = []
    private let handler = BridgeHandler()
    /// Recent navigation events for 「复制诊断」 (paths of this host only).
    let navLog = Diagnostics.Ring(cap: 60)
    var proxyCredential: (String, String)?

    init(host: PairedHost, route: Route, proxy: (host: String, port: UInt16, user: String, password: String)?, events: WebHostEvents) {
        self.host = host
        self.route = route
        self.events = events
        let cfg = WKWebViewConfiguration()
        let store = WKWebsiteDataStore(forIdentifier: host.storeId)
        if route == .embeddedTailnet, let p = proxy, let port = NWEndpoint.Port(rawValue: p.port) {
            var pc = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: NWEndpoint.Host(p.host), port: port))
            pc.applyCredential(username: p.user, password: p.password)
            pc.allowFailover = false // never fall back to direct: a tailnet name must not leak to the system resolver
            store.proxyConfigurations = [pc]
            proxyCredential = (p.user, p.password)
        } else {
            store.proxyConfigurations = []
        }
        cfg.websiteDataStore = store
        cfg.applicationNameForUserAgent = "Mobile/15E148 PolyforgeIOS/\(AppInfo.fullVersion)"
        cfg.allowsInlineMediaPlayback = true
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        let ucc = WKUserContentController()
        ucc.addUserScript(WKUserScript(source: Bridge.shim(version: AppInfo.fullVersion, origin: host.origin),
                                       injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        ucc.addScriptMessageHandler(handler, contentWorld: .page, name: Bridge.handlerName)
        cfg.userContentController = ucc
        webView = WKWebView(frame: .zero, configuration: cfg)
        super.init()
        handler.page = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false // the page has no URL routes; the edge swipe goes to onBack
        webView.scrollView.contentInsetAdjustmentBehavior = .never // the page avoids safe areas itself (viewport-fit=cover)
        webView.isOpaque = false
        #if DEBUG
        webView.isInspectable = true
        #endif
    }

    func load() {
        guard let url = URL(string: Origins.appURL(host.origin)) else { return }
        bridgeSeen = false
        nav.start()
        navLog.add("load /app/")
        webView.load(URLRequest(url: url))
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Bridge.pageReadyMs) * 1_000_000)
            guard let self else { return }
            self.events?.pageReady(hostId: self.host.id, bridgeSeen: self.bridgeSeen)
        }
    }

    func reload() {
        nav.start()
        navLog.add("reload")
        if webView.url == nil { load() } else { webView.reload() }
    }

    func stop() { webView.stopLoading() }

    /// The edge swipe: the page's onBack first (≤ 300 ms), then the host list.
    func back() async {
        var handled = false
        if bridgeSeen {
            handled = await withTaskGroup(of: Bool.self) { g -> Bool in
                g.addTask { @MainActor in
                    ((try? await self.webView.callAsyncJavaScript(Bridge.backScript, arguments: [:], in: nil, contentWorld: .page)) as? Bool) ?? false
                }
                g.addTask {
                    try? await Task.sleep(nanoseconds: UInt64(Bridge.backTimeoutMs) * 1_000_000)
                    return false
                }
                let first = await g.next() ?? false
                g.cancelAll()
                return first
            }
        }
        if BackPolicy.afterPage(handled: handled) == .hostList { events?.backToList() }
    }

    func tearDown() {
        webView.stopLoading()
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.removeFromSuperview()
    }

    private func path(_ u: URL?) -> String { u.map { Origins.origin($0.absoluteString) == host.origin ? $0.path : "(other origin)" } ?? "-" }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, preferences: WKWebpagePreferences,
                 decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel, preferences) }
        let s = url.absoluteString
        if s == "about:blank" || s.hasPrefix("about:srcdoc") || s.hasPrefix("blob:") || s.hasPrefix("data:") {
            return decisionHandler(action.targetFrame?.isMainFrame == true ? .cancel : .allow, preferences)
        }
        if action.targetFrame?.isMainFrame == false {
            // Subframes: same rules as the main frame's origin (the page embeds nothing foreign today).
            return decisionHandler(Origins.origin(s) == host.origin ? .allow : .cancel, preferences)
        }
        if Origins.allowsAppNavigation(active: host.origin, url: s) { return decisionHandler(.allow, preferences) }
        decisionHandler(.cancel, preferences)
        navLog.add("left the app: \(path(url))")
        if Origins.externalAllowed(s) { events?.openExternal(url) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, let r = response.response as? HTTPURLResponse {
            nav.response(status: r.statusCode)
            navLog.add("http \(r.statusCode) \(path(r.url))")
            if r.statusCode == 503 || r.statusCode >= 500 {
                decisionHandler(.cancel)
                events?.mainFrameFailed(hostId: host.id, status: r.statusCode, message: "主机出错（HTTP \(r.statusCode)）。")
                return
            }
            if r.statusCode == 403, route == .embeddedTailnet {
                decisionHandler(.allow) // the page shows the host's own D2 sentence
                return
            }
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        nav.commit(url: webView.url?.absoluteString ?? "")
        navLog.add("commit \(path(webView.url))")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        nav.finish()
        navLog.add("finish \(path(webView.url))")
        if case .committed = nav.result { events?.pageLoaded(hostId: host.id) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

    private func failed(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { navLog.add("cancelled"); return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return } // frame load interrupted by our own policy
        nav.fail("\(e.domain) \(e.code)")
        navLog.add("error \(e.domain) \(e.code)")
        let msg: String
        switch e.code {
        case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate,
             NSURLErrorServerCertificateNotYetValid, NSURLErrorServerCertificateHasUnknownRoot:
            msg = "主机的 HTTPS 证书无法验证，已拒绝连接。"
        case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed:
            msg = route == .embeddedTailnet ? "经内置 Tailscale 找不到主机名。" : "找不到主机名。若这是 tailnet 地址，请确认 iPhone 上的 Tailscale App 已连接。"
        case NSURLErrorNotConnectedToInternet: msg = "iPhone 没有网络连接。"
        case NSURLErrorTimedOut: msg = "连接主机超时。"
        default: msg = "打不开主机页面（\(e.localizedDescription)）。"
        }
        events?.mainFrameFailed(hostId: host.id, status: nil, message: msg)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Reload, at most 3 times a minute (plan-ios §2.4).
        let now = Date()
        crashes = crashes.filter { now.timeIntervalSince($0) < 60 } + [now]
        navLog.add("content process terminated")
        if crashes.count > 3 { events?.renderGoneTooOften(hostId: host.id) } else { reload() }
    }

    /// The local proxy's 407 (realm "polyforge" on 127.0.0.1): answered with the bridge's credential if WebKit did not
    /// use the one on ProxyConfiguration (plan-ios §2.3.3-5, S0 item 4). Everything else: default handling.
    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let ps = challenge.protectionSpace
        if ps.isProxy(), ps.host == "127.0.0.1", ps.realm == "polyforge", let c = proxyCredential, challenge.previousFailureCount < 3 {
            navLog.add("proxy 407 answered")
            return completionHandler(.useCredential, URLCredential(user: c.0, password: c.1, persistence: .forSession))
        }
        completionHandler(.performDefaultHandling, nil)
    }

    // MARK: WKUIDelegate

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = action.request.url, Origins.externalAllowed(u.absoluteString) { events?.openExternal(u) }
        return nil // no window.open inside the app
    }

    // Camera/microphone requests from the page: refused (the page never asks; file inputs use the system picker).
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }
}

/// Keeps a few hosts' pages alive so switching back does not reload (most recent last).
@MainActor
final class WebHosts {
    private(set) var pages: [HostPage] = []
    let limit = 3

    func page(for hostId: String) -> HostPage? { pages.first { $0.host.id == hostId } }

    func make(host: PairedHost, route: Route, proxy: (host: String, port: UInt16, user: String, password: String)?, events: WebHostEvents) -> HostPage {
        drop(host.id)
        let p = HostPage(host: host, route: route, proxy: proxy, events: events)
        pages.append(p)
        while pages.count > limit { pages.removeFirst().tearDown() }
        return p
    }

    func touch(_ hostId: String) {
        if let i = pages.firstIndex(where: { $0.host.id == hostId }) { pages.append(pages.remove(at: i)) }
    }

    func drop(_ hostId: String) {
        pages.filter { $0.host.id == hostId }.forEach { $0.tearDown() }
        pages.removeAll { $0.host.id == hostId }
    }

    func dropAll() { pages.forEach { $0.tearDown() }; pages.removeAll() }
}

/// SwiftUI wrapper: shows the active page's WKWebView with a left-edge pan for back.
struct WebViewContainer: UIViewRepresentable {
    let page: HostPage

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.backgroundColor = .clear
        let edge = UIScreenEdgePanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.edge(_:)))
        edge.edges = .left
        v.addGestureRecognizer(edge)
        context.coordinator.page = page
        attach(page.webView, to: v)
        return v
    }

    func updateUIView(_ v: UIView, context: Context) {
        context.coordinator.page = page
        if page.webView.superview !== v {
            v.subviews.forEach { $0.removeFromSuperview() }
            attach(page.webView, to: v)
        }
    }

    private func attach(_ w: WKWebView, to v: UIView) {
        w.translatesAutoresizingMaskIntoConstraints = false
        v.addSubview(w)
        NSLayoutConstraint.activate([w.leadingAnchor.constraint(equalTo: v.leadingAnchor), w.trailingAnchor.constraint(equalTo: v.trailingAnchor),
                                     w.topAnchor.constraint(equalTo: v.topAnchor), w.bottomAnchor.constraint(equalTo: v.bottomAnchor)])
    }

    @MainActor
    final class Coordinator: NSObject {
        weak var page: HostPage?
        @objc func edge(_ g: UIScreenEdgePanGestureRecognizer) {
            guard g.state == .ended, let page else { return }
            Task { @MainActor in await page.back() }
        }
    }
}
