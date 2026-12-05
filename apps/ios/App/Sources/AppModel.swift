// MAC-ONLY: SwiftUI/UIKit/WebKit/AuthenticationServices (iOS SDK). Not compiled on Linux.
//
// The app's state and flows (mirror of the Android MainActivity; plan-ios §2.4–§2.8, §3): host list and status probes,
// pairing (scan, confirm, manual entry, cleartext confirm), opening a host (embedded node gate → device login → page),
// the bridge's reauth, the reconnect machine's effects, the Tailscale login/approval/expiry flow, settings,
// diagnostics, foreground-only node with background grace. All decisions live in PolyforgeCore (Linux-tested); this
// file wires them to the platform.
import AuthenticationServices
import Combine
import PolyforgeCore
import SwiftUI
import UIKit

enum HostStatus: Equatable {
    case checking, online
    case offline(String)
    case refused(String)
}

struct TsView: Equatable {
    var mode: TsMode = .embedded
    var started = false
    var gate: Tailnet.Gate = .starting
    var loginName: String?
    var tailnet: String?
    var dnsName: String?
    var expiry: Tailnet.Expiry = .none
    var nodeName = "polyforge-iphone"
    var control = ""
    var loggedIn = false
}

enum AppSheet: Identifiable, Equatable {
    case scan
    case confirm(Origins.PairingLink)
    case manual(prefill: String)
    var id: String {
        switch self {
        case .scan: return "scan"
        case .confirm(let l): return "confirm-" + l.origin
        case .manual: return "manual"
        }
    }
}

enum AppDialog: Identifiable, Equatable {
    case revoked(PairedHost, String)
    case remove(PairedHost)
    case cleartext(origin: String, key: String)
    case tsLogout
    var id: String {
        switch self {
        case .revoked(let h, _): return "revoked-" + h.id
        case .remove(let h): return "remove-" + h.id
        case .cleartext(let o, _): return "cleartext-" + o
        case .tsLogout: return "tslogout"
        }
    }
}

@MainActor
final class AppModel: ObservableObject, WebHostEvents {
    // Stores and services
    let settings = AppSettings(UserDefaultsStore())
    let hostStore: HostStore
    let creds = KeychainCredentialStore()
    let tsState = KeychainStateStore()
    let cookies = WebCookies()
    let nodeLog = Diagnostics.Ring(cap: 120)
    let node: EmbeddedNode
    let auth: DeviceAuth
    let web = WebHosts()
    let network = NetworkMonitor()
    let login = TailscaleLogin()
    var reconnect = ReconnectMachine()

    // Screens
    @Published var hosts: [PairedHost] = []
    @Published var status: [String: HostStatus] = [:]
    @Published var showingWeb = false
    @Published var webHostId: String?
    @Published var webBusy: String?
    @Published var webError: String?
    @Published var webGate: Tailnet.Gate?
    @Published var webBanner: String?
    @Published var bar: ReconnectMachine.Bar?
    @Published var sheet: AppSheet?
    @Published var dialog: AppDialog?
    @Published var notice: String?
    @Published var pairBusy = false
    @Published var pairError: String?
    @Published var pairGate: Tailnet.Gate?
    @Published var scanHint: (text: String, prefill: String?)?
    @Published var ts = TsView()
    @Published var themeSource = "system"
    @Published var settingsPath: [SettingsRoute] = []

    private var afterTsReady: (() -> Void)?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var closeWork: DispatchWorkItem?
    private var closedByBackground = false
    private var backgroundAt: Date?
    /// Measurements of the last background cycle (S0 item 8): granted background time, closed or not.
    private(set) var lastCycle: [String: Any] = [:]

    var activePage: HostPage? { webHostId.flatMap { web.page(for: $0) } }

