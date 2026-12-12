import Foundation

/// The parts of `scheme://authority/path?query#fragment` the shell needs, split by hand so the rules behave the same on
/// Linux (tests) and iOS (Foundation's URL parsing differs between the two). Nothing is decoded.
struct URLParts: Equatable {
    var scheme: String
    var userInfo: String?
    /// As written; IPv6 keeps its brackets.
    var host: String
    /// nil = no port written.
    var port: Int?
    var path: String
    var query: String?
    var fragment: String?

    static func parse(_ s: String) -> URLParts? {
        guard let sep = s.range(of: "://") else { return nil }
        let scheme = String(s[s.startIndex..<sep.lowerBound])
        guard let first = scheme.unicodeScalars.first, CharacterSet.letters.contains(first),
              scheme.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) || "+-.".unicodeScalars.contains($0) })
        else { return nil }
        var rest = Substring(s[sep.upperBound...])
        var fragment: String?
        if let h = rest.firstIndex(of: "#") { fragment = String(rest[rest.index(after: h)...]); rest = rest[..<h] }
        var query: String?
        if let q = rest.firstIndex(of: "?") { query = String(rest[rest.index(after: q)...]); rest = rest[..<q] }
        let authEnd = rest.firstIndex(of: "/") ?? rest.endIndex
        var authority = rest[..<authEnd]
        let path = String(rest[authEnd...])
        var userInfo: String?
        if let at = authority.lastIndex(of: "@") { userInfo = String(authority[..<at]); authority = authority[authority.index(after: at)...] }
        var host: Substring
        var portText: Substring?
        if authority.hasPrefix("[") {
            guard let close = authority.firstIndex(of: "]") else { return nil }
            host = authority[...close]
            let after = authority[authority.index(after: close)...]
            if !after.isEmpty {
                guard after.hasPrefix(":") else { return nil }
                portText = after.dropFirst()
            }
        } else if let colon = authority.lastIndex(of: ":") {
            host = authority[..<colon]
            portText = authority[authority.index(after: colon)...]
        } else {
            host = authority
        }
        guard !host.isEmpty else { return nil }
        var port: Int?
        if let p = portText {
            guard !p.isEmpty, p.count <= 5, p.allSatisfy({ $0.isASCII && $0.isNumber }), let n = Int(p) else { return nil }
            port = n
        }
        return URLParts(scheme: scheme, userInfo: userInfo, host: String(host), port: port, path: path, query: query, fragment: fragment)
    }
}

