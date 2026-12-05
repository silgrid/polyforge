import Foundation

/// Why a call did not succeed; `message` is a sentence the shell can show as is (Chinese, no secret). Mirrors the
/// Android app's HostApi.Failure.
public enum HostFailure: Error, Equatable, Sendable {
    /// No answer: DNS, refused, timeout, network off. Credentials are kept.
    case unreachable(String)
    case tls
    case notPolyforge(Int)
    /// 403 without a code: Host not one of the host's addresses, Tailscale account refused (D2), or wrong origin.
    case refused(String)
    /// The host predates the device API (dev.26) — or the iOS platform (see `platformUnsupported`).
    case tooOld
    /// 400 invalid-request on a claim: a host that knows the device API but not `platform: "ios"` (plan-ios H1).
    case platformUnsupported
    case pairingInvalid
    case originMismatch
    case devicesFull
    /// `device-invalid`: removed from the host, wrong credential, or the host key was changed (A3).
    case deviceInvalid
    case wrongKey
    case rateLimited(Int)
    case needsHostKey
    /// 503: the host is restarting or shutting down (AND4: retried automatically).
    case unavailable
    case server(Int, String)
    case invalid(String)

    public var message: String {
        switch self {
        case .unreachable(let d): return "连不上主机（\(d)）。请检查网络，或确认主机正在运行。"
        case .tls: return "主机的 HTTPS 证书无法验证，已拒绝连接。"
        case .notPolyforge(let s): return "这个地址不是 Polyforge 主机（HTTP \(s)）。"
        case .refused(let says): return says.isEmpty ? "主机拒绝了这个请求。" : says
        case .tooOld: return "主机版本过旧，不支持手机配对。请把主机更新到 0.3.0-dev.26 或更新版本。"
        case .platformUnsupported: return "这台主机还不支持 iPhone 配对。请把主机更新到支持 iPhone 的版本（0.3.0-dev.27 或更新）。"
        case .pairingInvalid: return "二维码已失效（超过 5 分钟、已经用过，或已重新生成）。请在主机上重新生成二维码再扫。"
        case .originMismatch: return "这个二维码属于主机的另一个地址，不能用当前地址认领。请用主机给出的地址扫码。"
        case .devicesFull: return "主机上的手机已满 32 台。请先在主机「设置 → 对外访问 → 手机」移除一台。"
        case .deviceInvalid: return "此设备已被主机移除，请重新扫码。"
        case .wrongKey: return "主机密钥不正确。"
        case .rateLimited(let s): return "尝试次数过多，请 \(s) 秒后再试。"
        case .needsHostKey: return "只有用主机密钥登录的会话才能生成配对码。"
        case .unavailable: return "主机暂时不可用（可能正在重启或更新），稍后自动重试。"
        case .server(let s, let says): return says.isEmpty ? "主机出错（HTTP \(s)）。" : says
        case .invalid(let what): return "主机的应答无法识别（\(what)）。"
        }
    }
}

/// The native client of one host's pairing and device API (AH handoff §3) with `platform: "ios"`. Only fixed paths on
/// hosts the user added; no `Origin` or `Sec-Fetch-*` header (a native client); never follows redirects (the Go
/// transport does not); branches on the reply's `code`, never on its text. Tickets, credentials, keys and cookie values
/// never reach a log or a message.
public struct HostAPI: Sendable {
    public static let cookieName = "pi_web_session"
    public static let platform = "ios"
    public let origin: String
    let transport: HTTPTransport
    let timeoutMs: Int

    public init(origin: String, transport: HTTPTransport, timeoutMs: Int = 10_000) {
        self.origin = origin; self.transport = transport; self.timeoutMs = timeoutMs
    }

