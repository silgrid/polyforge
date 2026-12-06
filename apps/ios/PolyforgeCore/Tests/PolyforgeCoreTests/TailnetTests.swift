import XCTest
@testable import PolyforgeCore

/// Port of the Android TailnetTest (iOS wording), routes and allowlists, settings, background policy, EmbeddedNode.
final class TailnetTests: XCTestCase {
    func testRoutes() {
        XCTAssertEqual(Tailnet.route(mode: .embedded, origin: "https://polyforge.tail0000.ts.net", suffix: nil), .embeddedTailnet)
        XCTAssertEqual(Tailnet.route(mode: .embedded, origin: "http://100.101.102.103:30080", suffix: nil), .embeddedTailnet)
        XCTAssertEqual(Tailnet.route(mode: .embedded, origin: "http://203.0.113.10:30080", suffix: nil), .direct)
        XCTAssertEqual(Tailnet.route(mode: .embedded, origin: "http://station.tse2e.test", suffix: nil), .direct, "suffix not learned yet")
        XCTAssertEqual(Tailnet.route(mode: .embedded, origin: "http://station.tse2e.test", suffix: "tse2e.test"), .embeddedTailnet)
        XCTAssertEqual(Tailnet.route(mode: .phoneApp, origin: "https://polyforge.tail0000.ts.net", suffix: nil), .direct,
                       "fallback: the Tailscale app's VPN carries it, the app uses the system network")
    }

    func testAllowlistsSplitByRoute() {
        let a = Tailnet.allowlists(mode: .embedded, origins: ["http://203.0.113.10:30080", "https://b.tail1.ts.net", "http://100.64.0.7:30080",
                                                             "https://a.tail1.ts.net", "https://a.tail1.ts.net", "garbage"], suffix: nil)
        XCTAssertEqual(a.tailnet, "100.64.0.7:30080,a.tail1.ts.net:443,b.tail1.ts.net:443")
        XCTAssertEqual(a.direct, "203.0.113.10:30080")
        let p = Tailnet.allowlists(mode: .phoneApp, origins: ["https://a.tail1.ts.net", "http://10.0.0.1"], suffix: nil)
        XCTAssertEqual(p.tailnet, "")
        XCTAssertEqual(p.direct, "10.0.0.1:80,a.tail1.ts.net:443")
    }

    func testProxyEndpoint() {
        XCTAssertEqual(Tailnet.proxyEndpoint("127.0.0.1:4711")?.port, 4711)
        XCTAssertNil(Tailnet.proxyEndpoint(""))
        XCTAssertNil(Tailnet.proxyEndpoint("0.0.0.0:4711"), "only loopback")
        XCTAssertNil(Tailnet.proxyEndpoint("127.0.0.1:0"))
    }

    func testAdminConsole() {
        XCTAssertEqual(Tailnet.adminURL(control: ""), Tailnet.adminDefault)
        XCTAssertEqual(Tailnet.adminURL(control: "https://hs.example/"), "https://hs.example/admin")
    }

