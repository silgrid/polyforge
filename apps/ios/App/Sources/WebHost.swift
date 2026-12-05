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
    /// The page's host switcher (owner 12-05 「乙」): the saved hosts, a switch (a login first), the app's own list.
    func listHosts() -> [[String: Any]]
    func switchHost(_ id: String) async -> [String: Any]
    func openHostList()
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
        case .transfer(let t): page.files.begin(t) { replyHandler($0, nil) }
        case .chunk(let id, let data): replyHandler(page.files.chunk(id: id, data: data), nil)
        case .end(let id, let size): page.files.end(id: id, size: size) { replyHandler($0, nil) }
        case .clipboard: replyHandler(PageFiles.clipboard(), nil)
        case .hosts: replyHandler(page.events?.listHosts() ?? [], nil)
        case .switchHost(let id):
            Task { @MainActor in
                let r = await page.events?.switchHost(id) ?? HostSwitch.failure("failed", "未能切换主机。")
                replyHandler(r, nil)
            }
        case .hostList: page.events?.openHostList(); replyHandler(true, nil)
        }
    }
}

/// saveFile, share and readClipboard's native side (M-BRIDGE, dev.30; owner Q3: one entry for saving and sharing, the
/// share sheet). A host route is read by WKDownload in the page's own data store (its cookie, its proxy); bytes arrive
/// as base64 chunks into a file; either file, or a text, goes to UIActivityViewController (存储到"文件", 拷贝, other
/// apps); the file's directory is removed once the sheet closes, and stale ones (over an hour) when the next starts.
/// An <a download> or an attachment the page did not hand to saveFile (an older host page) is downloaded the same way.
@MainActor
final class PageFiles: NSObject, WKDownloadDelegate {
    typealias Reply = (Any?) -> Void
    weak var webView: WKWebView?
    let origin: String
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("pf-share", isDirectory: true)
    private struct Incoming { let transfer: Bridge.Transfer; let file: URL; let handle: FileHandle; var count: Int }
    private var incoming: Incoming?
    /// A download in flight: the name the page gave, where it goes, its HTTP status, who waits (nil: no page asked).
    private final class Download { var name = ""; var file: URL?; var status = 0; var reply: Reply? }
    private var downloads: [ObjectIdentifier: Download] = [:]

    init(origin: String) { self.origin = origin }

    static func ok() -> [String: Any] { ["ok": true] }
    static func failure(_ code: String, _ message: String, status: Int = 0) -> [String: Any] {
        var o: [String: Any] = ["ok": false, "code": code, "message": message]
        if status > 0 { o["status"] = status }
        return o
    }

    /// The clipboard's text for 粘贴 (iOS may ask 「允许粘贴」 first), at most Bridge.maxText characters; NSNull for none.
    static func clipboard() -> Any {
        guard UIPasteboard.general.hasStrings, let s = UIPasteboard.general.string, !s.isEmpty else { return NSNull() }
        let cut = String(s.prefix(Bridge.maxText))
        return ["text": cut, "truncated": cut.count < s.count] as [String: Any]
    }