    public struct Probe: Equatable, Sendable { public let authenticated: Bool; public let deviceId: String? }
    /// `setCookie`: the raw Set-Cookie value of the session (pi_web_session=…; HttpOnly; …), for the data store.
    public struct Session: Sendable, CustomStringConvertible {
        public let setCookie: String
        public let expiresAt: Int64
        public var cookie: String { setCookie.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) } ?? "" }
        public var description: String { "Session(expiresAt=\(expiresAt))" }
    }
    public struct Claimed: Sendable { public let credential: DeviceCredential; public let deviceName: String; public let session: Session }
    public struct Pairing: Sendable { public let url: String; public let origin: String; public let cleartext: Bool }

    struct Reply { let status: Int; let body: [String: Any]?; let setCookie: String?; let retryAfter: Int? }

    static func validDeviceId(_ s: String) -> Bool { s.count == 16 && s.allSatisfy { $0.isHexDigit && !$0.isUppercase } }
    static func validSecret(_ s: String) -> Bool { s.count == 43 && s.allSatisfy(Origins.isBase64URL) }

    func call(_ method: String, _ path: String, body: [String: Any]? = nil, cookie: String? = nil, timeout: Int? = nil) async throws -> Reply {
        var headers = ["Accept": "application/json"]
        if let cookie { headers["Cookie"] = cookie }
        var data: Data?
        if let body {
            headers["Content-Type"] = "application/json"
            data = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        }
        let raw = try await transport.exchange(method: method, url: origin + path, headers: headers, body: data, timeoutMs: timeout ?? timeoutMs)
        let json = raw.body.isEmpty ? nil : (try? JSONSerialization.jsonObject(with: Data(raw.body.utf8))) as? [String: Any]
        let sc = (raw.headers["set-cookie"] ?? []).first { $0.trimmingCharacters(in: .whitespaces).hasPrefix(HostAPI.cookieName + "=") }
        let ra = raw.headers["retry-after"]?.first.flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        return Reply(status: raw.status, body: json, setCookie: sc, retryAfter: ra)
    }

    func guarded<T>(_ block: () async throws -> Result<T, HostFailure>) async -> Result<T, HostFailure> {
        do { return try await block() } catch let e as TransportError {
            switch e {
            case .tls: return .failure(.tls)
            case .timeout: return .failure(.unreachable("超时"))
            case .unreachable(let d): return .failure(.unreachable(d.isEmpty ? "无应答" : d))
            case .refused: return .failure(.unreachable("地址未在允许列表中"))
            case .tooLarge: return .failure(.invalid("应答过大"))
            }
        } catch {
            return .failure(.unreachable("请求失败"))
        }
    }

    /// The reply's error sentence: shown only for refusals the host words itself (403 D2, 5xx).
    func hostSays(_ r: Reply) -> String { String((r.body?["error"] as? String ?? "").prefix(200)) }
    func code(_ r: Reply) -> String { r.body?["code"] as? String ?? "" }

    /// Failures common to every route; nil when the caller handles the status itself.
    func common(_ r: Reply) -> HostFailure? {
        if r.status == 429 { return .rateLimited(r.retryAfter ?? 60) }
        if r.status == 403 && r.body?["code"] == nil { return .refused(hostSays(r)) }
        if r.status == 503 { return .unavailable }
        if r.status >= 500 { return .server(r.status, hostSays(r)) }
        if r.body == nil { return .notPolyforge(r.status) }
        return nil
    }

    func session(_ r: Reply) -> Session? {
        guard let sc = r.setCookie, let spec = CookieSpec.parse(sc), spec.name == HostAPI.cookieName else { return nil }
        return Session(setCookie: sc, expiresAt: (r.body?["expiresAt"] as? NSNumber)?.int64Value ?? 0)
    }

    /// A host before dev.26 answers its session check (401 without a code) or 404: no device API.
    func noCode(_ r: Reply) -> HostFailure {
        [401, 404, 405].contains(r.status) ? .tooOld : .invalid("HTTP \(r.status)")
    }

    /// GET /api/web-auth without credentials (the status probe, 5 s).
    public func probe() async -> Result<Probe, HostFailure> {
        await guarded {
            let r = try await call("GET", "/api/web-auth", timeout: 5_000)
            if r.status == 200, (r.body?["enabled"] as? Bool) == true {
                let dev = r.body?["device"] as? [String: Any]
                return .success(Probe(authenticated: (r.body?["authenticated"] as? Bool) ?? false, deviceId: dev?["id"] as? String))
            }
            if r.status == 403 || r.status >= 500 || r.status == 429, let f = common(r) { return .failure(f) }
            return .failure(.notPolyforge(r.status))
        }
    }

    /// POST /api/devices/claim (AH §3.2) with platform "ios".
    public func claim(ticket: String, name: String) async -> Result<Claimed, HostFailure> {
        await guarded {
            let r = try await call("POST", "/api/devices/claim", body: ["ticket": ticket, "name": name, "platform": HostAPI.platform])
            guard r.body != nil else { return .failure(common(r) ?? .notPolyforge(r.status)) }
            if r.status == 200 {
                let id = r.body?["deviceId"] as? String ?? "", cred = r.body?["credential"] as? String ?? ""
                guard HostAPI.validDeviceId(id), HostAPI.validSecret(cred), let s = session(r) else { return .failure(.invalid("claim")) }
                return .success(Claimed(credential: DeviceCredential(deviceId: id, credential: cred), deviceName: r.body?["name"] as? String ?? name, session: s))
            }
            if let f = common(r) { return .failure(f) }
            switch code(r) {
            case "pairing-invalid": return .failure(.pairingInvalid)
            case "pairing-origin-mismatch": return .failure(.originMismatch)
            case "devices-full": return .failure(.devicesFull)
            case "devices-unsaved": return .failure(.server(r.status, hostSays(r)))
            // A dev.26 host knows the route but only platform "android" (devices.ts:128).
            case "invalid-request": return .failure(.platformUnsupported)
            case "": return .failure(noCode(r))
            case let c: return .failure(.invalid(c))
            }
        }
    }

    /// POST /api/devices/login (AH §3.3): a new 12 h cookie; the device's previous one ends.
    public func login(_ cred: DeviceCredential) async -> Result<Session, HostFailure> {
        await guarded {
            let r = try await call("POST", "/api/devices/login", body: ["deviceId": cred.deviceId, "credential": cred.credential])
            guard r.body != nil else { return .failure(common(r) ?? .notPolyforge(r.status)) }
            if r.status == 200 { return session(r).map { .success($0) } ?? .failure(.invalid("login")) }
            if let f = common(r) { return .failure(f) }
            switch code(r) {
            case "device-invalid": return .failure(.deviceInvalid)
            case "": return .failure(noCode(r))
            case let c: return .failure(.invalid(c))
            }
        }
    }

    /// POST /api/web-auth with the host key (「手动填写」); the key is not kept.
    public func signIn(key: String) async -> Result<Session, HostFailure> {
        await guarded {
            let r = try await call("POST", "/api/web-auth", body: ["password": key])
            guard r.body != nil else { return .failure(common(r) ?? .notPolyforge(r.status)) }
            if r.status == 200 { return session(r).map { .success($0) } ?? .failure(.invalid("web-auth")) }
            if r.status == 401 { return .failure(.wrongKey) }
            return .failure(common(r) ?? .notPolyforge(r.status))
        }
    }

    /// POST /api/devices/pairing with a host-key session (AH §3.4).
    public func pairing(_ s: Session) async -> Result<Pairing, HostFailure> {
        await guarded {
            let r = try await call("POST", "/api/devices/pairing", body: [:], cookie: s.cookie)
            guard r.body != nil else { return .failure(common(r) ?? .notPolyforge(r.status)) }
            if r.status == 200 {
                guard let url = r.body?["url"] as? String, let o = Origins.origin(r.body?["origin"] as? String) else { return .failure(.invalid("pairing")) }
                return .success(Pairing(url: url, origin: o, cleartext: (r.body?["cleartext"] as? Bool) ?? false))
            }
            if let f = common(r) { return .failure(f) }
            switch code(r) {
            case "pairing-needs-host-key": return .failure(.needsHostKey)
            case "": return .failure([401, 404].contains(r.status) ? .tooOld : .invalid("HTTP \(r.status)"))
            case let c: return .failure(.invalid(c))
            }
        }
    }

    /// DELETE /api/web-auth: ends the host-key session the manual entry used. Best effort.
    public func signOut(_ s: Session) async { _ = try? await call("DELETE", "/api/web-auth", cookie: s.cookie) }

    /// DELETE /api/devices/<own id> (「移除此主机」, AH §3.7.4). True when the host confirmed.
    public func removeSelf(deviceId: String, session s: Session) async -> Bool {
        guard HostAPI.validDeviceId(deviceId) else { return false }
        return (try? await call("DELETE", "/api/devices/\(deviceId)", cookie: s.cookie).status) == 200
    }
}
