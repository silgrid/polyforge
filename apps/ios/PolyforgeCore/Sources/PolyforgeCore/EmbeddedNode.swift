import Foundation

/// The tsbridge Go package as the Swift side uses it (gomobile: `Tsbridge.xcframework`, App/GoBridge.swift; a fake in
/// tests). The same Go code as the Android app (V/android/tsbridge). Calls block; callers stay off the main thread.
public protocol NodeBridge: AnyObject, Sendable {
    /// tsbridge.Start(dir, hostname, controlURL, "", host): starts the node (state through `onState`).
    func start(dir: String, hostname: String, controlURL: String) throws
    func close() throws
    func login() throws
    func logout() throws
    /// "127.0.0.1:<port>" ("" before the first start).
    func proxyAddr() -> String
    func proxyCredential() -> (user: String, password: String)
    func setTargets(_ csv: String)
    /// FetchDirect's allowlist (fetch_direct.go, iOS only).
    func setDirectTargets(_ csv: String)
    func fetch(_ method: String, _ url: String, _ headersJSON: String, _ body: Data?, _ timeoutMs: Int64) -> String
    func fetchDirect(_ method: String, _ url: String, _ headersJSON: String, _ body: Data?, _ timeoutMs: Int64) -> String
    func probeTarget(_ hostPort: String, _ timeoutMs: Int64) -> String
    func closeProxyTunnels(_ why: String) -> Int64
    func networkChanged(_ iface: String)
    func nodeJSON() -> String
    func statusJSON() -> String
    func proxyEventsJSON() -> String
}

/// The node's last OnState (tsbridge Host.OnState) and start outcome.
public struct NodeState: Equatable, Sendable {
    public var started = false
    public var state = "NoState"
    public var authURL = ""
    public var info: [String: String] = [:]
    public var keyExpired = false
    public var startError: String?
    public init() {}

    public var loginName: String? { info["loginName"].flatMap { $0.isEmpty ? nil : $0 } }

    /// OnState's infoJSON (tsbridge nodeInfo): string fields kept, `keyExpired` read.
    public mutating func apply(state s: String, authURL u: String, infoJSON: String) {
        state = s
        authURL = u
        if let o = (try? JSONSerialization.jsonObject(with: Data(infoJSON.utf8))) as? [String: Any] {
            info = o.compactMapValues { $0 as? String }
            keyExpired = (o["keyExpired"] as? Bool) ?? false
        }
    }
}

