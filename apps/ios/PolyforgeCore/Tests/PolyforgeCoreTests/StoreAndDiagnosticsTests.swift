import XCTest
@testable import PolyforgeCore

final class StoreAndDiagnosticsTests: XCTestCase {
    func host(_ origin: String, id: String = HostStore.newId(), opened: Int64 = 0) -> PairedHost {
        PairedHost(id: id, name: Origins.displayName(origin), origin: origin, deviceId: "0123456789abcdef", deviceName: "iPhone", addedAt: 1, lastOpenedAt: opened)
    }

    func testHostStorePersistsAndReplacesByOrigin() throws {
        let f = tempDir().appendingPathComponent("sub/hosts.json")
        let s = HostStore(file: f)
        XCTAssertFalse(s.existedAtStart, "fresh install: the app clears leftover Keychain items")
        final class Count: @unchecked Sendable { var n = 0 }
        let wrote = Count()
        s.afterWrite = { _ in wrote.n += 1 }
        let a = try s.put(host("http://10.0.0.5:30190", opened: 5))
        let b = try s.put(host("http://10.0.0.5:30191", opened: 9))
        let a2 = try s.put(host("http://10.0.0.5:30190"))
        XCTAssertEqual(a2.id, a.id, "same origin keeps the id")
        XCTAssertEqual(a2.storeId, a.storeId, "and the data store")
        XCTAssertEqual(s.all().count, 2)
        XCTAssertEqual(wrote.n, 3)
        XCTAssertEqual(s.lastOpened()?.id, b.id)
        try s.update(b.id) { $0.revoked = true }
        XCTAssertNil(s.lastOpened(), "a revoked host is not reopened; a2 has lastOpenedAt 0")
        let again = HostStore(file: f)
        XCTAssertTrue(again.existedAtStart)
        XCTAssertEqual(again.all().map(\.origin).sorted(), ["http://10.0.0.5:30190", "http://10.0.0.5:30191"])
        XCTAssertEqual(again.get(b.id)?.revoked, true)
        try again.remove(a.id)
        XCTAssertEqual(HostStore(file: f).all().count, 1)
    }

    func testHostStoreIgnoresBadFiles() throws {
        let f = tempDir().appendingPathComponent("hosts.json")
        try Data("{\"version\":2,\"hosts\":[]}".utf8).write(to: f)
        XCTAssertEqual(HostStore(file: f).all().count, 0)
        try Data("garbage".utf8).write(to: f)
        XCTAssertEqual(HostStore(file: f).all().count, 0)
        let id = HostStore.newId()
        XCTAssertEqual(id.count, 16)
        XCTAssertTrue(id.allSatisfy { $0.isHexDigit && !$0.isUppercase })
    }

    func testScrubRemovesSecrets() {
        let secret = String(repeating: "Z", count: 43)
        let s = "claim https://h/app/pair#v1.\(secret) cookie pi_web_session=\(secret); Path=/ login https://login.tailscale.com/a/abc123 Proxy-Authorization: Basic dTpw cred \(secret)"
        let out = Diagnostics.scrub(s)
        XCTAssertFalse(out.contains(secret))
        XCTAssertFalse(out.contains("abc123"))
        XCTAssertFalse(out.contains("dTpw"))
        XCTAssertTrue(out.contains("#v1.…"))
        let json = Diagnostics.json(["nested": ["a": "pi_web_session=\(secret)"], "n": 1])
        XCTAssertFalse(json.contains(secret))
        XCTAssertTrue(json.contains("\"n\" : 1"))
        let ring = Diagnostics.Ring(cap: 3)
        for i in 0..<5 { ring.add("line \(i) \(secret)") }
        XCTAssertEqual(ring.all().count, 3)
        XCTAssertFalse(ring.all().joined().contains(secret))
    }

    func testCheckItems() {
        XCTAssertEqual(CheckItem(id: "x", ok: true).dict["result"] as? String, "pass")
        XCTAssertEqual(CheckItem(id: "x", ok: nil).dict["result"] as? String, "skip")
    }

    func testInterfacesFromGetifaddrs() throws {
        let list = NetworkInterfaces.current()
        let lo = try XCTUnwrap(list.first { $0.loopback }, "a loopback interface")
        XCTAssertTrue(lo.addrs.contains { $0.ip == "127.0.0.1" && $0.prefixLen == 8 } || lo.addrs.contains { $0.ip == "::1" })
        let json = NetworkInterfaces.json(list)
        let arr = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: Any]])
        // ifaces.go ifaceJSON keys
        XCTAssertEqual(Set(arr[0].keys), ["name", "index", "mtu", "up", "loopback", "pointToPoint", "multicast", "addrs"])
        XCTAssertEqual(NetworkInterfaces.prefixLen([255, 255, 240, 0]), 20)
        XCTAssertEqual(NetworkInterfaces.prefixLen([255, 255, 255, 255]), 32)
        XCTAssertEqual(NetworkInterfaces.prefixLen([0, 0, 0, 0]), 0)
    }

    func testLicenses() {
        let j = #"{"modules":[{"name":"tailscale.com","version":"v1.104.7","license":"BSD-3-Clause","files":[{"name":"LICENSE","text":"BSD\n"},{"name":"PATENTS","text":"P"}]},{"name":"Go","version":"go1.27.4","license":"BSD-3-Clause","files":[{"name":"LICENSE","text":"G"}]}]}"#
        let l = Licenses.parse(goJSON: Data(j.utf8))
        XCTAssertEqual(l.map(\.name), ["Go", "tailscale.com"])
        XCTAssertTrue(l[1].text.contains("── PATENTS ──"))
        XCTAssertEqual(l[0].text, "G")
        XCTAssertEqual(Licenses.parse(goJSON: Data("x".utf8)), [])
    }

    func testAsyncLockIsFIFOAndExclusive() async {
        let lock = AsyncLock()
        final class Box: @unchecked Sendable {
            let l = NSLock(); var inside = 0; var max = 0; var order: [Int] = []
            func enter(_ i: Int) { l.lock(); inside += 1; max = Swift.max(max, inside); order.append(i); l.unlock() }
            func leave() { l.lock(); inside -= 1; l.unlock() }
        }
        let b = Box()
        await withTaskGroup(of: Void.self) { g in
            for i in 0..<5 {
                g.addTask {
                    await lock.run {
                        b.enter(i)
                        try? await Task.sleep(nanoseconds: 10_000_000)
                        b.leave()
                    }
                }
            }
        }
        XCTAssertEqual(b.max, 1)
        XCTAssertEqual(b.order.count, 5)
    }
}