    init() {
        var hostsFile = AppInfo.supportDir.appendingPathComponent("hosts.json")
        hostStore = HostStore(file: hostsFile)
        hostStore.afterWrite = { url in var u = url; AppInfo.excludeFromBackup(&u) }
        AppInfo.excludeFromBackup(&hostsFile)
        // Keychain items survive an uninstall: a fresh install (no hosts.json) starts clean (plan-ios §2.7).
        if !hostStore.existedAtStart {
            creds.items.deleteAll()
            tsState.forget()
        }
        let log = nodeLog
        var nodeRef: EmbeddedNode?
        let goHost = GoHost(state: tsState, log: log) { s, u, i in
            Task { await nodeRef?.onState(state: s, authURL: u, infoJSON: i) }
        }
        let n = EmbeddedNode(bridge: GoBridge(host: goHost), settings: settings, dir: AppInfo.tsnetDir.path, model: AppInfo.model)
        nodeRef = n
        node = n
        let s = settings
        let deviceNameSetting = settings
        auth = DeviceAuth(hosts: hostStore, creds: creds, cookies: cookies,
                          deviceName: { DeviceName.clean(deviceNameSetting.deviceName, model: AppInfo.model) },
                          api: { origin in
                              let r = Tailnet.route(mode: s.tsMode, origin: origin, suffix: s.tsSuffix)
                              return HostAPI(origin: origin, transport: n.transport(for: r))
                          })
        cookies.beforeClear = { [weak self] host in self?.web.drop(host.id) }
        Task { await n.setListener { [weak self] _ in Task { @MainActor in self?.tsChanged() } } }
        network.onChange = { [weak self] p in self?.feed(.path(p)) }
        network.start()
        refreshHosts()
        if let last = hostStore.lastOpened() { open(last) }
    }

    // MARK: helpers

    func route(_ origin: String) -> Route { Tailnet.route(mode: settings.tsMode, origin: origin, suffix: settings.tsSuffix) }
    func api(_ origin: String) -> HostAPI { HostAPI(origin: origin, transport: node.transport(for: route(origin))) }
    func cleartext(_ origin: String) -> Bool { Origins.isCleartext(origin, suffix: settings.tsSuffix) }

    func refreshHosts() {
        hosts = hostStore.all().sorted { $0.lastOpenedAt > $1.lastOpenedAt }
        let origins = hosts.filter { !$0.revoked }.map(\.origin)
        Task { await node.setOrigins(origins) }
    }

    /// A host's refusal: on a tailnet host carried by the embedded node, a 403 is D2 (another Tailscale account).
    func failureText(_ origin: String, _ f: HostFailure) -> String {
        if case .refused(let says) = f, route(origin) == .embeddedTailnet { return Tailnet.d2Hint(hostSays: says, loginName: ts.loginName) }
        return f.message
    }

    // MARK: host list

    func showHosts() {
        showingWeb = false
        pairBusy = false; pairError = nil
        refreshHosts()
        probeAll()
    }

    func probeAll() {
        for h in hosts where !h.revoked {
            if route(h.origin) == .embeddedTailnet && ts.gate != .ready {
                status[h.id] = .offline(ts.started ? Tailnet.gateText(ts.gate) : "内置 Tailscale 未连接")
                continue
            }
            status[h.id] = .checking
            let client = api(h.origin)
            Task {
                let r = await client.probe()
                switch r {
                case .success: status[h.id] = .online
                case .failure(let f):
                    if case .refused = f { status[h.id] = .refused(failureText(h.origin, f)) } else { status[h.id] = .offline(f.message) }
                }
            }
        }
    }

    // MARK: opening hosts

    /// Opens `host`: its live page if there is one (per-host data store: still logged in), else node gate → device
    /// login → page.
    func open(_ host: PairedHost) {
        notice = nil
        if host.revoked { dialog = .revoked(host, HostFailure.deviceInvalid.message); return }
        webHostId = host.id
        webError = nil; webBanner = nil; webGate = nil
        showingWeb = true
        let r = route(host.origin)
        if let p = web.page(for: host.id), p.route == r {
            web.touch(host.id)
            webBusy = nil
            run(reconnect.handle(.hostShown(r), now: nowMs()))
            return
        }
        webBusy = "正在登录…"
        Task {
            if r == .embeddedTailnet {
                webBusy = "正在连接 Tailscale…"
                let g = await node.awaitReady()
                guard g == .ready else { return needsTs(g) { [weak self] in self?.open(host) } }
                webBusy = "正在登录…"
            }
            switch await auth.login(host.id) {
            case .ok(let h): await show(h, route: r)
            case .revoked(let h, let m): revoked(h, m)
            case .failed(let f):
                webBusy = nil
                if case .unavailable = f {
                    // AND4: a restarting host is retried automatically.
                    webError = f.message
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    if webHostId == host.id && showingWeb && webError == f.message { open(host) }
                } else {
                    webError = failureText(host.origin, f)
                }
            }
        }
    }