/// Pure URL rules of the shell (port of the Android app's Origins.kt/Targets.kt; tests in OriginsTests): host origins,
/// the pairing link of the host's QR code (AH §3.1), which WKWebView navigations stay inside the app, the tailnet test,
/// and when a host is shown as 「明文」 (plan-ios §2.6).
public enum Origins {
    /// A host name the shell accepts: an FQDN or single label (letters, digits, hyphens), IPv4, or a bracketed IPv6.
    public static func validHost(_ host: String) -> Bool {
        if host.hasPrefix("[") && host.hasSuffix("]") {
            let inner = host.dropFirst().dropLast()
            return inner.contains(":") && inner.allSatisfy { ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == ":" || $0 == "." }
        }
        if isIPv4(host) { return true }
        if host.count > 253 || host.hasSuffix(".") || host.isEmpty { return false }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        if parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy { $0.isASCII && $0.isNumber } }) { return false } // a malformed IPv4
        return parts.allSatisfy(validLabel)
    }

    static func validLabel(_ l: Substring) -> Bool {
        guard (1...63).contains(l.count), let f = l.first, let e = l.last else { return false }
        let ok: (Character) -> Bool = { $0.isASCII && ($0.isLowercase || $0.isNumber) }
        return ok(f) && ok(e) && l.allSatisfy { ok($0) || $0 == "-" }
    }

    /// Four decimal octets 0–255 without leading zeros (as the Android regex).
    public static func isIPv4(_ s: String) -> Bool { ipv4Octets(s) != nil }

    static func ipv4Octets(_ s: String) -> [Int]? {
        let parts = s.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var out: [Int] = []
        for p in parts {
            guard (1...3).contains(p.count), p.allSatisfy({ $0.isASCII && $0.isNumber }), let n = Int(p), n <= 255 else { return nil }
            if p.count > 1 && p.first == "0" { return nil }
            out.append(n)
        }
        return out
    }

    /// `scheme://host[:port]` with the default port dropped, lowercase; nil for anything but http(s) without user info.
    public static func origin(_ url: String?) -> String? {
        guard let raw = url?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
              let u = URLParts.parse(raw) else { return nil }
        let scheme = u.scheme.lowercased()
        guard scheme == "http" || scheme == "https", u.userInfo == nil else { return nil }
        let host = u.host.lowercased()
        guard validHost(host) else { return nil }
        if let p = u.port, p == 0 || p > 65535 { return nil }
        let isDefault = (scheme == "http" && u.port == 80) || (scheme == "https" && u.port == 443)
        return "\(scheme)://\(host)" + ((u.port == nil || isDefault) ? "" : ":\(u.port!)")
    }

    /// The host:port target of an origin (host without brackets, port filled in).
    public struct Target: Hashable, Sendable {
        public let scheme: String
        public let host: String
        public let port: Int
        public var hostPort: String { (host.contains(":") ? "[\(host)]" : host) + ":\(port)" }
    }

    public static func target(_ origin: String) -> Target? {
        guard let o = Origins.origin(origin), let u = URLParts.parse(o) else { return nil }
        var host = u.host
        if host.hasPrefix("[") { host = String(host.dropFirst().dropLast()) }
        return Target(scheme: u.scheme, host: host, port: u.port ?? (u.scheme == "https" ? 443 : 80))
    }

    /// What the user typed into 「手动填写」: an address with or without scheme (no scheme = http, the LAN/IP case),
    /// optionally followed by `/` or `/app/…`. Query, fragment and other paths are refused.
    public static func manualOrigin(_ input: String) -> String? {
        var s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty || s.contains(where: { $0.isWhitespace }) { return nil }
        if !s.contains("://") { s = "http://" + s }
        guard let u = URLParts.parse(s), u.query == nil, u.fragment == nil else { return nil }
        let p = u.path
        if !p.isEmpty && p != "/" && p != "/app" && !p.hasPrefix("/app/") { return nil }
        return origin(s)
    }

    /// The host's QR code (AH §3.1), parsed strictly: `http(s)://host[:port]/app/pair#v1.<43 base64url>`.
    public struct PairingLink: Equatable, Sendable, CustomStringConvertible {
        public let origin: String
        public let ticket: String
        public var description: String { "PairingLink(\(origin), ticket=…)" } // the ticket never reaches a log
    }

    public static func pairingLink(_ text: String?) -> PairingLink? {
        guard let s = text, s.count <= 512,
              !s.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || $0.value < 0x20 || $0.value == 0x7f }),
              let u = URLParts.parse(s) else { return nil }
        guard u.scheme == "http" || u.scheme == "https" else { return nil } // exactly lowercase, as the host writes it
        guard u.userInfo == nil, u.query == nil, u.path == "/app/pair", let frag = u.fragment else { return nil }
        guard frag.hasPrefix("v1.") else { return nil }
        let ticket = String(frag.dropFirst(3))
        guard ticket.count == 43, ticket.allSatisfy(isBase64URL) else { return nil }
        guard u.host == u.host.lowercased() else { return nil }
        guard let o = origin("\(u.scheme)://\(u.host)" + (u.port.map { ":\($0)" } ?? "")) else { return nil }
        return PairingLink(origin: o, ticket: ticket)
    }

    static func isBase64URL(_ c: Character) -> Bool { c.isASCII && (c.isLetter || c.isNumber || c == "-" || c == "_") }

    /// Tailnet hosts (*.ts.net, 100.64.0.0/10, names under the logged-in tailnet's MagicDNS suffix) are carried in
    /// WireGuard: never shown as cleartext, and in the 「内置」 mode they go through the embedded node.
    public static func isTailnet(_ origin: String, suffix: String? = nil) -> Bool {
        guard let t = target(origin) else { return false }
        if t.host.hasSuffix(".ts.net") { return true }
        if let s = suffix?.trimmingCharacters(in: CharacterSet(charactersIn: ".")), !s.isEmpty, t.host.hasSuffix("." + s.lowercased()) { return true }
        if let o = ipv4Octets(t.host) { return o[0] == 100 && (64...127).contains(o[1]) }
        return false
    }

    /// 「明文」: plain http to anything but a tailnet address.
    public static func isCleartext(_ origin: String, suffix: String? = nil) -> Bool {
        origin.hasPrefix("http://") && !isTailnet(origin, suffix: suffix)
    }

    /// The page every host shows.
    public static func appURL(_ origin: String) -> String { origin + "/app/" }

    /// Mac's allowsAppNavigation (desktop/src/main/workstation-url.ts): the active host's own origin, no user info, a
    /// path under /app/ without encoded separators. Everything else leaves the WKWebView.
    public static func allowsAppNavigation(active: String?, url: String) -> Bool {
        guard let active, let u = URLParts.parse(url), u.userInfo == nil, origin(url) == active else { return false }
        let p = u.path.lowercased()
        return u.path.hasPrefix("/app/") && !p.contains("%2f") && !p.contains("%5c")
    }

    /// M-BRIDGE: a route of the active host a file may be saved from (saveFile's URL, an <a download>, an attachment):
    /// its own origin, a path under /api/ without dot segments or encoded separators, no user info.
    public static func hostRoute(active: String?, url: String) -> Bool {
        guard let active, let u = URLParts.parse(url), u.userInfo == nil, origin(url) == active else { return false }
        let p = u.path.lowercased()
        return u.path.hasPrefix("/api/") && !u.path.split(separator: "/", omittingEmptySubsequences: false).contains(where: { $0 == "." || $0 == ".." })
            && !p.contains("%2e") && !p.contains("%2f") && !p.contains("%5c")
    }

    /// A link the page opens that may go to Safari: http(s) only (no javascript:, file:, custom schemes).
    public static func externalAllowed(_ url: String) -> Bool {
        guard let u = URLParts.parse(url) else { return false }
        let s = u.scheme.lowercased()
        return s == "http" || s == "https"
    }

    /// A short display name for a new host: host[:port] (two hosts on one IP differ by port).
    public static func displayName(_ origin: String) -> String {
        guard let r = origin.range(of: "://") else { return origin }
        return String(origin[r.upperBound...])
    }
}

