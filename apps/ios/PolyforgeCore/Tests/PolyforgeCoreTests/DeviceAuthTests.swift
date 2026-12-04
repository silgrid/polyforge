import XCTest
@testable import PolyforgeCore

/// Pairing client and device logins against FakeHost (port of the Android DeviceAuthTest/HostApiTest, plus the iOS
/// platform and the 503 case).
final class DeviceAuthTests: XCTestCase {
    final class Env: @unchecked Sendable {
        let hosts: HostStore
        let creds = MemoryCredentialStore()
        let cookies = RecordingCookies()
        var fakes: [String: FakeHost] = [:]
        lazy var auth = DeviceAuth(hosts: hosts, creds: creds, cookies: cookies, deviceName: { "iPhone 16" },
                                   api: { [unowned self] o in HostAPI(origin: o, transport: self.fakes[o] ?? FakeHost(origin: o)) }, now: { 1000 })
        init(_ hosts: [FakeHost]) {
            self.hosts = HostStore(file: tempDir().appendingPathComponent("hosts.json"))
            for h in hosts { fakes[h.origin] = h }
        }
    }

    func paired(_ r: DeviceAuth.Paired, file: StaticString = #filePath, line: UInt = #line) throws -> PairedHost {
        switch r {
        case .ok(let h, _): return h
        case .failed(let f): XCTFail("pair failed: \(f.message)", file: file, line: line); throw XCTSkip()
        }
    }

    func failure(_ r: DeviceAuth.Paired) -> HostFailure? { if case .failed(let f) = r { return f }; return nil }

    func testPairStoresCredentialAndCookieWithPlatformIOS() async throws {
        let h = FakeHost()
        let e = Env([h])
        let host = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        XCTAssertEqual(host.origin, h.origin)
        XCTAssertEqual(e.creds.load(host.id)?.deviceId, host.deviceId)
        XCTAssertEqual(e.cookies.all, ["put \(h.origin) pi_web_session"], "the claim's cookie is the page's first")
        let claim = h.locked { h.seen.first { $0.path == "/api/devices/claim" } }
        XCTAssertTrue(claim?.body.contains("\"platform\":\"ios\"") ?? false)
        XCTAssertFalse(claim?.headers.keys.contains("Origin") ?? true, "a native client sends no Origin")
        guard case .ok = await e.auth.login(host.id) else { return XCTFail("login") }
        // A second scan of the same host replaces the device, keeps the entry and its data store.
        let again = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        XCTAssertEqual(again.id, host.id)
        XCTAssertEqual(again.storeId, host.storeId)
        XCTAssertEqual(e.hosts.all().count, 1)
    }

    func testTwoHostsOnOneIPKeepSeparateDataStores() async throws {
        let a = FakeHost(origin: "http://10.0.0.5:30190"), b = FakeHost(origin: "http://10.0.0.5:30191")
        let e = Env([a, b])
        let ha = try paired(await e.auth.pair(Origins.pairingLink(a.pairingURL(a.ticket()))!))
        let hb = try paired(await e.auth.pair(Origins.pairingLink(b.pairingURL(b.ticket()))!))
        XCTAssertNotEqual(ha.id, hb.id)
        XCTAssertNotEqual(ha.storeId, hb.storeId, "plan-ios §2.3.3: one WKWebsiteDataStore per host")
        XCTAssertEqual(ha.name, "10.0.0.5:30190")
    }