/// The embedded Tailscale node in the shell (plan-ios §2.3, S7; port of the Android EmbeddedTs without the WebView
/// parts): started on demand in the 「内置」 mode, foreground only, both allowlists kept in step with the host list, the
/// transport for each host, gates and probes for the screens and the reconnect machine.
public actor EmbeddedNode {
    let bridge: NodeBridge
    let settings: AppSettings
    let dir: String
    let model: String
    let sleep: @Sendable (UInt64) async -> Void
    public private(set) var node = NodeState()
    var origins: [String] = []
    /// An origin being paired (not in the host list yet): allowed meanwhile.
    var pairing: String?
    /// Called (on the actor) after every state change; the app hops to the main actor.
    var listener: (@Sendable (NodeState) -> Void)?

    public init(bridge: NodeBridge, settings: AppSettings, dir: String, model: String,
                sleep: @escaping @Sendable (UInt64) async -> Void = { try? await Task.sleep(nanoseconds: $0) }) {
        self.bridge = bridge; self.settings = settings; self.dir = dir; self.model = model; self.sleep = sleep
    }

    public func setListener(_ l: (@Sendable (NodeState) -> Void)?) { listener = l }

    public var mode: TsMode { settings.tsMode }
    public var suffix: String? { settings.tsSuffix }

    public func route(_ origin: String) -> Route { Tailnet.route(mode: mode, origin: origin, suffix: suffix) }

    public func gate() -> Tailnet.Gate {
        Tailnet.gate(started: node.started, state: node.state, authURL: node.authURL, keyExpired: node.keyExpired,
                     startError: node.startError, control: settings.tsControl)
    }

    public func nodeName() -> String { Tailnet.nodeName(settings.tsNodeName, model: model) }

    /// From tsbridge Host.OnState (any thread → this actor). Learns the tailnet's MagicDNS suffix.
    public func onState(state: String, authURL: String, infoJSON: String) {
        node.apply(state: state, authURL: authURL, infoJSON: infoJSON)
        if let s = node.info["magicDNSSuffix"]?.trimmingCharacters(in: CharacterSet(charactersIn: ".")), !s.isEmpty, s != settings.tsSuffix {
            settings.tsSuffix = s
            applyTargets()
        }
        listener?(node)
    }

    /// The host list changed (or a pairing started/ended): both allowlists follow.
    public func setOrigins(_ list: [String], pairing p: String? = nil) {
        origins = list
        pairing = p
        applyTargets()
    }

    func applyTargets() {
        let all = origins + (pairing.map { [$0] } ?? [])
        let a = Tailnet.allowlists(mode: mode, origins: all, suffix: suffix)
        bridge.setTargets(a.tailnet)
        bridge.setDirectTargets(a.direct)
    }

    /// Starts the node in the 「内置」 mode (idempotent).
    public func start() {
        guard mode == .embedded, !node.started else { return }
        do {
            try bridge.start(dir: dir, hostname: nodeName(), controlURL: settings.tsControl)
            node.started = true
            node.startError = nil
            applyTargets()
        } catch {
            node.startError = String(describing: error).prefix(120).description
        }
        listener?(node)
    }

    /// Background grace over, a mode change, or a control-server change: node closed, state kept.
    public func stop() {
        guard node.started else { return }
        try? bridge.close()
        node.started = false
        node.state = "Stopped"
        node.authURL = ""
        listener?(node)
    }

    public var started: Bool { node.started }

    /// Starts the node if needed and waits up to `timeoutMs` until it is Running, or until it needs the user.
    public func awaitReady(timeoutMs: Int = 30_000) async -> Tailnet.Gate {
        start()
        var waited = 0
        while true {
            let g = gate()
            switch g {
            case .ready, .needsApproval, .failed: return g
            case .needsLogin(let url, _): if !url.isEmpty || waited > 4_000 { return g }
            case .starting: break
            }
            if waited >= timeoutMs { return .failed("内置 Tailscale 连接超时（\(timeoutMs / 1000) 秒）。请检查网络后重试。") }
            await sleep(150_000_000)
            waited += 150
        }
    }

    /// TCP probe of the host through the node (「重连中」, AND-DIAG §4). Blocks up to `timeoutMs`: nonisolated so it
    /// never holds the actor (state updates keep flowing meanwhile).
    public nonisolated func probe(_ origin: String, timeoutMs: Int = ReconnectMachine.probeTimeoutMs) -> (ok: Bool, ms: Int, error: String?) {
        guard let t = Origins.target(origin) else { return (false, 0, "bad origin") }
        let raw = bridge.probeTarget(t.hostPort, Int64(timeoutMs))
        let o = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] ?? [:]
        return ((o["ok"] as? Bool) ?? false, (o["ms"] as? Int) ?? 0, o["err"] as? String)
    }

    /// HostAPI's transport for `origin`: the node (Fetch) for a tailnet host in the 「内置」 mode, Go's direct sockets
    /// (FetchDirect) for everything else.
    public nonisolated func transport(for route: Route) -> HTTPTransport {
        let b = bridge
        switch route {
        case .embeddedTailnet: return GoTransport { b.fetch($0, $1, $2, $3, $4) }
        case .direct: return GoTransport { b.fetchDirect($0, $1, $2, $3, $4) }
        }
    }

    /// Asks the node for a fresh login link (delivered through onState). Blocks up to 15 s in Go: not on the actor.
    public func requestLogin() async throws {
        start()
        let b = bridge
        try await Task.detached { try b.login() }.value
    }

    /// Logout at the control server (the node comes back in NeedsLogin). Blocks up to 15 s in Go: not on the actor.
    public nonisolated func logout() async throws {
        let b = bridge
        try await Task.detached { try b.logout() }.value
    }

    /// Raw bridge calls the shell makes outside the actor (network change, tunnels, diagnostics).
    public nonisolated var raw: NodeBridge { bridge }

    /// Another control server: the stored node (keys, profile) belongs to the old one. `forget` drops the Keychain
    /// state (the app's StateStore) between close and start.
    public func changeControl(_ url: String, forget: @Sendable () -> Void) {
        stop()
        settings.tsControl = url
        settings.tsSuffix = nil
        forget()
        start()
    }

    public func proxy() -> (host: String, port: UInt16, user: String, password: String)? {
        guard let ep = Tailnet.proxyEndpoint(bridge.proxyAddr()) else { return nil }
        let c = bridge.proxyCredential()
        return (ep.host, ep.port, c.user, c.password)
    }
}