    private func needsTs(_ g: Tailnet.Gate, then: @escaping () -> Void) {
        webBusy = nil
        webGate = g
        afterTsReady = then
    }

    private func show(_ host: PairedHost, route r: Route) async {
        auth.opened(host.id)
        refreshHosts()
        let proxy = r == .embeddedTailnet ? await node.proxy() : nil
        let page = web.make(host: host, route: r, proxy: proxy, events: self)
        webBusy = nil; webError = nil; webGate = nil
        run(reconnect.handle(.hostShown(r), now: nowMs()))
        page.load()
    }

    func retryWeb() {
        guard let id = webHostId, let h = hostStore.get(id) else { return }
        webGate = nil
        if web.page(for: id) != nil, webError == nil {
            run(reconnect.handle(.retryTapped, now: nowMs()))
        } else {
            web.drop(id)
            open(h)
        }
    }

    func revoked(_ host: PairedHost, _ message: String) {
        web.drop(host.id)
        refreshHosts()
        webBusy = nil; webError = nil
        showingWeb = false
        run(reconnect.handle(.hostHidden, now: nowMs()))
        dialog = .revoked(host, message)
    }

    // MARK: WebHostEvents

    func reauth(hostId: String) async -> Bool {
        switch await auth.login(hostId) {
        case .ok: return true
        case .revoked(let h, let m): revoked(h, m); return false
        case .failed(let f):
            if case .unreachable = f { webBanner = "离线：" + f.message } else { webBanner = f.message }
            return false
        }
    }

    func theme(_ value: String) { themeSource = value }

    func mainFrameFailed(hostId: String, status: Int?, message: String) {
        guard hostId == webHostId else { return }
        let origin = hostStore.get(hostId)?.origin ?? ""
        let text = status == 403 && route(origin) == .embeddedTailnet ? Tailnet.d2Hint(hostSays: message, loginName: ts.loginName) : message
        run(reconnect.handle(.mainFrameFailed(status: status, error: text), now: nowMs()))
    }

    func pageLoaded(hostId: String) {
        guard hostId == webHostId else { return }
        run(reconnect.handle(.pageLoaded, now: nowMs()))
    }

    func pageReady(hostId: String, bridgeSeen: Bool) {
        if hostId == webHostId, !bridgeSeen, webError == nil { webBanner = Bridge.pageTooOld }
    }

    func backToList() { showHosts() }

    // MARK: the page's host switcher (owner 12-05 「乙」)

    private var hostsProbedAt = Date.distantPast

    func listHosts() -> [[String: Any]] {
        refreshHosts()
        let looks = status.mapValues { s -> HostSwitch.Look in
            switch s {
            case .checking: return .checking
            case .online: return .online
            case .offline(let why): return .offline(why)
            case .refused(let why): return .refused(why)
            }
        }
        let rows = HostSwitch.list(hosts, looks: looks, current: webHostId)
        // The answer is what the host list knew; a look at every host (at most every 30 s) freshens the next one.
        if Date().timeIntervalSince(hostsProbedAt) > 30 { hostsProbedAt = Date(); probeAll() }
        return rows
    }

    /// A device login first (per-host data store: a host whose page is still kept needs none); only a host that let
    /// this phone in replaces the page. A failure leaves the page as it is and says why.
    func switchHost(_ id: String) async -> [String: Any] {
        switch HostSwitch.plan(id: id, hosts: hostStore.all(), current: webHostId) {
        case .current: return ["ok": true]
        case .refuse(let code, let message): return HostSwitch.failure(code, message)
        case .login(let host):
            let r = route(host.origin)
            if let p = web.page(for: host.id), p.route == r { open(host); return ["ok": true] }
            if r == .embeddedTailnet {
                let g = await node.awaitReady()
                guard g == .ready else { return HostSwitch.failure("tailscale", Tailnet.gateText(g)) }
            }
            switch await auth.login(host.id) {
            case .ok(let h):
                webHostId = h.id
                webError = nil; webBanner = nil; webGate = nil
                showingWeb = true
                await show(h, route: r)
                return ["ok": true]
            case .revoked(_, let m):
                refreshHosts()
                return HostSwitch.failure("revoked", m)
            case .failed(let f):
                let why = failureText(host.origin, f)
                // What the login met is the host list's newest look at that host too.
                if case .refused = f { status[host.id] = .refused(why) } else { status[host.id] = .offline(why) }
                return HostSwitch.failure(HostSwitch.code(f), why)
            }
        }
    }