    func testUsedTicketAndOtherFailures() async throws {
        let h = FakeHost()
        let e = Env([h])
        let link = Origins.pairingLink(h.pairingURL(h.ticket()))!
        _ = try paired(await e.auth.pair(link))
        let e2 = Env([h])
        do { let r = await e2.auth.pair(link); XCTAssertEqual(failure(r), .pairingInvalid) }
        XCTAssertTrue(e2.hosts.all().isEmpty)
        // A ticket the host made for its other address (ts.net), presented at this one: refused, ticket kept.
        let other = Origins.pairingLink(h.pairingURL(h.ticket(for: "https://pf.tail1.ts.net")))!
        do { let r = await e2.auth.pair(other); XCTAssertEqual(failure(r), .originMismatch) }
        h.locked { h.full = true }
        do { let r = await e2.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!); XCTAssertEqual(failure(r), .devicesFull) }
    }

    func testOriginMismatchKeepsTheTicket() async throws {
        let h = FakeHost()
        let e = Env([h])
        let t = h.ticket(for: "https://pf.tail1.ts.net")
        // The user's phone reaches the host at its http address with a code made for ts.net.
        let r = await HostAPI(origin: h.origin, transport: h).claim(ticket: t, name: "iPhone")
        guard case .failure(.originMismatch) = r else { return XCTFail("\(r)") }
        XCTAssertNotNil(h.locked { h.tickets[t] })
        _ = e
    }

    func testDev26HostDoesNotKnowIOS() async throws {
        let h = FakeHost(mode: .androidOnly)
        let e = Env([h])
        let r = await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!)
        let f = failure(r)
        XCTAssertEqual(f, .platformUnsupported)
        XCTAssertTrue(f!.message.contains("还不支持 iPhone"))
    }

    func testDev25HostIsTooOld() async throws {
        let h = FakeHost(mode: .legacy)
        let e = Env([h])
        do { let r = await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!); XCTAssertEqual(failure(r), .tooOld) }
    }

    func testDeviceLoginsNeverOverlap() async throws {
        let h = FakeHost()
        let e = Env([h])
        let host = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        h.loginDelayNs = 100_000_000
        let auth = e.auth
        let results = await withTaskGroup(of: Bool.self) { g -> [Bool] in
            for _ in 0..<4 { g.addTask { if case .ok = await auth.login(host.id) { return true }; return false } }
            var out: [Bool] = []
            for await r in g { out.append(r) }
            return out
        }
        XCTAssertEqual(results, [true, true, true, true])
        XCTAssertEqual(h.maxInFlight, 1, "AH §3.7.3: one device login at a time")
        XCTAssertEqual(h.locked { h.sessions.values.filter { $0 == host.deviceId }.count }, 1)
    }

    func testRevokedDeviceLosesCredentialAndDataStore() async throws {
        let h = FakeHost()
        let e = Env([h])
        let host = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        h.revokeAll()
        guard case .revoked(let rh, let msg) = await e.auth.login(host.id) else { return XCTFail("not revoked") }
        XCTAssertEqual(msg, "此设备已被主机移除，请重新扫码。")
        XCTAssertTrue(rh.revoked)
        XCTAssertNil(e.creds.load(host.id))
        XCTAssertTrue(e.hosts.get(host.id)!.revoked)
        XCTAssertEqual(e.cookies.all.last, "clear \(h.origin)")
        let n = h.locked { h.seen.count }
        guard case .revoked = await e.auth.login(host.id) else { return XCTFail() }
        XCTAssertEqual(h.locked { h.seen.count }, n, "a revoked host is not asked again")
        let back = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        XCTAssertFalse(back.revoked)
        guard case .ok = await e.auth.login(host.id) else { return XCTFail("after a new scan") }
    }

    func testUnreadableCredentialRevokes() async throws {
        let h = FakeHost()
        let e = Env([h])
        let host = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        e.creds.corrupt(host.id)
        guard case .revoked(_, let msg) = await e.auth.login(host.id) else { return XCTFail() }
        XCTAssertTrue(msg.contains("无法读取"))
    }

    func testOfflineRateLimitAnd503KeepTheCredential() async throws {
        let h = FakeHost()
        let e = Env([h])
        let host = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        h.locked { h.failures = 8 }
        guard case .failed(.rateLimited(42)) = await e.auth.login(host.id) else { return XCTFail("429") }
        h.locked { h.failures = 0; h.unavailable = true }
        guard case .failed(.unavailable) = await e.auth.login(host.id) else { return XCTFail("503") }
        h.locked { h.unavailable = false; h.offline = true }
        guard case .failed(.unreachable) = await e.auth.login(host.id) else { return XCTFail("offline") }
        XCTAssertNotNil(e.creds.load(host.id))
        XCTAssertFalse(e.hosts.get(host.id)!.revoked)
    }

    func testManualEntryDropsTheKeySession() async throws {
        let h = FakeHost()
        let e = Env([h])
        do { let r = await e.auth.pairWithKey(origin: h.origin, key: "nope"); XCTAssertEqual(failure(r), .wrongKey) }
        let host = try paired(await e.auth.pairWithKey(origin: h.origin, key: "host-key"))
        XCTAssertEqual(host.origin, h.origin)
        XCTAssertEqual(h.locked { Array(h.sessions.values) }, [host.deviceId], "only the device session is left")
        XCTAssertTrue(h.seenPaths.contains("DELETE /api/web-auth"))
        let file = try String(contentsOf: e.hosts.file, encoding: .utf8)
        XCTAssertFalse(file.contains("host-key"))
        XCTAssertFalse(file.contains(e.creds.load(host.id)!.credential), "hosts.json holds no secret")
    }

    func testRemoveTellsTheHostThenForgets() async throws {
        let h = FakeHost()
        let e = Env([h])
        let host = try paired(await e.auth.pair(Origins.pairingLink(h.pairingURL(h.ticket()))!))
        let told = await e.auth.remove(host.id)
        XCTAssertTrue(told)
        XCTAssertTrue(h.locked { h.devices.isEmpty })
        XCTAssertTrue(e.hosts.all().isEmpty)
        XCTAssertNil(e.creds.load(host.id))
        XCTAssertEqual(e.cookies.all.last, "clear \(h.origin)")
        // Unreachable host: removed from the phone anyway, reported as not told.
        let h2 = FakeHost(origin: "http://10.0.0.6:30190")
        let e2 = Env([h2])
        let host2 = try paired(await e2.auth.pair(Origins.pairingLink(h2.pairingURL(h2.ticket()))!))
        h2.locked { h2.offline = true }
        let told2 = await e2.auth.remove(host2.id)
        XCTAssertFalse(told2)
        XCTAssertTrue(e2.hosts.all().isEmpty)
    }

    func testProbeAndNotPolyforge() async {
        let h = FakeHost()
        guard case .success(let p) = await HostAPI(origin: h.origin, transport: h).probe() else { return XCTFail() }
        XCTAssertFalse(p.authenticated)
        struct NotPF: HTTPTransport {
            func exchange(method: String, url: String, headers: [String: String], body: Data?, timeoutMs: Int) async throws -> RawReply {
                RawReply(status: 200, headers: [:], body: "<html>")
            }
        }
        guard case .failure(.notPolyforge(200)) = await HostAPI(origin: "http://x", transport: NotPF()).probe() else { return XCTFail() }
        struct TLS: HTTPTransport {
            func exchange(method: String, url: String, headers: [String: String], body: Data?, timeoutMs: Int) async throws -> RawReply { throw TransportError.tls }
        }
        guard case .failure(.tls) = await HostAPI(origin: "https://x", transport: TLS()).probe() else { return XCTFail() }
    }

    func testDeviceNames() {
        XCTAssertEqual(DeviceName.clean("", model: "iPhone"), "iPhone")
        XCTAssertEqual(DeviceName.clean("  我的 iPhone\n", model: "iPhone"), "我的 iPhone")
        XCTAssertEqual(DeviceName.clean(String(repeating: "x", count: 80), model: "iPhone").count, 64)
        XCTAssertEqual(DeviceName.clean("\u{7}", model: ""), "iPhone")
    }

    func testCredentialEncoding() {
        let c = DeviceCredential(deviceId: "0123456789abcdef", credential: String(repeating: "a", count: 43))
        XCTAssertEqual(DeviceCredential.decode(c.encoded()), c)
        XCTAssertNil(DeviceCredential.decode(Data("{\"v\":2}".utf8)))
        XCTAssertFalse(String(describing: c).contains(c.credential))
    }
}

