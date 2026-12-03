import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// 「复制诊断」 and the S0 self-check (plan-ios §8.2): JSON without credentials, cookies, tickets or login links.
public enum Diagnostics {
    public static let schema = "pf-ios-diag/1"
    public static let selfCheckSchema = "pf-ios-s0-selfcheck/1"

    /// Removes anything secret-looking from a string bound for the clipboard: pairing fragments, cookie values,
    /// Tailscale login links, 43-character base64url secrets, Basic/Bearer credentials.
    public static func scrub(_ s: String) -> String {
        var out = s
        let rules: [(String, String)] = [
            (#"#v1\.[A-Za-z0-9_-]+"#, "#v1.…"),
            (#"pi_web_session=[^;\s"]*"#, "pi_web_session=…"),
            (#"https?://[^\s"]*/a/[A-Za-z0-9]+"#, "<login link>"),
            (#"(?i)(basic|bearer)\s+[A-Za-z0-9+/=._-]+"#, "$1 …"),
            (#"(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])"#, "…"),
        ]
        for (p, r) in rules {
            guard let re = try? NSRegularExpression(pattern: p) else { continue }
            out = re.stringByReplacingMatches(in: out, range: NSRange(out.startIndex..., in: out), withTemplate: r)
        }
        return out
    }

    /// Scrubs every string in a JSON-like value.
    public static func scrubValue(_ v: Any) -> Any {
        switch v {
        case let s as String: return scrub(s)
        case let a as [Any]: return a.map(scrubValue)
        case let d as [String: Any]: return d.mapValues(scrubValue)
        default: return v
        }
    }

    public static func json(_ v: [String: Any]) -> String {
        let clean = scrubValue(v)
        guard JSONSerialization.isValidJSONObject(clean),
              let d = try? JSONSerialization.data(withJSONObject: clean, options: [.prettyPrinted, .sortedKeys]) else { return "{}" }
        return String(decoding: d, as: UTF8.self)
    }

    public static func parseJSON(_ s: String) -> Any {
        (try? JSONSerialization.jsonObject(with: Data(s.utf8), options: [.fragmentsAllowed])) ?? NSNull()
    }

    /// Ring buffer of short log lines (node log, navigation events) for the diagnostics JSON.
    public final class Ring: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        let cap: Int
        public init(cap: Int) { self.cap = cap }
        public func add(_ line: String) {
            lock.lock(); defer { lock.unlock() }
            lines.append(Diagnostics.scrub(String(line.prefix(300))))
            if lines.count > cap { lines.removeFirst(lines.count - cap) }
        }
        public func all() -> [String] { lock.lock(); defer { lock.unlock() }; return lines }
    }
}

/// One S0 self-check item (plan-ios §8.2; fields aligned with the Android S0 self-check, AND-DIAG).
public struct CheckItem: Sendable {
    public let id: String
    public let ok: Bool?
    public let detail: [String: String]
    public init(id: String, ok: Bool?, detail: [String: String] = [:]) { self.id = id; self.ok = ok; self.detail = detail }
    public var dict: [String: Any] { ["id": id, "result": ok.map { $0 ? "pass" : "fail" } ?? "skip", "detail": detail] }
}

/// Judging rules of the S0 self-check (pure; port of S0Judge.page): a page "reached the host" when it committed without
/// a network/TLS error (any HTTP status counts — a 404 is still the host answering); "went through the proxy" when the
/// proxy's counters for the host moved (new CONNECTs or bytes on a reused tunnel); a direct host must not move them.
public enum SelfCheckJudge {
    public struct ProxyDelta: Equatable, Sendable {
        public let connects: Int, plainHTTP: Int, bytesDown: Int
        public init(connects: Int, plainHTTP: Int, bytesDown: Int) { self.connects = connects; self.plainHTTP = plainHTTP; self.bytesDown = bytesDown }
        public var any: Bool { connects > 0 || plainHTTP > 0 || bytesDown > 0 }
    }

    public static func page(_ r: NavGate.Result?, delta: ProxyDelta, expectProxy: Bool) -> (ok: Bool, notes: [String]) {
        var notes: [String] = []
        guard let r else { return (false, ["no result (timeout)"]) }
        switch r {
        case .failed(let e): return (false, ["load failed: \(e)"])
        case .committed(let url, let status):
            if let s = status, s == 404, !url.contains("/app/") { notes.append("404: the host serves its page under /app/") }
            let routed = expectProxy ? delta.any : !delta.any
            if !routed { notes.append(expectProxy ? "proxy counters did not move" : "a direct host went through the proxy") }
            return (routed, notes)
        }
    }

    /// The proxy's per-target counters from tsbridge StatusJSON → proxy → targets[hostPort].
    public static func counters(statusJSON: String, hostPort: String) -> ProxyDelta {
        let o = Diagnostics.parseJSON(statusJSON) as? [String: Any]
        let p = o?["proxy"] as? [String: Any]
        let t = (p?["targets"] as? [String: Any])?[hostPort] as? [String: Any]
        func n(_ k: String) -> Int { (t?[k] as? NSNumber)?.intValue ?? 0 }
        return ProxyDelta(connects: n("connects"), plainHTTP: n("plainHttp"), bytesDown: n("bytesDown"))
    }

    public static func delta(_ a: ProxyDelta, _ b: ProxyDelta) -> ProxyDelta {
        ProxyDelta(connects: b.connects - a.connects, plainHTTP: b.plainHTTP - a.plainHTTP, bytesDown: b.bytesDown - a.bytesDown)
    }
}

/// The interface list tsbridge asks for (Host.InterfacesJSON: netmon's interface getter is registered by Start on
/// every platform). getifaddrs works for an iOS app (unlike Android 11+ netlink). Format: ifaces.go ifaceJSON.
public enum NetworkInterfaces {
    public struct Iface: Equatable, Sendable {
        public var name: String
        public var index: Int
        public var up: Bool
        public var loopback: Bool
        public var pointToPoint: Bool
        public var multicast: Bool
        public var addrs: [(ip: String, prefixLen: Int)]
        public static func == (a: Iface, b: Iface) -> Bool {
            a.name == b.name && a.index == b.index && a.up == b.up && a.loopback == b.loopback && a.pointToPoint == b.pointToPoint
                && a.multicast == b.multicast && a.addrs.map { "\($0.ip)/\($0.prefixLen)" } == b.addrs.map { "\($0.ip)/\($0.prefixLen)" }
        }
    }

    public static func json(_ list: [Iface]) -> String {
        let arr: [[String: Any]] = list.map { i in
            ["name": i.name, "index": i.index, "mtu": 1500, "up": i.up, "loopback": i.loopback, "pointToPoint": i.pointToPoint,
             "multicast": i.multicast, "addrs": i.addrs.map { ["ip": $0.ip, "prefixLen": $0.prefixLen] }]
        }
        guard let d = try? JSONSerialization.data(withJSONObject: arr, options: [.sortedKeys]) else { return "[]" }
        return String(decoding: d, as: UTF8.self)
    }

    static func prefixLen(_ bytes: [UInt8]) -> Int {
        var n = 0
        for b in bytes {
            if b == 0xff { n += 8; continue }
            var x = b
            while x & 0x80 != 0 { n += 1; x <<= 1 }
            break
        }
        return n
    }

    /// The device's interfaces from getifaddrs (IPv4 and IPv6 addresses).
    public static func current() -> [Iface] {
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0, let first = head else { return [] }
        defer { freeifaddrs(head) }
        var byName: [String: Iface] = [:]
        var order: [String] = []
        var p: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = p {
            defer { p = cur.pointee.ifa_next }
            let name = String(cString: cur.pointee.ifa_name)
            let flags = Int32(cur.pointee.ifa_flags)
            if byName[name] == nil {
                byName[name] = Iface(name: name, index: Int(if_nametoindex(cur.pointee.ifa_name)), up: flags & Int32(IFF_UP) != 0,
                                     loopback: flags & Int32(IFF_LOOPBACK) != 0, pointToPoint: flags & Int32(IFF_POINTOPOINT) != 0,
                                     multicast: flags & Int32(IFF_MULTICAST) != 0, addrs: [])
                order.append(name)
            }
            guard let sa = cur.pointee.ifa_addr else { continue }
            let fam = Int32(sa.pointee.sa_family)
            guard fam == AF_INET || fam == AF_INET6 else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let len = socklen_t(fam == AF_INET ? MemoryLayout<sockaddr_in>.size : MemoryLayout<sockaddr_in6>.size)
            guard getnameinfo(sa, len, &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            var ip = String(decoding: host.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
            if let pct = ip.firstIndex(of: "%") { ip = String(ip[..<pct]) } // fe80::1%en0
            var plen = fam == AF_INET ? 32 : 128
            if let m = cur.pointee.ifa_netmask {
                if fam == AF_INET {
                    var a = m.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                    plen = prefixLen(withUnsafeBytes(of: &a) { Array($0) })
                } else {
                    var a = m.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
                    plen = prefixLen(withUnsafeBytes(of: &a) { Array($0) })
                }
            }
            byName[name]?.addrs.append((ip, plen))
        }
        return order.compactMap { byName[$0] }
    }
}

/// 设置 → 关于 → 开源许可: the Go module list generated for GOOS=ios by tsbridge/tools/golicenses
/// (build-xcframework.sh writes it into the app bundle as licenses-go.json).
public enum Licenses {
    public struct Item: Equatable, Sendable, Identifiable {
        public var id: String { name + "@" + version }
        public let name: String, version: String, license: String, text: String
    }

    public static func parse(goJSON: Data) -> [Item] {
        guard let o = try? JSONSerialization.jsonObject(with: goJSON) as? [String: Any], let mods = o["modules"] as? [[String: Any]] else { return [] }
        return mods.compactMap { m -> Item? in
            guard let name = m["name"] as? String, let lic = m["license"] as? String else { return nil }
            let files = m["files"] as? [[String: Any]] ?? []
            let text = files.map { f in
                (files.count > 1 ? "── \(f["name"] as? String ?? "") ──\n" : "") + (f["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }.joined(separator: "\n\n")
            return Item(name: name, version: m["version"] as? String ?? "", license: lic, text: text)
        }.sorted { ($0.name.lowercased(), $0.version) < ($1.name.lowercased(), $1.version) }
    }
}
