import Foundation

/// A snapshot of NWPathMonitor's current path (App/NetworkMonitor.swift fills it).
public struct NetworkPath: Equatable, Sendable {
    public var satisfied: Bool
    /// The interface the path uses first (NWPath.availableInterfaces.first), e.g. "en0", "pdp_ip0"; nil when none.
    public var primary: String?
    /// "wifi", "cellular", "wired", "loopback", "other" of the primary interface.
    public var primaryType: String?
    public init(satisfied: Bool, primary: String?, primaryType: String?) {
        self.satisfied = satisfied; self.primary = primary; self.primaryType = primaryType
    }

    /// A change that may have broken connections: the network came or went, or the primary interface changed.
    /// Anything else NWPathMonitor reports (IPv6 address rotation, a second interface appearing while Wi-Fi stays
    /// primary, cost/constrained flags) is not (AND4: the false 「重连中」 on a phone that never left the foreground).
    public func isRealChange(from old: NetworkPath?) -> Bool {
        guard let old else { return false } // the first report is the starting point, not a change
        return old.satisfied != satisfied || old.primary != primary
    }
}

/// The reconnect rules of the host page (AND4, mirrored; plan-ios §2.8):
/// 1. Reconnecting never reloads the page: a thin bar 「正在恢复连接…」 sits on top, the page keeps its state and
///    reconnects its own streams. Only a page whose main frame failed is reloaded.
/// 2. A network change only enters recovery when a probe through the node fails; changes are debounced and the
///    trigger of every recovery is recorded (diagnostics).
/// 3. A 503 from the host (restarting, updating) is retried automatically with backoff.
/// 4. After the node was closed in the background, coming back shows the bar at once, starts the node and probes.
/// Pure: `handle` returns effects for the app to run (App/HostScreen.swift); timers and probes come back as events
/// with the generation they were started with, so stale ones are ignored.
public struct ReconnectMachine: Sendable {
    public enum Trigger: String, Sendable { case foreground, network, offline, pageError = "page-error", hostRestarting = "host-503", retry }

    public enum Phase: Equatable, Sendable {
        case idle
        /// A silent probe after a network change or a short background (no bar yet).
        case verifying(Trigger)
        /// Waiting for the embedded node to be Running again.
        case waitingNode(Trigger)
        /// Bar shown, probing; `attempt` 1-based.
        case recovering(Trigger, attempt: Int)
        /// No network at all.
        case offline
        /// The host answered 503; reloading after a backoff.
        case hostRestarting(attempt: Int)
        /// Gave up; the bar offers 「重试」.
        case failed(String)
        /// The node needs the user (login, approval): the screen shows the Tailscale card.
        case needsUser
    }

    public enum Timer: String, Sendable { case debounce, retryProbe, reload }

    public enum Event: Sendable {
        /// A host page is shown (or another host): resets everything.
        case hostShown(Route)
        case hostHidden
        /// Back in the foreground; `nodeWasClosed`: the background grace closed the node.
        case foreground(nodeWasClosed: Bool)
        case path(NetworkPath)
        case nodeGate(Tailnet.Gate)
        case probeDone(gen: Int, ok: Bool, ms: Int, error: String?)
        case timer(gen: Int, Timer)
        /// The main frame failed: an HTTP status (e.g. 503) or a network error (status nil).
        case mainFrameFailed(status: Int?, error: String)
        case pageLoaded
        case retryTapped
    }

    public struct Bar: Equatable, Sendable {
        public enum Kind: Sendable { case progress, error }
        public let text: String
        public let kind: Kind
        public var retry: Bool { kind == .error }
    }

    public enum Effect: Equatable, Sendable {
        case startNode
        /// Tell the node the default route changed (tsbridge NetworkChanged).
        case networkChanged(String)
        /// TCP probe of the host through the node (tsbridge ProbeTarget, ≤ timeoutMs).
        case probe(gen: Int, timeoutMs: Int)
        /// Drop proxy tunnels bound to a dead path (tsbridge CloseProxyTunnels).
        case closeTunnels(String)
        case schedule(gen: Int, Timer, afterMs: Int)
        /// Show (nil = hide) the thin bar on top of the page.
        case bar(Bar?)
        /// Reload the page: only after its main frame failed.
        case reload
        /// The node needs the user: show its card (login, approval, failure).
        case askUser(Tailnet.Gate)
    }

    public struct Record: Equatable, Sendable {
        public let atMs: Int64
        public let trigger: String
        public let outcome: String
    }