/// What a scanned QR code is (plan-ios §2.5, QRLABEL): the host's pairing code, the host page's own address (the
/// 「对外访问」 address QR, meant for a browser), or something else.
public enum ScannedCode: Equatable, Sendable {
    case pairing(Origins.PairingLink)
    /// The host page's address: not a pairing code. `origin` can prefill 「手动填写」.
    case hostAddress(origin: String)
    /// Looks like a pairing link (`/app/pair`) but is not a valid one (cut off, wrong version, changed by hand).
    case brokenPairing
    case other

    public static func classify(_ text: String) -> ScannedCode {
        if let l = Origins.pairingLink(text) { return .pairing(l) }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let u = URLParts.parse(t), u.path == "/app/pair" { return .brokenPairing }
        if let u = URLParts.parse(t), ["http", "https"].contains(u.scheme.lowercased()), u.userInfo == nil,
           u.path.isEmpty || u.path == "/" || u.path == "/app" || u.path.hasPrefix("/app/"), let o = Origins.origin(t) {
            return .hostAddress(origin: o)
        }
        return .other
    }

    public static let hostAddressHint =
        "这是主机网址（在手机浏览器中打开用），不是配对码。要在 Polyforge App 里添加这台主机，请在电脑上打开主机「设置 → 对外访问 → 手机」，点「添加手机」，再扫那里显示的二维码；也可以用「手动填写」输入这个地址和主机密钥。"
    public static let brokenPairingHint = "二维码不完整或已损坏，请在主机上重新生成二维码再扫。"
    public static let otherHint = "这不是 Polyforge 配对码。请扫主机「设置 → 对外访问 → 手机 → 添加手机」显示的二维码。"
}