    func testKeyExpiryWarnsSevenDaysAhead() {
        let now = Int64(Tailnet.parseRFC3339("2026-12-02T12:00:00Z")!.timeIntervalSince1970 * 1000)
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: ""), .none)
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: "2027-05-31T00:00:00Z"), .none)
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: "2026-12-05T12:00:00Z"), .soon(days: 3))
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: "2026-12-09T12:00:00Z"), .soon(days: 7))
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: "2026-12-09T12:00:01Z"), .none)
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: "2026-12-02T13:00:00Z"), .soon(days: 1), "part of a day counts")
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: "2026-12-01T00:00:00Z"), .expired)
        XCTAssertEqual(Tailnet.expiry(nowMs: now, keyExpiry: "garbage"), .none)
        XCTAssertTrue(Tailnet.expiryText(.soon(days: 3))!.contains("3 天后到期"))
        XCTAssertNil(Tailnet.expiryText(.none))
    }

    func testGatesFollowTheBackendState() {
        XCTAssertEqual(Tailnet.gate(started: true, state: "Running", authURL: "", keyExpired: false, startError: nil, control: ""), .ready)
        XCTAssertEqual(Tailnet.gate(started: true, state: "NeedsLogin", authURL: "https://login.tailscale.com/a/x", keyExpired: false, startError: nil, control: ""),
                       .needsLogin(url: "https://login.tailscale.com/a/x", expired: false))
        XCTAssertEqual(Tailnet.gate(started: true, state: "NeedsMachineAuth", authURL: "", keyExpired: false, startError: nil, control: ""),
                       .needsApproval(adminURL: Tailnet.adminDefault))
        XCTAssertEqual(Tailnet.gate(started: true, state: "Starting", authURL: "", keyExpired: false, startError: nil, control: ""), .starting)
        XCTAssertEqual(Tailnet.gate(started: false, state: "Stopped", authURL: "", keyExpired: false, startError: nil, control: ""), .starting)
        guard case .failed(let m) = Tailnet.gate(started: false, state: "NoState", authURL: "", keyExpired: false, startError: "boom", control: "") else { return XCTFail() }
        XCTAssertTrue(m.contains("iPhone 上的 Tailscale App"))
        XCTAssertTrue(Tailnet.gateText(.needsApproval(adminURL: "")).hasPrefix("等待管理员批准"))
        XCTAssertTrue(Tailnet.gateText(.needsLogin(url: "", expired: true)).contains("到期"))
    }

    func testD2Hint() {
        let host = "对外访问只放行此主机登录的 Tailscale 账号。"
        let h = Tailnet.d2Hint(hostSays: host, loginName: "alice@example.com")
        XCTAssertTrue(h.hasPrefix(host))
        XCTAssertTrue(h.contains("alice@example.com"))
        XCTAssertTrue(h.contains("退出登录"))
        // The host's page as its 设置 names it since polyforge#314 (no 常规 group).
        XCTAssertTrue(h.contains("「设置 → 主机 → 对外访问」") && !h.contains("常规"))
        XCTAssertTrue(Tailnet.d2Hint(hostSays: "", loginName: nil).hasPrefix("主机拒绝了这台 iPhone 的 Tailscale 账号"))
    }

    func testNodeNames() {
        XCTAssertEqual(Tailnet.nodeName("", model: "iPhone"), "polyforge-iphone")
        XCTAssertEqual(Tailnet.nodeName(nil, model: nil), "polyforge-iphone")
        XCTAssertEqual(Tailnet.nodeName("  My Phone!! ", model: "x"), "my-phone")
        XCTAssertEqual(Tailnet.nodeName(String(repeating: "a", count: 100), model: nil).count, 63)
        XCTAssertEqual(Tailnet.nodeName("---", model: nil), "polyforge-iphone")
    }

    func testSettingsDefaultsAndValidation() {
        let kv = MemoryKeyValueStore()
        let s = AppSettings(kv)
        XCTAssertEqual(s.tsMode, .embedded, "I3: 内置 by default")
        kv.set("tailscaleMode", "bogus")
        XCTAssertEqual(s.tsMode, .embedded)
        s.tsMode = .phoneApp
        XCTAssertEqual(kv.string("tailscaleMode"), "phone-app")
        XCTAssertEqual(s.backgroundGraceSec, 600, "AND4: 10 min default")
        s.backgroundGraceSec = 77
        XCTAssertEqual(s.backgroundGraceSec, 600, "only the offered choices")
        s.backgroundGraceSec = 30
        XCTAssertEqual(s.backgroundGraceSec, 30)
        s.tsControl = "  https://hs.example  "
        XCTAssertEqual(s.tsControl, "https://hs.example")
        s.tsSuffix = ""
        XCTAssertNil(s.tsSuffix)
    }

    func testBackgroundCloseDelay() {
        XCTAssertEqual(BackgroundPolicy.closeDelay(graceSec: 600, remaining: 30), 25, "iOS's background time wins, 5 s margin")
        XCTAssertEqual(BackgroundPolicy.closeDelay(graceSec: 0, remaining: 30), 0)
        XCTAssertEqual(BackgroundPolicy.closeDelay(graceSec: 30, remaining: .infinity), 30, "remaining is infinite in the foreground")
        XCTAssertEqual(BackgroundPolicy.closeDelay(graceSec: 600, remaining: 2), 0)
    }
}

