// MAC-ONLY: SwiftUI, WebKit, Network (iOS SDK). Not compiled on Linux.
//
// 设置 (Tailscale connection mode, account card, node name, background grace, advanced control server, diagnostics),
// 关于 / 开源许可, and the S0 self-check (plan-ios §8.2; JSON `pf-ios-s0-selfcheck/1`, judged by PolyforgeCore).
import Network
import PolyforgeCore
import SwiftUI
import WebKit

enum SettingsRoute: Hashable { case settings, about, licenses, selfCheck }

struct SettingsView: View {
    @EnvironmentObject var model: AppModel
    @State private var nodeName = ""
    @State private var control = ""
    @State private var showAdvanced = false

    var body: some View {
        Form {
            Section {
                Picker("Tailscale 连接方式", selection: Binding(get: { model.settings.tsMode }, set: { model.setTsMode($0) })) {
                    ForEach(TsMode.allCases, id: \.self) { Text($0.title).tag($0) }
                }
            } footer: {
                Text(model.settings.tsMode == .embedded
                     ? "App 自带一个 Tailscale 节点，只有本 App 的流量进入 tailnet，不占用系统 VPN。"
                     : "tailnet 里的主机经 iPhone 上的 Tailscale App（系统 VPN）访问。请先在那个 App 里登录并连接。")
            }
            if model.settings.tsMode == .embedded {
                Section("内置 Tailscale") {
                    LabeledContent("状态", value: Tailnet.gateText(model.ts.started ? model.ts.gate : .starting))
                    if let a = model.ts.loginName { LabeledContent("账号", value: a) }
                    if let t = model.ts.tailnet { LabeledContent("tailnet", value: t) }
                    if let d = model.ts.dnsName { LabeledContent("本机名称", value: d) }
                    if let e = Tailnet.expiryText(model.ts.expiry) { Text(e).font(.footnote).foregroundStyle(Theme.amber) }
                    if model.ts.gate == .ready {
                        Button("退出 Tailscale 登录", role: .destructive) { model.dialog = .tsLogout }
                    } else {
                        Button("登录 Tailscale") { model.tsLogin() }
                    }
                    if case .needsApproval = model.ts.gate { Button("打开 Tailscale 管理台") { model.tsAdmin() } }
                    if !model.ts.loggedIn {
                        TextField("节点名称（登录前可改）", text: $nodeName)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .onSubmit { model.setNodeName(nodeName) }
                    }
                }
                Section {
                    Picker("后台保持连接", selection: Binding(get: { model.settings.backgroundGraceSec }, set: { model.settings.backgroundGraceSec = $0 })) {
                        ForEach(AppSettings.backgroundGraceChoices, id: \.self) { Text(BackgroundPolicy.graceTitle($0)).tag($0) }
                    }
                } footer: { Text(BackgroundPolicy.note) }
                Section {
                    DisclosureGroup("高级", isExpanded: $showAdvanced) {
                        TextField("自定义控制服务器（留空 = Tailscale）", text: $control)
                            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        Button("保存控制服务器") { model.setControl(control) }
                        Text("更换控制服务器会清除本机的 Tailscale 登录。").font(.footnote).foregroundStyle(Theme.muted)
                    }
                }
            }
            Section("诊断") {
                Button("复制诊断信息") { model.copyDiagnostics() }
                NavigationLink("S0 自检", value: SettingsRoute.selfCheck)
            }
            Section {
                NavigationLink("关于 Polyforge", value: SettingsRoute.about)
                NavigationLink("开源许可", value: SettingsRoute.licenses)
            }
            if let n = model.notice { Section { Text(n).font(.footnote) } }
        }
        .navigationTitle("设置")
        .onAppear {
            nodeName = model.settings.tsNodeName
            control = model.settings.tsControl
            model.tsChanged()
        }
    }
}