    func openHostList() { showHosts() }

    func openExternal(_ url: URL) { UIApplication.shared.open(url) }

    func renderGoneTooOften(hostId: String) {
        guard hostId == webHostId else { return }
        webError = "页面多次崩溃，已停止自动重新加载。"
    }

    // MARK: reconnect machine

    func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    func feed(_ e: ReconnectMachine.Event) { run(reconnect.handle(e, now: nowMs())) }

    func run(_ effects: [ReconnectMachine.Effect]) {
        for e in effects {
            switch e {
            case .startNode:
                Task {
                    let g = await node.awaitReady()
                    feed(.nodeGate(g))
                }
            case .networkChanged(let iface):
                let raw = node.raw
                Task.detached { raw.networkChanged(iface) }
            case .probe(let gen, let timeout):
                guard let origin = webHostId.flatMap({ hostStore.get($0)?.origin }) else { continue }
                let n = node
                Task {
                    let r = await Task.detached { n.probe(origin, timeoutMs: timeout) }.value
                    feed(.probeDone(gen: gen, ok: r.ok, ms: r.ms, error: r.error))
                }
            case .closeTunnels(let why):
                let raw = node.raw
                Task.detached { _ = raw.closeProxyTunnels(why) }
            case .schedule(let gen, let timer, let ms):
                Task {
                    try? await Task.sleep(nanoseconds: UInt64(ms) * 1_000_000)
                    feed(.timer(gen: gen, timer))
                }
            case .bar(let b):
                bar = b
            case .reload:
                activePage?.reload()
            case .askUser(let g):
                webGate = g
                afterTsReady = { [weak self] in self?.feed(.nodeGate(.ready)) }
            }
        }
    }

    // MARK: lifecycle (plan-ios I7, AND4 rule 2)

    func scenePhase(_ phase: ScenePhase) {
        switch phase {
        case .background: enteredBackground()
        case .active: becameActive()
        default: break
        }
    }

    private func enteredBackground() {
        backgroundAt = Date()
        guard ts.started else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "polyforge-node") { [weak self] in
            self?.closeNodeForBackground(reason: "background task expired")
        }
        let remaining = UIApplication.shared.backgroundTimeRemaining
        let delay = BackgroundPolicy.closeDelay(graceSec: settings.backgroundGraceSec, remaining: remaining)
        lastCycle = ["grantedSec": remaining.isFinite ? Int(remaining) : -1, "closeAfterSec": Int(delay)]
        let work = DispatchWorkItem { [weak self] in self?.closeNodeForBackground(reason: "grace over") }
        closeWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func closeNodeForBackground(reason: String) {
        closeWork?.cancel(); closeWork = nil
        if ts.started {
            closedByBackground = true
            nodeLog.add("background: closing node (\(reason))")
            let n = node
            let task = backgroundTask
            Task {
                await n.stop()
                if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
            }
        } else if backgroundTask != .invalid {
            UIApplication.shared.endBackgroundTask(backgroundTask)
        }
        backgroundTask = .invalid
    }

    private func becameActive() {
        closeWork?.cancel(); closeWork = nil
        if backgroundTask != .invalid { UIApplication.shared.endBackgroundTask(backgroundTask); backgroundTask = .invalid }
        if let at = backgroundAt {
            lastCycle["backgroundSec"] = Int(Date().timeIntervalSince(at))
            lastCycle["nodeClosed"] = closedByBackground
        }
        backgroundAt = nil
        let closed = closedByBackground
        closedByBackground = false
        if showingWeb { feed(.foreground(nodeWasClosed: closed)) } else if closed { Task { await node.start() } }
        if !showingWeb { probeAll() }
    }

    // MARK: embedded Tailscale