    /// A new directory of its own for one file; directories over an hour old are removed first.
    private func newDirectory() throws -> URL {
        let fm = FileManager.default
        if let old = try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey]) {
            for d in old where ((try? d.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) < Date().addingTimeInterval(-3600) {
                try? fm.removeItem(at: d)
            }
        }
        let dir = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func begin(_ t: Bridge.Transfer, reply: @escaping Reply) {
        if let text = t.text { return present([text], cleanup: nil, reply: reply) }
        if let url = t.url {
            guard Origins.hostRoute(active: origin, url: url), let u = URL(string: url), let webView else {
                return reply(Self.failure("refused", "只能保存当前主机的文件。"))
            }
            webView.startDownload(using: URLRequest(url: u)) { [weak self] download in
                guard let self else { return }
                let d = Download(); d.name = t.name; d.reply = reply
                self.downloads[ObjectIdentifier(download)] = d
                download.delegate = self
            }
            return
        }
        abandonIncoming()
        do {
            let file = try newDirectory().appendingPathComponent(SaveNames.clean(t.name, mime: t.mime))
            guard FileManager.default.createFile(atPath: file.path, contents: nil) else { return reply(false) }
            incoming = Incoming(transfer: t, file: file, handle: try FileHandle(forWritingTo: file), count: 0)
            reply(true)
        } catch { reply(false) }
    }

    func chunk(id: Int, data: Data) -> Bool {
        guard var i = incoming, i.transfer.id == id else { return false }
        do { try i.handle.write(contentsOf: data) } catch { abandonIncoming(); return false }
        i.count += data.count
        incoming = i
        return true
    }

    func end(id: Int, size: Int, reply: @escaping Reply) {
        guard let i = incoming, i.transfer.id == id else { return reply(Self.failure("failed", "文件没有传完整，未能保存。")) }
        incoming = nil
        try? i.handle.close()
        let dir = i.file.deletingLastPathComponent()
        guard i.count == size else {
            try? FileManager.default.removeItem(at: dir)
            return reply(Self.failure("failed", "文件没有传完整，未能保存。"))
        }
        present([i.file], cleanup: dir, reply: reply)
    }

    private func abandonIncoming() {
        guard let i = incoming else { return }
        incoming = nil
        try? i.handle.close()
        try? FileManager.default.removeItem(at: i.file.deletingLastPathComponent())
    }

    /// The share sheet over the page (an iPad's popover anchored at the page's bottom centre); `cleanup` goes when it closes.
    private func present(_ items: [Any], cleanup: URL?, reply: @escaping Reply) {
        let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, completed, _, _ in
            if let cleanup { try? FileManager.default.removeItem(at: cleanup) }
            reply(completed ? Self.ok() : Self.failure("cancelled", "已取消。"))
        }
        guard let webView, var top = webView.window?.rootViewController else {
            if let cleanup { try? FileManager.default.removeItem(at: cleanup) }
            return reply(Self.failure("failed", "现在无法打开分享面板。"))
        }
        while let next = top.presentedViewController { top = next }
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = webView
            pop.sourceRect = CGRect(x: webView.bounds.midX, y: webView.bounds.maxY - 1, width: 1, height: 1)
            pop.permittedArrowDirections = []
        }
        top.present(sheet, animated: true)
    }

    /// A download the page did not ask for through saveFile (an <a download>, an attachment): tracked without a reply.
    func adopt(_ download: WKDownload) {
        if downloads[ObjectIdentifier(download)] == nil { downloads[ObjectIdentifier(download)] = Download() }
        download.delegate = self
    }

    // MARK: WKDownloadDelegate

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let d = downloads[ObjectIdentifier(download)] ?? Download()
        downloads[ObjectIdentifier(download)] = d
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            d.status = http.statusCode
            return completionHandler(nil) // cancelled: didFailWithError answers
        }
        guard let dir = try? newDirectory() else { return completionHandler(nil) }
        let file = dir.appendingPathComponent(SaveNames.clean(d.name.isEmpty ? suggestedFilename : d.name, mime: response.mimeType ?? ""))
        d.file = file
        completionHandler(file)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let d = downloads.removeValue(forKey: ObjectIdentifier(download)), let file = d.file else { return }
        present([file], cleanup: file.deletingLastPathComponent()) { result in d.reply?(result) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let d = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        if let file = d.file { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        d.reply?(d.status > 0 ? Self.failure("failed", "主机拒绝了下载（HTTP \(d.status)）。", status: d.status)
                              : Self.failure("failed", "下载没有完成，未能保存。"))
    }
}

/// One host's page: its WKWebView, data store, bridge and navigation rules.
@MainActor
final class HostPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    let host: PairedHost
    let route: Route
    let webView: WKWebView
    let files: PageFiles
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
        files = PageFiles(origin: host.origin)
        super.init()
        files.webView = webView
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
        // M-BRIDGE: an <a download> the page did not hand to saveFile (an older host page): the host's own routes and the
        // page's blob:/data: are downloaded into the share sheet (PageFiles), nothing else.
        if action.shouldPerformDownload, Origins.hostRoute(active: host.origin, url: s) || s.hasPrefix("blob:") || s.hasPrefix("data:") {
            return decisionHandler(.download, preferences)
        }
        // A main-frame load of a host route: only its response tells whether it is a file (decidePolicyFor response).
        if action.targetFrame?.isMainFrame == true, Origins.hostRoute(active: host.origin, url: s) { return decisionHandler(.allow, preferences) }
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
        if response.isForMainFrame, let u = response.response.url?.absoluteString, Origins.hostRoute(active: host.origin, url: u) {
            // A host route in the main frame: a file (an attachment, or a type WebKit cannot show) is downloaded into the
            // share sheet; anything else never replaces the page.
            let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
            let file = !response.canShowMIMEType || disposition.lowercased().hasPrefix("attachment")
            navLog.add(file ? "download \(path(response.response.url))" : "kept out: \(path(response.response.url))")
            return decisionHandler(file ? .download : .cancel)
        }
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

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { files.adopt(download) }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { files.adopt(download) }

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
