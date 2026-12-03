import Foundation

/// 「Tailscale 连接方式」 (plan-ios I3/I18): the embedded node (default) or the Tailscale app on the iPhone (fallback).
public enum TsMode: String, Sendable, CaseIterable {
    case embedded
    case phoneApp = "phone-app"

    public var title: String {
        switch self {
        case .embedded: return "内置（推荐）"
        case .phoneApp: return "使用 iPhone 上的 Tailscale App"
        }
    }
}

/// How the shell reaches one host (plan-ios §2.3.3, §2.6).
public enum Route: Equatable, Sendable {
    /// Tailnet host in the 「内置」 mode: WKWebView through the host's data store's HTTP CONNECT proxy, native requests
    /// through tsbridge `Fetch` (the node).
    case embeddedTailnet
    /// Everything else (direct hosts; tailnet hosts in the fallback mode, carried by the Tailscale app's VPN): no
    /// proxy, native requests through tsbridge `FetchDirect` (Go sockets on the system network).
    case direct
}

/// Pure rules of the embedded Tailscale node (port of Tailnet.kt; tests in TailnetTests).
public enum Tailnet {
    public static let adminDefault = "https://login.tailscale.com/admin/machines"
    /// Warn this long before the node key expires.
    public static let expiryWarnMs: Int64 = 7 * 24 * 3600 * 1000

    public static func route(mode: TsMode, origin: String, suffix: String?) -> Route {
        mode == .embedded && Origins.isTailnet(origin, suffix: suffix) ? .embeddedTailnet : .direct
    }

    /// The proxy's host:port allowlist (tsbridge SetTargets) and the direct allowlist (SetDirectTargets): each origin
    /// goes to exactly one, by its route. Sorted, no duplicates.
    public static func allowlists(mode: TsMode, origins: [String], suffix: String?) -> (tailnet: String, direct: String) {
        var ts = Set<String>(), direct = Set<String>()
        for o in origins {
            guard let t = Origins.target(o) else { continue }
            if route(mode: mode, origin: o, suffix: suffix) == .embeddedTailnet { ts.insert(t.hostPort) } else { direct.insert(t.hostPort) }
        }
        return (ts.sorted().joined(separator: ","), direct.sorted().joined(separator: ","))
    }

    /// `127.0.0.1:<port>` → (host, port) for `ProxyConfiguration(httpCONNECTProxy:)`.
    public static func proxyEndpoint(_ addr: String) -> (host: String, port: UInt16)? {
        guard let colon = addr.lastIndex(of: ":"), let p = UInt16(addr[addr.index(after: colon)...]), p > 0 else { return nil }
        let host = String(addr[..<colon])
        guard host == "127.0.0.1" else { return nil } // the bridge only listens on loopback
        return (host, p)
    }

    public static func adminURL(control: String) -> String {
        let c = control.trimmingCharacters(in: .whitespaces)
        if c.isEmpty { return adminDefault }
        return (c.hasSuffix("/") ? String(c.dropLast()) : c) + "/admin"
    }

    public enum Expiry: Equatable, Sendable { case none, soon(days: Int), expired }

    /// `keyExpiry`: RFC 3339 from tsbridge's nodeInfo ("" = the key does not expire).
    public static func expiry(nowMs: Int64, keyExpiry: String?) -> Expiry {
        guard let k = keyExpiry, !k.isEmpty, let at = parseRFC3339(k) else { return .none }
        let left = Int64(at.timeIntervalSince1970 * 1000) - nowMs
        if left <= 0 { return .expired }
        if left <= expiryWarnMs { return .soon(days: Int((left + 86_399_999) / 86_400_000)) }
        return .none
    }

    static func parseRFC3339(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: s)
    }

    public static func expiryText(_ e: Expiry) -> String? {
        switch e {
        case .none: return nil
        case .soon(let d): return "内置 Tailscale 的登录将在 \(d) 天后到期。到期后需要重新登录；也可以在 Tailscale 管理台给这台 iPhone 关闭密钥到期。"
        case .expired: return "内置 Tailscale 的登录已到期，请重新登录 Tailscale。"
        }
    }

    /// What the node's state means before a tailnet host can be opened.
    public enum Gate: Equatable, Sendable {
        case ready
        case starting
        /// `url`: the login link ("" = not there yet: ask for one).
        case needsLogin(url: String, expired: Bool)
        case needsApproval(adminURL: String)
        case failed(String)
    }

    public static func gate(started: Bool, state: String, authURL: String, keyExpired: Bool, startError: String?, control: String) -> Gate {
        if let e = startError, !started {
            return .failed("内置 Tailscale 启动失败（\(e)）。可以在「设置 → Tailscale 连接方式」改用 iPhone 上的 Tailscale App。")
        }
        switch state {
        case "Running": return .ready
        case "NeedsLogin": return .needsLogin(url: authURL, expired: keyExpired)
        case "NeedsMachineAuth": return .needsApproval(adminURL: adminURL(control: control))
        default: return .starting
        }
    }

    public static func gateText(_ g: Gate) -> String {
        switch g {
        case .ready: return "已连接"
        case .starting: return "正在连接 Tailscale…"
        case .needsLogin(_, let expired): return expired ? "内置 Tailscale 的登录已到期，请重新登录。" : "需要登录 Tailscale：请用与主机相同的 Tailscale 账号登录。"
        case .needsApproval: return "等待管理员批准：这个 tailnet 开启了设备审批，请在 Tailscale 管理台批准这台 iPhone。"
        case .failed(let m): return m
        }
    }

    /// D2: a tailnet host answers 403 when the phone's Tailscale account is not the host's.
    public static func d2Hint(hostSays: String, loginName: String?) -> String {
        let who = (loginName ?? "").isEmpty ? "" : "App 内置 Tailscale 当前登录的账号是 \(loginName!)。"
        let base = hostSays.isEmpty ? "主机拒绝了这台 iPhone 的 Tailscale 账号。" : hostSays
        return "\(base)\n\n\(who)请在「设置 → Tailscale」退出登录，再用与主机相同的 Tailscale 账号登录；或在主机「设置 → 常规 → 对外访问」放宽为 tailnet 所有成员。"
    }

    /// Node name: lowercase letters, digits, hyphens, ≤ 63; default `polyforge-iphone` (iOS 16+ does not give apps the
    /// user's device name, plan-ios §2.3.4).
    public static func nodeName(_ input: String?, model: String?) -> String {
        func clean(_ s: String) -> String {
            var out = ""
            var dash = false
            for ch in s.lowercased() {
                if ch.isASCII && (ch.isLetter || ch.isNumber) { out.append(ch); dash = false } else if !dash { out.append("-"); dash = true }
            }
            var t = out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
            t = String(t.prefix(63))
            while t.hasSuffix("-") { t.removeLast() }
            return t
        }
        let typed = clean(input ?? "")
        if !typed.isEmpty { return typed }
        let d = clean("polyforge-" + (model ?? "iphone"))
        return d.isEmpty ? "polyforge-iphone" : d
    }
}

