import Foundation
@testable import PolyforgeCore

/// A host for tests that answers the pairing and device API as specified (codes, Set-Cookie attributes,
/// the shared 8-failures-a-minute limit, one session per device, 401 on an unknown session), as an HTTPTransport (no
/// sockets; the Go side's HTTP is tested in tsbridge). `mode`:
///  - .current: accepts platform "ios" (a host with plan-ios H1),
///  - .androidOnly: dev.26 (`platform` must be "android", devices.ts:128 → 400 invalid-request),
///  - .legacy: dev.25 (no device API: 401 before any route). provenance-ok: the enum case's own name
final class FakeHost: HTTPTransport, @unchecked Sendable {
    enum Mode { case current, androidOnly, legacy }
    let origin: String
    let password: String
    let mode: Mode
    private let lock = NSLock()

    struct Seen { let method: String; let path: String; let headers: [String: String]; let body: String }
    private(set) var seen: [Seen] = []
    var tickets: [String: String] = [:]   // ticket → origin it was made for
    var devices: [String: String] = [:]   // device id → credential
    var sessions: [String: String] = [:]  // session token → device id ("" = host-key session)
    var failures = 0
    var full = false
    var offline = false
    var unavailable = false
    var loginDelayNs: UInt64 = 0
    private var inFlight = 0
    private(set) var maxInFlight = 0

    init(origin: String = "http://10.0.0.5:30190", password: String = "host-key", mode: Mode = .current) {
        self.origin = origin; self.password = password; self.mode = mode
    }

    static func token() -> String {
        let chars = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        return String((0..<43).map { _ in chars.randomElement()! })
    }

    func locked<T>(_ f: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return f() }

    func ticket(for o: String? = nil) -> String { let t = FakeHost.token(); locked { tickets[t] = o ?? origin }; return t }
    func pairingURL(_ t: String, origin o: String? = nil) -> String { "\(o ?? origin)/app/pair#v1.\(t)" }
    func revokeAll() { locked { devices.removeAll(); sessions.removeAll() } }
    var seenPaths: [String] { locked { seen.map { "\($0.method) \($0.path)" } } }

    func exchange(method: String, url: String, headers: [String: String], body: Data?, timeoutMs: Int) async throws -> RawReply {
        if locked({ offline }) { throw TransportError.unreachable("connection refused") }
        guard url.hasPrefix(origin + "/") else { throw TransportError.unreachable("wrong host") }
        let path = String(url.dropFirst(origin.count))
        if path == "/api/devices/login" {
            locked { inFlight += 1; maxInFlight = max(maxInFlight, inFlight) }
            if loginDelayNs > 0 { try? await Task.sleep(nanoseconds: loginDelayNs) }
            locked { inFlight -= 1 }
        }
        return locked { handle(method, path, headers, body.map { String(decoding: $0, as: UTF8.self) } ?? "") }
    }

    private func reply(_ status: Int, _ body: [String: Any]?, cookie: String? = nil, retryAfter: Int? = nil) -> RawReply {
        var h: [String: [String]] = ["content-type": ["application/json"], "cache-control": ["no-store"]]
        if let c = cookie {
            h["set-cookie"] = ["pi_web_session=\(c); HttpOnly; SameSite=Strict; Path=/; Max-Age=43200" + (origin.hasPrefix("https") ? "; Secure" : "")]
        }
        if let r = retryAfter { h["retry-after"] = [String(r)] }
        let b = body.flatMap { try? JSONSerialization.data(withJSONObject: $0) }.map { String(decoding: $0, as: UTF8.self) } ?? ""
        return RawReply(status: status, headers: h, body: b)
    }

    private func err(_ status: Int, _ code: String?, _ msg: String = "错误") -> RawReply {
        var b: [String: Any] = ["error": msg]
        if let code { b["code"] = code }
        return reply(status, b)
    }

