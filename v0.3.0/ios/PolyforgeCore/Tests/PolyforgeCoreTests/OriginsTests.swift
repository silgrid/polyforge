import XCTest
@testable import PolyforgeCore

/// Port of the Android OriginsTest (same cases) plus the iOS-only QR classification (QRLABEL).
final class OriginsTests: XCTestCase {
    let t = String(repeating: "A", count: 20) + "b_-" + String(repeating: "9", count: 20) // 43 base64url characters

    func testOrigins() {
        XCTAssertEqual(Origins.origin("http://34.84.200.247:30080/app/"), "http://34.84.200.247:30080")
        XCTAssertEqual(Origins.origin("https://Host.tail1.ts.net:443/app/"), "https://host.tail1.ts.net")
        XCTAssertEqual(Origins.origin("http://h.example:80"), "http://h.example")
        XCTAssertEqual(Origins.origin("http://[fd7a:115c:a1e0::1]:8080/"), "http://[fd7a:115c:a1e0::1]:8080")
        XCTAssertEqual(Origins.origin("  https://pf.tail1.ts.net  "), "https://pf.tail1.ts.net")
        for bad in ["ftp://h/", "http://u:p@h/", "http://999.1.1.1/", "http://bad_host/", "javascript:alert(1)", "http://h:0/",
                    "http://h:65536/", "http://h:/", "http://01.2.3.4/", "http://h.example./", "", "http://", "http://-a.example/"] {
            XCTAssertNil(Origins.origin(bad), bad)
        }
        XCTAssertNil(Origins.origin(nil))
    }

    func testTargets() {
        XCTAssertEqual(Origins.target("https://pf.tail1.ts.net")?.hostPort, "pf.tail1.ts.net:443")
        XCTAssertEqual(Origins.target("http://10.0.0.1")?.hostPort, "10.0.0.1:80")
        XCTAssertEqual(Origins.target("http://[fd7a::1]:8080")?.hostPort, "[fd7a::1]:8080")
        XCTAssertEqual(Origins.target("http://[fd7a::1]:8080")?.host, "fd7a::1")
    }

    func testManualEntry() {
        XCTAssertEqual(Origins.manualOrigin("34.84.200.247:30080"), "http://34.84.200.247:30080")
        XCTAssertEqual(Origins.manualOrigin(" http://34.84.200.247:30080/app/ "), "http://34.84.200.247:30080")
        XCTAssertEqual(Origins.manualOrigin("https://pf.tail1.ts.net/"), "https://pf.tail1.ts.net")
        XCTAssertEqual(Origins.manualOrigin("http://h/app"), "http://h")
        for bad in ["http://h/other", "http://h/app/?x=1", "http://h/#frag", "h h", "", "http://h/app/?"] {
            XCTAssertNil(Origins.manualOrigin(bad), bad)
        }
        XCTAssertEqual(Origins.displayName("http://10.0.0.1:30191"), "10.0.0.1:30191", "two hosts on one IP get different names")
        XCTAssertEqual(Origins.displayName("https://pf.tail1.ts.net"), "pf.tail1.ts.net")
    }

    func testPairingLinkStrict() throws {
        let l = try XCTUnwrap(Origins.pairingLink("http://34.84.200.247:30080/app/pair#v1.\(t)"))
        XCTAssertEqual(l.origin, "http://34.84.200.247:30080")
        XCTAssertEqual(l.ticket, t)
        XCTAssertFalse(String(describing: l).contains(t), "the ticket never reaches description")
        XCTAssertEqual(Origins.pairingLink("https://pf.tail1.ts.net/app/pair#v1.\(t)")?.origin, "https://pf.tail1.ts.net")
        let bad = [
            "http://h/app/pair#v1.\(t.dropLast())", "http://h/app/pair#v1.\(t)=", "http://h/app/pair#v2.\(t)", "http://h/app/pair?x#v1.\(t)",
            "http://u@h/app/pair#v1.\(t)", "http://h/app/pair/#v1.\(t)", "http://h/app/#v1.\(t)", "polyforge://pair/\(t)",
            "HTTP://h/app/pair#v1.\(t)", "http://H/app/pair#v1.\(t)", "http://h/app/pair#v1.\(t)\n", "file:///app/pair#v1.\(t)",
            "http://h:0/app/pair#v1.\(t)", "http://h.example./app/pair#v1.\(t)", "", "not a url", " http://h/app/pair#v1.\(t)",
        ]
        for b in bad { XCTAssertNil(Origins.pairingLink(b), b) }
    }