/// A string key-value store (UserDefaults on the phone, a dictionary in tests).
public protocol KeyValueStore: AnyObject, Sendable {
    func string(_ key: String) -> String?
    func set(_ key: String, _ value: String?)
}

public final class MemoryKeyValueStore: KeyValueStore, @unchecked Sendable {
    private let lock = NSLock()
    private var d: [String: String] = [:]
    public init(_ d: [String: String] = [:]) { self.d = d }
    public func string(_ key: String) -> String? { lock.lock(); defer { lock.unlock() }; return d[key] }
    public func set(_ key: String, _ value: String?) { lock.lock(); d[key] = value; lock.unlock() }
}

/// The app's settings (no secret).
public final class AppSettings: @unchecked Sendable {
    let kv: KeyValueStore
    public init(_ kv: KeyValueStore) { self.kv = kv }

    /// 「Tailscale 连接方式」: 「内置」 by default; unknown stored values fall back to it.
    public var tsMode: TsMode {
        get { kv.string("tailscaleMode").flatMap(TsMode.init(rawValue:)) ?? .embedded }
        set { kv.set("tailscaleMode", newValue.rawValue) }
    }

    /// 高级: a custom control server (Headscale, tests); "" = Tailscale's.
    public var tsControl: String {
        get { kv.string("tsControl") ?? "" }
        set { kv.set("tsControl", newValue.trimmingCharacters(in: .whitespaces)) }
    }

    /// The node name typed before the first login ("" = Tailnet.nodeName default).
    public var tsNodeName: String {
        get { kv.string("tsNodeName") ?? "" }
        set { kv.set("tsNodeName", newValue.trimmingCharacters(in: .whitespaces)) }
    }

    /// The logged-in tailnet's MagicDNS suffix, learned from the node.
    public var tsSuffix: String? {
        get { kv.string("tsSuffix").flatMap { $0.isEmpty ? nil : $0 } }
        set { kv.set("tsSuffix", newValue) }
    }

    /// The device name for claims ("" = the model, DeviceName.clean).
    public var deviceName: String {
        get { kv.string("deviceName") ?? "" }
        set { kv.set("deviceName", newValue) }
    }

    /// 「后台保持连接」: how long the node may keep running after the app leaves the foreground (AND4: default 10 min,
    /// adjustable). iOS itself suspends the app after its background task time (usually ~30 s), so the effective
    /// time is BackgroundPolicy.closeDelay.
    public static let backgroundGraceChoices = [0, 30, 120, 600]
    public var backgroundGraceSec: Int {
        get { kv.string("backgroundGraceSec").flatMap(Int.init).flatMap { AppSettings.backgroundGraceChoices.contains($0) ? $0 : nil } ?? 600 }
        set { kv.set("backgroundGraceSec", String(AppSettings.backgroundGraceChoices.contains(newValue) ? newValue : 600)) }
    }

    /// S0 self-check targets (设置 → 自检): a tailnet https URL and an optional direct URL.
    public var selfCheckTailnetURL: String {
        get { kv.string("s0Tailnet") ?? "" }
        set { kv.set("s0Tailnet", newValue.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
    public var selfCheckDirectURL: String {
        get { kv.string("s0Direct") ?? "" }
        set { kv.set("s0Direct", newValue.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
}

/// Foreground-only node with a background grace (plan-ios I7, AND4 rule 2).
public enum BackgroundPolicy {
    /// Seconds after entering the background at which the node closes: the user's grace, but always before iOS ends
    /// the background task (`remaining` = UIApplication.backgroundTimeRemaining; a Go runtime frozen mid-connection
    /// comes back with dead sockets, so the node closes cleanly first). 5 s margin.
    public static func closeDelay(graceSec: Int, remaining: TimeInterval) -> TimeInterval {
        let r = remaining.isFinite ? max(0, remaining - 5) : TimeInterval(graceSec)
        return max(0, min(TimeInterval(graceSec), r))
    }

    public static func graceTitle(_ s: Int) -> String {
        switch s {
        case 0: return "立即断开"
        case 30: return "30 秒"
        case 120: return "2 分钟"
        default: return "10 分钟"
        }
    }

    public static let note = "iOS 通常只允许 App 在后台继续运行约 30 秒，之后会暂停 App；所以实际保持时间不超过系统允许的时间。回到前台时会自动恢复连接。"
}