    public static let debounceMs = 1_500
    public static let probeTimeoutMs = 10_000
    /// Pauses between failed probes while recovering; after the last one the bar offers 「重试」.
    public static let retryPausesMs = [1_000, 2_000, 4_000]
    /// Pauses before reloading after a 503 (≈ 2 min in total), then 「重试」.
    public static let restartPausesMs = [2_000, 3_000, 5_000, 10_000, 15_000, 30_000, 30_000, 30_000]

    public static let recoveringText = "正在恢复连接…"
    public static let offlineText = "网络已断开，网络恢复后会自动重连。"
    public static let restartingText = "主机暂时不可用（可能正在重启或更新），稍后自动重试…"

    public private(set) var phase: Phase = .idle
    public private(set) var route: Route?
    public private(set) var gen = 0
    public private(set) var history: [Record] = []
    var path: NetworkPath?
    var pendingPath = false
    /// Recovery started from a failed main frame: the page needs a reload once the host is reachable again.
    var reloadAfter = false

    public init() {}

    mutating func record(_ now: Int64, _ t: Trigger, _ outcome: String) {
        history.append(Record(atMs: now, trigger: t.rawValue, outcome: outcome))
        if history.count > 20 { history.removeFirst(history.count - 20) }
    }

    mutating func next() -> Int { gen += 1; return gen }

    var embedded: Bool { route == .embeddedTailnet }

    var currentTrigger: Trigger {
        switch phase {
        case .verifying(let t), .waitingNode(let t), .recovering(let t, _): return t
        case .offline: return .offline
        case .hostRestarting: return .hostRestarting
        default: return .retry
        }
    }

    mutating func startRecovery(_ t: Trigger, now: Int64, attempt: Int = 1) -> [Effect] {
        let g = next()
        phase = .recovering(t, attempt: attempt)
        var out: [Effect] = [.bar(Bar(text: ReconnectMachine.recoveringText, kind: .progress))]
        if attempt == 1 { out.insert(.closeTunnels(t.rawValue), at: 0) }
        out.append(.probe(gen: g, timeoutMs: ReconnectMachine.probeTimeoutMs))
        return out
    }

    mutating func succeed(now: Int64, detail: String) -> [Effect] {
        let t = currentTrigger
        let wasVisible: Bool
        switch phase { case .verifying: wasVisible = false; default: wasVisible = true }
        phase = .idle
        _ = next()
        var out: [Effect] = []
        if wasVisible { out.append(.bar(nil)) }
        if reloadAfter { reloadAfter = false; out.append(.reload) }
        record(now, t, wasVisible ? "recovered (\(detail))" : "probe ok, no recovery (\(detail))")
        return out
    }

    mutating func fail(now: Int64, message: String) -> [Effect] {
        record(now, currentTrigger, "failed: \(message)")
        phase = .failed(message)
        _ = next()
        return [.bar(Bar(text: message, kind: .error))]
    }

