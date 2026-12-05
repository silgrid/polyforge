import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking // HTTPCookie on Linux
#endif

/// One HTTP exchange's reply; header names lowercase.
public struct RawReply: Sendable {
    public let status: Int
    public let headers: [String: [String]]
    public let body: String
    public init(status: Int, headers: [String: [String]], body: String) {
        self.status = status
        self.headers = Dictionary(headers.map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: +)
        self.body = body
    }
}

/// Why an exchange got no reply (HostAPI turns these into user sentences).
public enum TransportError: Error, Equatable, Sendable {
    case tls
    case timeout
    case unreachable(String)
    /// The bridge refused the target (not an added host, bad URL).
    case refused
    case tooLarge
}

/// One HTTP exchange for HostAPI. Throws TransportError. On the phone every native request goes through Go
/// (plan-ios §2.6, I5 — ATS does not cover Go's sockets, and Go reaches tailnet hosts through the embedded node):
/// GoTransport over tsbridge `Fetch` (tailnet, embedded node) or `FetchDirect` (everything else).
public protocol HTTPTransport: Sendable {
    func exchange(method: String, url: String, headers: [String: String], body: Data?, timeoutMs: Int) async throws -> RawReply
}

/// Adapts tsbridge's `Fetch`/`FetchDirect` JSON (`{status, headers, body}` or `{kind, error}`, fetch.go) to
/// HTTPTransport. `fetch` is the gomobile function (blocking; called off the main thread).
public struct GoTransport: HTTPTransport {
    public typealias Fetch = @Sendable (_ method: String, _ url: String, _ headersJSON: String, _ body: Data?, _ timeoutMs: Int64) -> String
    let fetch: Fetch
    public init(fetch: @escaping Fetch) { self.fetch = fetch }

    public func exchange(method: String, url: String, headers: [String: String], body: Data?, timeoutMs: Int) async throws -> RawReply {
        let hj = String(decoding: (try? JSONSerialization.data(withJSONObject: headers, options: [.sortedKeys])) ?? Data("{}".utf8), as: UTF8.self)
        let fetch = self.fetch
        let raw: String = await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async { cont.resume(returning: fetch(method, url, hj, body, Int64(timeoutMs))) }
        }
        return try GoTransport.decode(raw)
    }

    static func decode(_ raw: String) throws -> RawReply {
        guard let o = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any] else { throw TransportError.unreachable("bad bridge reply") }
        switch o["kind"] as? String ?? "" {
        case "": break
        case "tls": throw TransportError.tls
        case "timeout": throw TransportError.timeout
        case "too-large": throw TransportError.tooLarge
        case "refused": throw TransportError.refused
        default: throw TransportError.unreachable(String((o["error"] as? String ?? "unreachable").prefix(80)))
        }
        guard let status = o["status"] as? Int else { throw TransportError.unreachable("bad bridge reply") }
        var h: [String: [String]] = [:]
        if let hs = o["headers"] as? [String: Any] {
            for (k, v) in hs { h[k.lowercased()] = (v as? [Any])?.compactMap { $0 as? String } ?? [] }
        }
        return RawReply(status: status, headers: h, body: o["body"] as? String ?? "")
    }
}

/// A Set-Cookie value split into what WKHTTPCookieStore needs (App/WebCookies.swift builds the HTTPCookie). The host's
/// session cookie (AH §3.5): `pi_web_session=<43>; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`, `Secure` only on
/// https, never a Domain (host-only).
public struct CookieSpec: Equatable, Sendable, CustomStringConvertible {
    public var name: String
    public var value: String
    public var path: String = "/"
    public var maxAge: Int?
    public var secure = false
    public var httpOnly = false
    /// "strict", "lax", "none" or nil.
    public var sameSite: String?
    public var domain: String?
    public var description: String { "CookieSpec(\(name)=…, path=\(path), maxAge=\(maxAge.map(String.init) ?? "-"), secure=\(secure), httpOnly=\(httpOnly), sameSite=\(sameSite ?? "-"))" }

    public static func parse(_ setCookie: String) -> CookieSpec? {
        let parts = setCookie.split(separator: ";", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        guard let first = parts.first, let eq = first.firstIndex(of: "=") else { return nil }
        let name = String(first[..<eq]), value = String(first[first.index(after: eq)...])
        guard !name.isEmpty, !value.isEmpty else { return nil }
        var c = CookieSpec(name: name, value: value)
        for a in parts.dropFirst() where !a.isEmpty {
            let k = a.split(separator: "=", maxSplits: 1).first.map { String($0).lowercased() } ?? ""
            let v = a.contains("=") ? String(a[a.index(after: a.firstIndex(of: "=")!)...]) : ""
            switch k {
            case "path": c.path = v.isEmpty ? "/" : v
            case "max-age": c.maxAge = Int(v)
            case "secure": c.secure = true
            case "httponly": c.httpOnly = true
            case "samesite": c.sameSite = v.lowercased()
            case "domain": c.domain = v
            default: break
            }
        }
        return c
    }

    /// HTTPCookie properties for the host at `origin`: host-only (Domain = the exact host, no leading dot, as the host
    /// sends no Domain), the reply's Path/Max-Age/Secure/HttpOnly/SameSite.
    public func properties(origin: String, now: Date = Date()) -> [HTTPCookiePropertyKey: Any]? {
        guard let t = Origins.target(origin) else { return nil }
        var p: [HTTPCookiePropertyKey: Any] = [
            .name: name, .value: value, .path: path, .domain: t.host,
            .originURL: URL(string: origin + "/") as Any,
        ]
        if secure { p[.secure] = "TRUE" }
        if let m = maxAge {
            p[.maximumAge] = String(m)
            p[.expires] = now.addingTimeInterval(TimeInterval(m))
        }
        if httpOnly { p[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
        if let s = sameSite { p[HTTPCookiePropertyKey("SameSite")] = s }
        return p
    }
}