/// A NodeBridge for tests: records calls, answers like tsbridge.
final class FakeNode: NodeBridge, @unchecked Sendable {
    let lock = NSLock()
    var calls: [String] = []
    var targets = "", direct = ""
    var failStart = false
    var probeOK = true
    func rec(_ s: String) { lock.lock(); calls.append(s); lock.unlock() }
    func start(dir: String, hostname: String, controlURL: String) throws {
        rec("start \(hostname) \(controlURL)")
        if failStart { throw NSError(domain: "tsbridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "boom"]) }
    }
    func close() throws { rec("close") }
    func login() throws { rec("login") }
    func logout() throws { rec("logout") }
    func proxyAddr() -> String { "127.0.0.1:4711" }
    func proxyCredential() -> (user: String, password: String) { ("u", "p") }
    func setTargets(_ csv: String) { lock.lock(); targets = csv; lock.unlock() }
    func setDirectTargets(_ csv: String) { lock.lock(); direct = csv; lock.unlock() }
    func fetch(_ m: String, _ u: String, _ h: String, _ b: Data?, _ t: Int64) -> String { rec("fetch \(u)"); return #"{"status":200,"headers":{},"body":"{}"}"# }
    func fetchDirect(_ m: String, _ u: String, _ h: String, _ b: Data?, _ t: Int64) -> String { rec("direct \(u)"); return #"{"kind":"unreachable","error":"dial tcp: refused"}"# }
    func probeTarget(_ hp: String, _ t: Int64) -> String { rec("probe \(hp)"); return probeOK ? #"{"ok":true,"ms":12,"attempts":1}"# : #"{"ok":false,"ms":9000,"attempts":4,"err":"i/o timeout"}"# }
    func closeProxyTunnels(_ why: String) -> Int64 { rec("closeTunnels \(why)"); return 1 }
    func networkChanged(_ iface: String) { rec("networkChanged \(iface)") }
    func nodeJSON() -> String { "{}" }
    func statusJSON() -> String { "{}" }
    func proxyEventsJSON() -> String { "[]" }
}

final class EmbeddedNodeTests: XCTestCase {
    func testStartsOnlyInEmbeddedModeAndKeepsAllowlists() async {
        let f = FakeNode()
        let s = AppSettings(MemoryKeyValueStore())
        let n = EmbeddedNode(bridge: f, settings: s, dir: "/tmp/x", model: "iPhone", sleep: { _ in })
        await n.setOrigins(["https://a.tail1.ts.net", "http://10.0.0.5:30190"], pairing: "http://100.64.0.9:30080")
        XCTAssertEqual(f.targets, "100.64.0.9:30080,a.tail1.ts.net:443")
        XCTAssertEqual(f.direct, "10.0.0.5:30190")
        await n.start()
        await n.start()
        XCTAssertEqual(f.calls.filter { $0.hasPrefix("start") }, ["start polyforge-iphone "], "idempotent")
        await n.stop()
        XCTAssertEqual(f.calls.last, "close")
        s.tsMode = .phoneApp
        await n.start()
        XCTAssertEqual(f.calls.filter { $0.hasPrefix("start") }.count, 1, "fallback mode never starts the node")
    }

    func testLearnsSuffixAndRoutesItsNames() async {
        let f = FakeNode()
        let s = AppSettings(MemoryKeyValueStore())
        let n = EmbeddedNode(bridge: f, settings: s, dir: "/tmp/x", model: "iPhone", sleep: { _ in })
        await n.setOrigins(["http://station.tse2e.test"])
        XCTAssertEqual(f.targets, "")
        await n.onState(state: "Running", authURL: "", infoJSON: #"{"state":"Running","loginName":"owner","magicDNSSuffix":"tse2e.test.","keyExpired":false}"#)
        XCTAssertEqual(s.tsSuffix, "tse2e.test")
        XCTAssertEqual(f.targets, "station.tse2e.test:80")
        let loginName = await n.node.loginName
        XCTAssertEqual(loginName, "owner")
    }

    func testAwaitReadyGates() async {
        let f = FakeNode()
        let s = AppSettings(MemoryKeyValueStore())
        let n = EmbeddedNode(bridge: f, settings: s, dir: "/tmp/x", model: "iPhone", sleep: { _ in await Task.yield() })
        let ready = Task { await n.awaitReady(timeoutMs: 60_000) }
        await n.onState(state: "Starting", authURL: "", infoJSON: "{}")
        await n.onState(state: "Running", authURL: "", infoJSON: "{}")
        let g = await ready.value
        XCTAssertEqual(g, .ready)
        await n.onState(state: "NeedsMachineAuth", authURL: "", infoJSON: "{}")
        let g2 = await n.awaitReady()
        XCTAssertEqual(g2, .needsApproval(adminURL: Tailnet.adminDefault))
        await n.onState(state: "NeedsLogin", authURL: "", infoJSON: "{}")
        let g3 = await n.awaitReady()
        XCTAssertEqual(g3, .needsLogin(url: "", expired: false), "no link after 4 s: the screen asks for one")
        await n.onState(state: "Starting", authURL: "", infoJSON: "{}")
        let g4 = await n.awaitReady(timeoutMs: 300)
        guard case .failed(let m) = g4 else { return XCTFail() }
        XCTAssertTrue(m.contains("超时"))
    }

    func testStartFailureIsAGate() async {
        let f = FakeNode()
        f.failStart = true
        let n = EmbeddedNode(bridge: f, settings: AppSettings(MemoryKeyValueStore()), dir: "/tmp/x", model: "iPhone", sleep: { _ in })
        let g = await n.awaitReady()
        guard case .failed(let m) = g else { return XCTFail("\(g)") }
        XCTAssertTrue(m.contains("启动失败"))
    }

    func testTransportsAndProbe() async throws {
        let f = FakeNode()
        let n = EmbeddedNode(bridge: f, settings: AppSettings(MemoryKeyValueStore()), dir: "/tmp/x", model: "iPhone", sleep: { _ in })
        let ok = try await n.transport(for: .embeddedTailnet).exchange(method: "GET", url: "https://a.tail1.ts.net/api/web-auth", headers: [:], body: nil, timeoutMs: 100)
        XCTAssertEqual(ok.status, 200)
        do {
            _ = try await n.transport(for: .direct).exchange(method: "GET", url: "http://10.0.0.5/api/web-auth", headers: [:], body: nil, timeoutMs: 100)
            XCTFail("expected unreachable")
        } catch let e as TransportError {
            XCTAssertEqual(e, .unreachable("dial tcp: refused"))
        }
        XCTAssertEqual(f.calls.suffix(2), ["fetch https://a.tail1.ts.net/api/web-auth", "direct http://10.0.0.5/api/web-auth"])
        let p = await n.probe("https://a.tail1.ts.net")
        XCTAssertTrue(p.ok)
        XCTAssertEqual(f.calls.last, "probe a.tail1.ts.net:443")
        let px = await n.proxy()
        XCTAssertEqual(px?.port, 4711)
    }
}