    private func sessionOf(_ headers: [String: String]) -> String? {
        guard let c = headers["Cookie"] else { return nil }
        let v = c.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }.first { $0.hasPrefix("pi_web_session=") }?.dropFirst("pi_web_session=".count)
        guard let v, sessions[String(v)] != nil else { return nil }
        return String(v)
    }

    private func issue(_ device: String) -> String {
        if !device.isEmpty { sessions = sessions.filter { $0.value != device } }
        let t = FakeHost.token(); sessions[t] = device; return t
    }

    private func limited() -> RawReply? { failures >= 8 ? reply(429, ["error": "过多", "code": "rate-limited"], retryAfter: 42) : nil }

    private func handle(_ method: String, _ path: String, _ headers: [String: String], _ body: String) -> RawReply {
        seen.append(Seen(method: method, path: path, headers: headers, body: body))
        if unavailable { return err(503, nil, "主机正在关闭。") }
        if headers.keys.contains(where: { $0.lowercased() == "origin" || $0.lowercased().hasPrefix("sec-fetch") }) { return err(403, nil, "请求来源不被允许。") }
        let json = (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any] ?? [:]
        if path == "/api/web-auth" {
            if method == "GET" { return reply(200, ["enabled": true, "authenticated": sessionOf(headers) != nil]) }
            if method == "DELETE" { if let s = sessionOf(headers) { sessions[s] = nil }; return reply(200, ["ok": true]) }
            if let l = limited() { return l }
            guard json["password"] as? String == password else { failures += 1; return err(401, nil, "Incorrect workstation password.") }
            failures = 0
            return reply(200, ["ok": true], cookie: issue(""))
        }
        if mode == .legacy { return reply(401, ["error": "主机登录已失效，请重新登录。", "accepted": false]) }
        switch path {
        case "/api/devices/claim":
            if let l = limited() { return l }
            let want = mode == .androidOnly ? "android" : "ios"
            guard Set(json.keys) == ["ticket", "name", "platform"], json["platform"] as? String == want,
                  let name = json["name"] as? String, (1...64).contains(name.count) else {
                return err(400, "invalid-request", "配对请求无效：需要票据、1–64 个字符的设备名和 platform \"android\"。")
            }
            let t = json["ticket"] as? String ?? ""
            guard let target = tickets[t] else { failures += 1; return err(401, "pairing-invalid") }
            guard target == origin else { failures += 1; return err(403, "pairing-origin-mismatch") }
            if full { return err(409, "devices-full") }
            tickets[t] = nil
            let id = (0..<8).map { _ in String(format: "%02x", Int.random(in: 0...255)) }.joined()
            let cred = FakeHost.token()
            devices[id] = cred
            failures = 0
            return reply(200, ["deviceId": id, "credential": cred, "name": name, "expiresAt": 1], cookie: issue(id))
        case "/api/devices/login":
            if let l = limited() { return l }
            let id = json["deviceId"] as? String ?? ""
            guard let c = devices[id], c == json["credential"] as? String else { failures += 1; return err(401, "device-invalid") }
            failures = 0
            return reply(200, ["ok": true, "device": ["id": id], "expiresAt": 2], cookie: issue(id))
        default: break
        }
        guard let s = sessionOf(headers) else { return reply(401, ["error": "主机登录已失效，请重新登录。", "accepted": false]) }
        if path == "/api/devices/pairing" && method == "POST" {
            guard sessions[s] == "" else { return err(403, "pairing-needs-host-key") }
            let t = FakeHost.token()
            tickets[t] = origin
            return reply(200, ["url": pairingURL(t), "origin": origin, "expiresAt": 3, "expiresIn": 300, "cleartext": origin.hasPrefix("http:")])
        }
        if path.hasPrefix("/api/devices/") && method == "DELETE" {
            let id = String(path.dropFirst("/api/devices/".count))
            guard devices.removeValue(forKey: id) != nil else { return err(404, "device-unknown") }
            sessions = sessions.filter { $0.value != id }
            return reply(200, ["ok": true])
        }
        return err(404, nil, "Not found.")
    }
}

/// Records what DeviceAuth did to the data stores.
final class RecordingCookies: CookieSink, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var events: [String] = []
    private func add(_ e: String) { lock.lock(); events.append(e); lock.unlock() }
    func put(host: PairedHost, setCookie: String) async { add("put \(host.origin) \(CookieSpec.parse(setCookie)?.name ?? "?")") }
    func clear(host: PairedHost) async { add("clear \(host.origin)") }
    var all: [String] { lock.lock(); defer { lock.unlock() }; return events }
}

func tempDir() -> URL {
    let u = FileManager.default.temporaryDirectory.appendingPathComponent("pfcore-\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
    return u
}