struct AboutView: View {
    var body: some View {
        Form {
            LabeledContent("版本", value: AppInfo.fullVersion)
            LabeledContent("Bundle ID", value: AppInfo.bundleId)
            LabeledContent("系统", value: AppInfo.system)
            Section {
                Text("Polyforge iPhone App 打开你自己的 Polyforge 主机页面。版本号 \(AppInfo.version) 与安卓 App 的 \(AppInfo.version)-dev.N 对应，括号里是构建号（dev.N）。")
                    .font(.footnote).foregroundStyle(Theme.muted)
                Text("「Tailscale」是 Tailscale Inc. 的商标；本 App 通过 Tailscale 连接，但不是 Tailscale 的产品。").font(.footnote).foregroundStyle(Theme.muted)
            }
        }
        .navigationTitle("关于")
    }
}

struct LicensesView: View {
    @State private var items: [Licenses.Item] = []
    var body: some View {
        List(items) { item in
            NavigationLink {
                ScrollView { Text(item.text).font(.caption.monospaced()).textSelection(.enabled).padding() }
                    .navigationTitle(item.name).navigationBarTitleDisplayMode(.inline)
            } label: {
                VStack(alignment: .leading) {
                    Text(item.name)
                    Text("\(item.version) · \(item.license)").font(.caption).foregroundStyle(Theme.muted)
                }
            }
        }
        .overlay { if items.isEmpty { Text("许可清单缺失：请用 ./build-xcframework.sh 重新构建。").foregroundStyle(Theme.muted) } }
        .navigationTitle("开源许可")
        .onAppear {
            if items.isEmpty, let u = Bundle.main.url(forResource: "licenses-go", withExtension: "json"), let d = try? Data(contentsOf: u) {
                items = Licenses.parse(goJSON: d)
            }
        }
    }
}

// MARK: - S0 self-check

struct SelfCheckView: View {
    @EnvironmentObject var model: AppModel
    @StateObject private var runner = SelfCheckRunner()
    @State private var tailnetURL = ""
    @State private var directURL = ""

    var body: some View {
        Form {
            Section {
                TextField("tailnet https 地址，例如 https://名称.tailxxxx.ts.net/app/", text: $tailnetURL)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                TextField("直连地址（可选），例如 http://192.168.1.5:30080/app/", text: $directURL)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
            } footer: {
                Text("自检不需要配对：只检查内置 Tailscale、本地代理、页面加载、Cookie 和原生请求。完成后点「复制 JSON」发回。")
            }
            Section {
                Button(runner.running ? "正在自检…" : "开始自检") {
                    model.settings.selfCheckTailnetURL = tailnetURL
                    model.settings.selfCheckDirectURL = directURL
                    Task { await runner.run(model) }
                }.disabled(runner.running)
                if !runner.json.isEmpty {
                    Button("复制 JSON") { UIPasteboard.general.string = runner.json; model.notice = "自检 JSON 已复制。" }
                }
            }
            if !runner.items.isEmpty {
                Section("结果") {
                    ForEach(runner.items.indices, id: \.self) { i in
                        let it = runner.items[i]
                        HStack(alignment: .top) {
                            Image(systemName: it.ok == true ? "checkmark.circle.fill" : it.ok == false ? "xmark.octagon.fill" : "minus.circle")
                                .foregroundStyle(it.ok == true ? Theme.green : it.ok == false ? Theme.red : Theme.muted)
                            VStack(alignment: .leading) {
                                Text(it.id).font(.subheadline.monospaced())
                                Text(it.detail.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " "))
                                    .font(.caption2).foregroundStyle(Theme.muted)
                            }
                        }
                    }
                }
            }
            if let page = runner.page {
                Section("页面预览") { SelfCheckPreview(webView: page.webView).frame(height: 220) }
            }
        }
        .navigationTitle("S0 自检")
        .onAppear {
            tailnetURL = model.settings.selfCheckTailnetURL
            directURL = model.settings.selfCheckDirectURL
        }
    }
}