    func tsChanged() {
        Task {
            let st = await node.node
            let g = await node.gate()
            let stored = tsState.storedKeys
            ts = TsView(mode: settings.tsMode, started: st.started, gate: g, loginName: st.loginName, tailnet: st.info["tailnet"],
                        dnsName: st.info["dnsName"], expiry: Tailnet.expiry(nowMs: nowMs(), keyExpiry: st.info["keyExpiry"]),
                        nodeName: Tailnet.nodeName(settings.tsNodeName, model: AppInfo.model), control: settings.tsControl,
                        loggedIn: stored > 0 || st.loginName != nil)
            if g == .ready {
                login.finish()
                if let next = afterTsReady { afterTsReady = nil; webGate = nil; pairGate = nil; next() }
                if !showingWeb { probeAll() }
            } else if webGate != nil, g != .starting {
                webGate = g
            } else if pairGate != nil, g != .starting {
                pairGate = g
            }
            if case .needsUser = reconnect.phase { feed(.nodeGate(g)) }
        }
    }

    /// 「登录 Tailscale」: the login link in ASWebAuthenticationSession; closed again when the node runs.
    func tsLogin() {
        Task {
            await node.start()
            var url = await node.node.authURL
            if url.isEmpty {
                try? await node.requestLogin()
                for _ in 0..<100 where url.isEmpty {
                    try? await Task.sleep(nanoseconds: 150_000_000)
                    url = await node.node.authURL
                    if await node.gate() == .ready { break }
                }
            }
            guard !url.isEmpty, let u = URL(string: url) else {
                if await node.gate() == .ready { tsChanged() } else { notice = "暂时拿不到 Tailscale 登录链接，请检查网络后重试。" }
                return
            }
            login.start(u)
        }
    }

    func tsAdmin() { if let u = URL(string: Tailnet.adminURL(control: settings.tsControl)) { UIApplication.shared.open(u) } }

    func tsLogoutConfirmed() {
        Task {
            do { try await node.logout(); notice = "已退出 Tailscale 登录。" } catch {
                notice = "退出登录时连不上 Tailscale（\(error.localizedDescription)），本机登录信息已保留，请稍后再试。"
            }
            web.pages.filter { $0.route == .embeddedTailnet }.forEach { web.drop($0.host.id) }
            tsChanged()
        }
    }

    func setTsMode(_ mode: TsMode) {
        guard mode != settings.tsMode else { return }
        settings.tsMode = mode
        web.dropAll() // every page is rebuilt with the new route (proxy or not)
        Task {
            if mode == .phoneApp { await node.stop() } else if hosts.contains(where: { Origins.isTailnet($0.origin, suffix: settings.tsSuffix) }) { await node.start() }
            refreshHosts()
            tsChanged()
        }
    }

    func setNodeName(_ name: String) { settings.tsNodeName = name; tsChanged() }

    func setControl(_ url: String) {
        let u = url.trimmingCharacters(in: .whitespaces)
        if !u.isEmpty && Origins.origin(u) == nil { notice = "控制服务器地址无效。"; return }
        guard u != settings.tsControl else { return }
        web.dropAll()
        let state = tsState
        Task { await node.changeControl(u) { state.forget() }; tsChanged() }
    }

    // MARK: pairing

    /// A scanned QR code (camera or image).
    func scanned(_ text: String) {
        switch ScannedCode.classify(text) {
        case .pairing(let l): pairError = nil; scanHint = nil; sheet = .confirm(l)
        case .hostAddress(let o): scanHint = (ScannedCode.hostAddressHint, o)
        case .brokenPairing: scanHint = (ScannedCode.brokenPairingHint, nil)
        case .other: scanHint = (ScannedCode.otherHint, nil)
        }
    }

    func confirmPair(_ link: Origins.PairingLink) {
        pairBusy = true; pairError = nil
        Task {
            guard await readyForPairing(link.origin, again: { [weak self] in self?.confirmPair(link) }) else { return }
            let r = await auth.pair(link)
            await node.setOrigins(hostStore.all().filter { !$0.revoked }.map(\.origin))
            pairBusy = false
            switch r {
            case .ok(let h, _): paired(h)
            case .failed(let f): pairError = failureText(link.origin, f)
            }
        }
    }