    func testCleartextBadge() {
        XCTAssertTrue(Origins.isCleartext("http://34.84.200.247:30080"))
        XCTAssertTrue(Origins.isCleartext("http://192.168.1.5:30141"))
        XCTAssertFalse(Origins.isCleartext("https://34.84.200.247"))
        XCTAssertFalse(Origins.isCleartext("http://100.101.102.103:30141"), "tailnet IP: WireGuard")
        XCTAssertFalse(Origins.isCleartext("http://pf.tail1.ts.net"), "tailnet name")
        XCTAssertTrue(Origins.isCleartext("http://100.128.0.1"), "outside 100.64/10")
        XCTAssertTrue(Origins.isCleartext("http://station.tse2e.test"))
        XCTAssertFalse(Origins.isCleartext("http://station.tse2e.test", suffix: "tse2e.test"), "the tailnet's MagicDNS suffix")
        XCTAssertFalse(Origins.isTailnet("http://station.xtse2e.test", suffix: "tse2e.test"), "suffix matches whole labels")
    }

    func testNavigationStaysOnTheActiveHostsApp() {
        let o = "http://172.31.226.1:30190"
        XCTAssertTrue(Origins.allowsAppNavigation(active: o, url: "\(o)/app/"))
        XCTAssertTrue(Origins.allowsAppNavigation(active: o, url: "\(o)/app/sessions?x=1#y"))
        XCTAssertFalse(Origins.allowsAppNavigation(active: o, url: "http://172.31.226.1:30191/app/"), "other port, same IP")
        XCTAssertFalse(Origins.allowsAppNavigation(active: o, url: "https://172.31.226.1:30190/app/"), "https of the same host")
        XCTAssertFalse(Origins.allowsAppNavigation(active: o, url: "\(o)/api/web-auth"))
        XCTAssertFalse(Origins.allowsAppNavigation(active: o, url: "\(o)/app%2f..%2fapi"))
        XCTAssertFalse(Origins.allowsAppNavigation(active: o, url: "\(o)/app/..%5Capi"))
        XCTAssertFalse(Origins.allowsAppNavigation(active: o, url: "http://u@172.31.226.1:30190/app/"))
        XCTAssertFalse(Origins.allowsAppNavigation(active: nil, url: "\(o)/app/"))
        XCTAssertTrue(Origins.externalAllowed("https://github.com/x"))
        XCTAssertFalse(Origins.externalAllowed("javascript:alert(1)"))
        XCTAssertFalse(Origins.externalAllowed("file:///etc/passwd"))
        XCTAssertFalse(Origins.externalAllowed("tel:123"))
    }

    func testScannedCodes() {
        XCTAssertEqual(ScannedCode.classify("https://pf.tail1.ts.net/app/pair#v1.\(t)"),
                       .pairing(Origins.PairingLink(origin: "https://pf.tail1.ts.net", ticket: t)))
        // QRLABEL: the 「对外访问」 address QR is the page's URL, not a pairing code.
        XCTAssertEqual(ScannedCode.classify("https://pf.tail1.ts.net/app/"), .hostAddress(origin: "https://pf.tail1.ts.net"))
        XCTAssertEqual(ScannedCode.classify("http://34.84.200.247:30080"), .hostAddress(origin: "http://34.84.200.247:30080"))
        XCTAssertEqual(ScannedCode.classify("http://34.84.200.247:30080/app/pair#v1.short"), .brokenPairing)
        XCTAssertEqual(ScannedCode.classify("https://example.com/other"), .other)
        XCTAssertEqual(ScannedCode.classify("WIFI:S:x;T:WPA;P:y;;"), .other)
        XCTAssertTrue(ScannedCode.hostAddressHint.hasPrefix("这是主机网址"))
        XCTAssertTrue(ScannedCode.hostAddressHint.contains("添加手机"))
    }
}