struct SelfCheckPreview: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ v: WKWebView, context: Context) {}
}

/// A throwaway WKWebView for the self-check: its own non-persistent store (with or without the proxy), the bridge
/// shim for the checked origin (answers reauth with false), NavGate for an honest "loaded".
@MainActor
final class SelfCheckPage: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    let webView: WKWebView
    let origin: String
    var gate = NavGate()
    var proxy407 = 0
    var events: [String] = []
    var credential: (String, String)?
    private var done: CheckedContinuation<NavGate.Result?, Never>?

    init(origin: String, proxy: (host: String, port: UInt16, user: String, password: String)?) {
        self.origin = origin
        let cfg = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.nonPersistent()
        if let p = proxy, let port = NWEndpoint.Port(rawValue: p.port) {
            var pc = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: NWEndpoint.Host(p.host), port: port))
            pc.applyCredential(username: p.user, password: p.password)
            pc.allowFailover = false
            store.proxyConfigurations = [pc]
            credential = (p.user, p.password)
        }
        cfg.websiteDataStore = store
        cfg.applicationNameForUserAgent = "Mobile/15E148 PolyforgeIOS/\(AppInfo.fullVersion)"
        let ucc = WKUserContentController()
        ucc.addUserScript(WKUserScript(source: Bridge.shim(version: AppInfo.fullVersion, origin: origin), injectionTime: .atDocumentStart,
                                       forMainFrameOnly: true, in: .page))
        cfg.userContentController = ucc
        webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), configuration: cfg)
        super.init()
        ucc.addScriptMessageHandler(self, contentWorld: .page, name: Bridge.handlerName)
        webView.navigationDelegate = self
    }

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let o = message.frameInfo.securityOrigin
        let ok = Bridge.accepts(isMainFrame: message.frameInfo.isMainFrame, scheme: o.protocol, host: o.host, port: o.port, active: origin)
        events.append("bridge \(ok ? "ok" : "refused") \(Bridge.parse(message.body).map { "\($0)" } ?? "?")")
        replyHandler(false, nil)
    }

    func load(_ url: URL, timeoutSec: Double = 25) async -> NavGate.Result? {
        gate.start()
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData))
        return await withCheckedContinuation { c in
            done = c
            DispatchQueue.main.asyncAfter(deadline: .now() + timeoutSec) { [weak self] in self?.finish() }
        }
    }

    private func finish() { if let d = done { done = nil; d.resume(returning: gate.result) } }

    func evaluate(_ js: String) async -> Any? { try? await webView.evaluateJavaScript(js) }

    func webView(_ w: WKWebView, decidePolicyFor r: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if r.isForMainFrame, let h = r.response as? HTTPURLResponse { gate.response(status: h.statusCode); events.append("http \(h.statusCode)") }
        decisionHandler(.allow)
    }
    func webView(_ w: WKWebView, didCommit n: WKNavigation!) { gate.commit(url: w.url?.absoluteString ?? ""); events.append("commit") }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) { gate.finish(); events.append("finish"); if gate.result != nil { finish() } }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { fail(e) }
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { fail(e) }
    private func fail(_ e: Error) {
        let n = e as NSError
        gate.fail("\(n.domain) \(n.code) \(n.localizedDescription)")
        events.append("error \(n.domain) \(n.code)")
        finish()
    }
    func webView(_ w: WKWebView, didReceive c: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let ps = c.protectionSpace
        if ps.isProxy(), ps.host == "127.0.0.1", let cr = credential, c.previousFailureCount < 3 {
            proxy407 += 1
            events.append("proxy 407 (realm \(ps.realm ?? "-"))")
            return completionHandler(.useCredential, URLCredential(user: cr.0, password: cr.1, persistence: .forSession))
        }
        completionHandler(.performDefaultHandling, nil)
    }
}