    public mutating func handle(_ e: Event, now: Int64) -> [Effect] {
        switch e {
        case .hostShown(let r):
            route = r; phase = .idle; reloadAfter = false; _ = next()
            return [.bar(nil)]

        case .hostHidden:
            route = nil; phase = .idle; reloadAfter = false; _ = next()
            return [.bar(nil)]

        case .foreground(let closed):
            guard let r = route else { return [] }
            if r == .embeddedTailnet && closed {
                record(now, .foreground, "node closed in background: restart")
                _ = next()
                phase = .waitingNode(.foreground)
                return [.bar(Bar(text: ReconnectMachine.recoveringText, kind: .progress)), .startNode]
            }
            guard r == .embeddedTailnet, phase == .idle else { return [] }
            let g = next()
            phase = .verifying(.foreground)
            return [.probe(gen: g, timeoutMs: ReconnectMachine.probeTimeoutMs)]

        case .path(let p):
            let old = path
            path = p
            guard p.isRealChange(from: old) else { return [] }
            guard route != nil else { return [] }
            // Debounce: the last change within debounceMs wins.
            pendingPath = true
            return [.schedule(gen: next(), .debounce, afterMs: ReconnectMachine.debounceMs)]

        case .timer(let g, let t):
            guard g == gen else { return [] }
            switch t {
            case .debounce:
                pendingPath = false
                guard let p = path else { return [] }
                if !p.satisfied {
                    record(now, .offline, "no network")
                    phase = .offline
                    return [.bar(Bar(text: ReconnectMachine.offlineText, kind: .progress))]
                }
                let wasOffline = phase == .offline
                var out: [Effect] = [.networkChanged(p.primary ?? "")]
                guard embedded else {
                    // Direct host: the page reconnects by itself; only the offline bar goes.
                    if wasOffline { phase = .idle; record(now, .network, "network back"); out.append(.bar(nil)) }
                    return wasOffline ? out : []
                }
                switch phase {
                case .idle, .offline, .verifying:
                    let g2 = next()
                    phase = wasOffline ? .recovering(.network, attempt: 1) : .verifying(.network)
                    if wasOffline { out.append(.bar(Bar(text: ReconnectMachine.recoveringText, kind: .progress))) }
                    out.append(.probe(gen: g2, timeoutMs: ReconnectMachine.probeTimeoutMs))
                    return out
                default:
                    return out // already recovering / waiting: the running flow continues
                }
            case .retryProbe:
                guard case .recovering(let tr, let a) = phase else { return [] }
                return startRecovery(tr, now: now, attempt: a)
            case .reload:
                guard case .hostRestarting = phase else { return [] }
                return [.reload]
            }

        case .nodeGate(let gate):
            let tr: Trigger
            switch phase {
            case .waitingNode(let x): tr = x
            case .needsUser: tr = .retry
            default: return []
            }
            switch gate {
            case .ready:
                let g = next()
                phase = .recovering(tr, attempt: 1)
                return [.bar(Bar(text: ReconnectMachine.recoveringText, kind: .progress)), .probe(gen: g, timeoutMs: ReconnectMachine.probeTimeoutMs)]
            case .starting:
                return []
            case .needsLogin, .needsApproval, .failed:
                if case .needsUser = phase { return [.askUser(gate)] }
                record(now, tr, "node needs the user")
                phase = .needsUser
                _ = next()
                return [.bar(nil), .askUser(gate)]
            }

        case .probeDone(let g, let ok, let ms, let err):
            guard g == gen else { return [] }
            switch phase {
            case .verifying(let t):
                if ok { return succeed(now: now, detail: "\(ms) ms") }
                return startRecovery(t, now: now)
            case .recovering(let t, let a):
                if ok { return succeed(now: now, detail: "attempt \(a), \(ms) ms") }
                if a <= ReconnectMachine.retryPausesMs.count {
                    phase = .recovering(t, attempt: a + 1)
                    return [.schedule(gen: next(), .retryProbe, afterMs: ReconnectMachine.retryPausesMs[a - 1])]
                }
                return fail(now: now, message: "连不上主机：经内置 Tailscale 探测失败（\(String((err ?? "无应答").prefix(80)))）。")
            default:
                return []
            }

        case .mainFrameFailed(let status, let error):
            guard route != nil else { return [] }
            if status == 503 {
                let a: Int
                if case .hostRestarting(let n) = phase { a = n + 1 } else { a = 1 }
                if a > ReconnectMachine.restartPausesMs.count {
                    return fail(now: now, message: "主机一直不可用（HTTP 503）。请确认主机已启动后点「重试」。")
                }
                if a == 1 { record(now, .hostRestarting, "503: retrying") }
                phase = .hostRestarting(attempt: a)
                return [.bar(Bar(text: ReconnectMachine.restartingText, kind: .progress)),
                        .schedule(gen: next(), .reload, afterMs: ReconnectMachine.restartPausesMs[a - 1])]
            }
            if case .needsUser = phase { return [] }
            if embedded {
                switch phase {
                case .recovering, .waitingNode: reloadAfter = true; return []
                default:
                    reloadAfter = true
                    record(now, .pageError, "main frame failed: \(String(error.prefix(80)))")
                    return startRecovery(.pageError, now: now)
                }
            }
            return fail(now: now, message: error)

        case .pageLoaded:
            switch phase {
            case .hostRestarting, .failed:
                record(now, currentTrigger, "page loaded")
                phase = .idle; _ = next()
                return [.bar(nil)]
            default:
                return []
            }

        case .retryTapped:
            guard route != nil else { return [] }
            switch phase {
            case .failed, .hostRestarting, .idle:
                if embedded {
                    reloadAfter = true
                    record(now, .retry, "user retry")
                    return startRecovery(.retry, now: now)
                }
                phase = .idle; _ = next()
                return [.bar(nil), .reload]
            default:
                return []
            }
        }
    }
}