    /// A tailnet origin in the 「内置」 mode: the node must run (and allow the origin) before the claim goes out.
    private func readyForPairing(_ origin: String, again: @escaping () -> Void) async -> Bool {
        await node.setOrigins(hostStore.all().filter { !$0.revoked }.map(\.origin), pairing: origin)
        guard route(origin) == .embeddedTailnet else { return true }
        let g = await node.awaitReady()
        if g == .ready { return true }
        pairBusy = false
        pairGate = g
        afterTsReady = again
        return false
    }

    private func paired(_ h: PairedHost) {
        sheet = nil
        notice = "已添加 \(h.name)。"
        refreshHosts()
        web.drop(h.id)
        open(h)
    }

    func submitManual(address: String, key: String) {
        guard let origin = Origins.manualOrigin(address) else { pairError = "地址无效：请输入主机地址，例如 192.168.1.5:30080 或 https://名称.ts.net。"; return }
        guard !key.isEmpty else { pairError = "请输入主机密钥。"; return }
        if cleartext(origin) { dialog = .cleartext(origin: origin, key: key); return }
        pairWithKey(origin, key)
    }

    func cleartextAccepted(origin: String, key: String) { pairWithKey(origin, key) }

    private func pairWithKey(_ origin: String, _ key: String) {
        pairBusy = true; pairError = nil
        Task {
            guard await readyForPairing(origin, again: { [weak self] in self?.pairWithKey(origin, key) }) else { return }
            let r = await auth.pairWithKey(origin: origin, key: key)
            pairBusy = false
            switch r {
            case .ok(let h, _): paired(h)
            case .failed(let f): pairError = failureText(origin, f)
            }
        }
    }

    func remove(_ host: PairedHost) {
        Task {
            let told = await auth.remove(host.id)
            web.drop(host.id)
            refreshHosts()
            notice = told ? "已移除 \(host.name)，主机的设备列表里也已删除这台 iPhone。" : "已在本机移除 \(host.name)（连不上主机，主机的设备列表里可能还留着这台 iPhone，可在电脑上移除）。"
        }
    }

    // MARK: diagnostics

    func diagnosticsJSON() async -> String {
        let raw = node.raw
        let st = await node.node
        var d: [String: Any] = [
            "schema": Diagnostics.schema,
            "app": AppInfo.fullVersion,
            "bundleId": AppInfo.bundleId,
            "device": "\(AppInfo.model) \(AppInfo.system)",
            "mode": settings.tsMode.rawValue,
            "control": settings.tsControl.isEmpty ? "tailscale" : "custom",
            "nodeState": st.state,
            "node": Diagnostics.parseJSON(raw.nodeJSON()),
            "status": Diagnostics.parseJSON(raw.statusJSON()),
            "proxyEvents": Diagnostics.parseJSON(raw.proxyEventsJSON()),
            "reconnect": reconnect.history.map { ["at": $0.atMs, "trigger": $0.trigger, "outcome": $0.outcome] },
            "lastBackgroundCycle": lastCycle,
            "hosts": hosts.map { ["route": route($0.origin) == .embeddedTailnet ? "tailnet" : "direct", "cleartext": cleartext($0.origin), "revoked": $0.revoked] },
            "log": nodeLog.all(),
        ]
        if let p = network.current { d["network"] = ["satisfied": p.satisfied, "primary": p.primary ?? "", "type": p.primaryType ?? ""] }
        if let page = activePage { d["nav"] = page.navLog.all(); d["bridgeSeen"] = page.bridgeSeen }
        return Diagnostics.json(d)
    }

    func copyDiagnostics() {
        Task {
            UIPasteboard.general.string = await diagnosticsJSON()
            notice = "诊断信息已复制（不含凭据、Cookie 和登录链接）。"
        }
    }
}

/// The Tailscale login page in ASWebAuthenticationSession (plan-ios §2.3.4). Tailscale has no callback URL: the session
/// is cancelled by the app when the node reaches Running.
@MainActor
final class TailscaleLogin: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

    func start(_ url: URL) {
        session?.cancel()
        let s = ASWebAuthenticationSession(url: url, callbackURLScheme: "polyforge-ts-never") { [weak self] _, _ in self?.session = nil }
        s.presentationContextProvider = self
        s.prefersEphemeralWebBrowserSession = false
        session = s
        s.start()
    }

    func finish() { session?.cancel(); session = nil }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first ?? ASPresentationAnchor()
    }
}