@MainActor
final class SelfCheckRunner: ObservableObject {
    @Published var running = false
    @Published var items: [CheckItem] = []
    @Published var json = ""
    @Published var page: SelfCheckPage?
    private var details: [String: Any] = [:]

    private func add(_ i: CheckItem) { items.append(i) }

    static func appURL(_ s: String) -> URL? {
        guard let o = Origins.origin(s) else { return nil }
        // A bare origin gets /app/ (the host only serves its page there; AND-DIAG finding 3).
        let path = pathOf(s)
        return URL(string: o + (path.hasPrefix("/app/") ? path : "/app/"))
    }

    static func pathOf(_ s: String) -> String {
        guard let r = s.range(of: "://") else { return "" }
        let rest = s[r.upperBound...]
        return rest.firstIndex(of: "/").map { String(rest[$0...]) } ?? ""
    }

    func run(_ model: AppModel) async {
        running = true
        items = []
        json = ""
        details = [:]
        let node = model.node
        let raw = node.raw
        let t0 = Date()
        let tailnet = model.settings.selfCheckTailnetURL, direct = model.settings.selfCheckDirectURL
        let known = model.hostStore.all().map(\.origin)

        if let tURL = SelfCheckRunner.appURL(tailnet), let origin = Origins.origin(tailnet), let target = Origins.target(origin) {
            if model.settings.tsMode != .embedded {
                add(CheckItem(id: "node.running", ok: nil, detail: ["note": "fallback mode: switch 设置 → Tailscale 连接方式 to 内置"]))
            } else {
                await node.setOrigins(known, pairing: origin)
                let s0 = Date()
                let g = await node.awaitReady(timeoutMs: 45_000)
                add(CheckItem(id: "node.running", ok: g == .ready, detail: ["gate": "\(g)", "ms": "\(Int(Date().timeIntervalSince(s0) * 1000))"]))
                if case .needsLogin = g { add(CheckItem(id: "node.login", ok: nil, detail: ["note": "设置 → 登录 Tailscale，然后重跑自检"])) }
                if g == .ready {
                    let p = await Task.detached { node.probe(origin) }.value
                    add(CheckItem(id: "tailnet.probe", ok: p.ok, detail: ["ms": "\(p.ms)", "err": p.error ?? ""]))
                    let api = HostAPI(origin: origin, transport: node.transport(for: .embeddedTailnet))
                    let r = await api.probe()
                    var fetchOK = false
                    var fd: [String: String] = [:]
                    switch r {
                    case .success(let pr): fetchOK = true; fd["authenticated"] = "\(pr.authenticated)"
                    case .failure(let f):
                        fd["failure"] = f.message
                        if case .notPolyforge = f { fetchOK = true } // the host answered through the node; TLS verified
                        if case .refused = f { fetchOK = true }
                    }
                    add(CheckItem(id: "tailnet.fetch", ok: fetchOK, detail: fd))
                    let px = await node.proxy()
                    add(CheckItem(id: "proxy.listening", ok: px != nil, detail: ["port": px.map { "\($0.port)" } ?? "-"]))
                    let before = SelfCheckJudge.counters(statusJSON: raw.statusJSON(), hostPort: target.hostPort)
                    let pg = SelfCheckPage(origin: origin, proxy: px)
                    page = pg
                    let res = await pg.load(tURL)
                    let after = SelfCheckJudge.counters(statusJSON: raw.statusJSON(), hostPort: target.hostPort)
                    let delta = SelfCheckJudge.delta(before, after)
                    let j = SelfCheckJudge.page(res, delta: delta, expectProxy: true)
                    add(CheckItem(id: "tailnet.web", ok: j.ok, detail: ["result": res.map { "\($0)" } ?? "timeout", "connects": "\(delta.connects)",
                                                                       "plain": "\(delta.plainHTTP)", "bytesDown": "\(delta.bytesDown)",
                                                                       "proxy407Answered": "\(pg.proxy407)", "notes": j.notes.joined(separator: "; ")]))
                    let platform = await pg.evaluate("window.polyforgeClient ? window.polyforgeClient.platform + '/' + typeof window.polyforgeClient.reauth : 'none'") as? String
                    add(CheckItem(id: "bridge.shim", ok: platform == "ios/function", detail: ["seen": platform ?? "-"]))
                    details["tailnetNav"] = pg.events
                }
            }
        } else if !tailnet.isEmpty {
            add(CheckItem(id: "node.running", ok: false, detail: ["note": "bad tailnet URL"]))
        }

        if let dURL = SelfCheckRunner.appURL(direct), let origin = Origins.origin(direct), let target = Origins.target(origin) {
            await node.setOrigins(known + (Origins.origin(tailnet).map { [$0] } ?? []), pairing: origin)
            let api = HostAPI(origin: origin, transport: node.transport(for: .direct))
            let r = await api.probe()
            var d: [String: String] = [:]
            var ok = false
            switch r {
            case .success: ok = true
            case .failure(let f): d["failure"] = f.message; if case .notPolyforge = f { ok = true }
            }
            add(CheckItem(id: "direct.fetch", ok: ok, detail: d))
            let before = SelfCheckJudge.counters(statusJSON: raw.statusJSON(), hostPort: target.hostPort)
            let pg = SelfCheckPage(origin: origin, proxy: nil)
            page = pg
            let res = await pg.load(dURL)
            let delta = SelfCheckJudge.delta(before, SelfCheckJudge.counters(statusJSON: raw.statusJSON(), hostPort: target.hostPort))
            let j = SelfCheckJudge.page(res, delta: delta, expectProxy: false)
            add(CheckItem(id: "direct.web", ok: j.ok, detail: ["result": res.map { "\($0)" } ?? "timeout", "notes": j.notes.joined(separator: "; ")]))
            details["directNav"] = pg.events
        }

        // Cookie attributes survive the trip into a WKHTTPCookieStore (plan-ios §2.6, S0 item 7).
        let store = WKWebsiteDataStore.nonPersistent()
        let setCookie = "pi_web_session=selfcheck\(Int.random(in: 1000...9999)); HttpOnly; SameSite=Strict; Path=/; Max-Age=60"
        let cookieOrigin = Origins.origin(tailnet) ?? Origins.origin(direct) ?? "http://10.0.0.1:30080"
        if let u = URL(string: cookieOrigin + "/"), let c = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": setCookie], for: u).first {
            await store.httpCookieStore.setCookie(c)
            let back = await store.httpCookieStore.allCookies().first { $0.name == "pi_web_session" }
            add(CheckItem(id: "cookie.attributes", ok: back?.isHTTPOnly == true && back?.sameSitePolicy == .sameSiteStrict,
                          detail: ["httpOnly": "\(back?.isHTTPOnly ?? false)", "sameSite": back?.sameSitePolicy?.rawValue ?? "-", "domain": back?.domain ?? "-"]))
        }

        let report: [String: Any] = [
            "schema": Diagnostics.selfCheckSchema,
            "app": AppInfo.fullVersion,
            "device": "\(AppInfo.model) \(AppInfo.system)",
            "mode": model.settings.tsMode.rawValue,
            "durationMs": Int(Date().timeIntervalSince(t0) * 1000),
            "checks": items.map(\.dict),
            "status": Diagnostics.parseJSON(raw.statusJSON()),
            "proxyEvents": Diagnostics.parseJSON(raw.proxyEventsJSON()),
            "lastBackgroundCycle": model.lastCycle,
            "network": model.network.current.map { ["satisfied": $0.satisfied, "primary": $0.primary ?? "", "type": $0.primaryType ?? ""] } ?? [:],
            "details": details,
            "log": model.nodeLog.all().suffix(60).map { $0 },
        ]
        json = Diagnostics.json(report)
        await node.setOrigins(known)
        running = false
    }
}
