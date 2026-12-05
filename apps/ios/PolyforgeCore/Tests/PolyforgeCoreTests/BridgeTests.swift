import XCTest
@testable import PolyforgeCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class BridgeTests: XCTestCase {
    func testMessages() {
        XCTAssertEqual(Bridge.parse(["t": "hello"]), .hello)
        XCTAssertEqual(Bridge.parse(["t": "onBack"]), .onBack)
        XCTAssertEqual(Bridge.parse(["t": "reauth"]), .reauth)
        XCTAssertEqual(Bridge.parse(["t": "theme", "value": "dark"]), .theme("dark"))
        XCTAssertNil(Bridge.parse(["t": "theme", "value": "purple"]))
        XCTAssertNil(Bridge.parse(["t": "workstations.list"]))
        XCTAssertNil(Bridge.parse("reauth"))
        XCTAssertNil(Bridge.parse(["t": "reauth", "a": 1, "b": 2]))
    }

    /// M-BRIDGE: saveFile and share as a header (a host route's URL, or bytes in base64 chunks and an end), a text, the clipboard.
    func testFileMessages() {
        let url = "http://10.0.0.5:30190/api/sessions/s/file-download?path=a.txt"
        XCTAssertEqual(Bridge.parse(["t": "save", "id": 3, "url": url, "name": "a.txt", "mime": ""]),
                       .transfer(.init(kind: .save, id: 3, name: "a.txt", mime: "", url: url, text: nil)))
        XCTAssertEqual(Bridge.parse(["t": "save", "id": 4, "name": "image.svg", "mime": "image/svg+xml"]),
                       .transfer(.init(kind: .save, id: 4, name: "image.svg", mime: "image/svg+xml", url: nil, text: nil)))
        XCTAssertEqual(Bridge.parse(["t": "share", "id": 5, "name": "p.png", "mime": "image/png"]),
                       .transfer(.init(kind: .shareFile, id: 5, name: "p.png", mime: "image/png", url: nil, text: nil)))
        XCTAssertEqual(Bridge.parse(["t": "share", "id": 6, "text": "你好"]),
                       .transfer(.init(kind: .shareText, id: 6, name: "", mime: "text/plain", url: nil, text: "你好")))
        XCTAssertNil(Bridge.parse(["t": "share", "id": 6, "text": String(repeating: "x", count: Bridge.maxText + 1)]), "text too long")
        XCTAssertNil(Bridge.parse(["t": "save", "name": "a", "mime": ""]), "no id")
        XCTAssertNil(Bridge.parse(["t": "save", "id": 3, "name": "a"]), "no mime")
        XCTAssertNil(Bridge.parse(["t": "save", "id": 3, "url": 7, "name": "a", "mime": ""]), "a url that is no string")
        XCTAssertNil(Bridge.parse(["t": "save", "id": 3, "name": "a", "mime": "", "extra": 1]))
        XCTAssertEqual(Bridge.parse(["t": "chunk", "id": 4, "data": "PHN2Zy8+"]), .chunk(id: 4, data: Data("<svg/>".utf8)))
        XCTAssertNil(Bridge.parse(["t": "chunk", "id": 4, "data": "@@"]), "not base64")
        XCTAssertNil(Bridge.parse(["t": "chunk", "id": 4, "data": String(repeating: "A", count: (Bridge.chunkBytes / 3 + 2) * 4)]), "over a chunk")
        XCTAssertEqual(Bridge.parse(["t": "end", "id": 4, "size": 6]), .end(id: 4, size: 6))
        XCTAssertNil(Bridge.parse(["t": "end", "id": 4, "size": -1]))
        XCTAssertEqual(Bridge.parse(["t": "clipboard"]), .clipboard)
        XCTAssertNil(Bridge.parse(["t": "clipboard", "x": 1]))
    }

    func testHostMessages() {
        XCTAssertEqual(Bridge.parse(["t": "hosts"]), .hosts)
        XCTAssertEqual(Bridge.parse(["t": "hostList"]), .hostList)
        XCTAssertEqual(Bridge.parse(["t": "switch", "host": "bbbbbbbbbbbbbbbb"]), .switchHost("bbbbbbbbbbbbbbbb"))
        XCTAssertNil(Bridge.parse(["t": "switch", "host": 7]))
        XCTAssertNil(Bridge.parse(["t": "switch", "host": String(repeating: "x", count: 65)]))
        XCTAssertNil(Bridge.parse(["t": "hosts", "x": 1]))
    }

    /// The page's host switcher (owner 12-05 「乙」): the list it sees, what a switch does first, a failed switch's reason.
    func testHostSwitch() {
        let a = PairedHost(id: "aaaaaaaaaaaaaaaa", name: "家里", origin: "http://192.168.1.5:30190", deviceId: "d1", deviceName: "iPhone", addedAt: 1)
        let b = PairedHost(id: "bbbbbbbbbbbbbbbb", name: "pf.tail1.ts.net", origin: "https://pf.tail1.ts.net", deviceId: "d2", deviceName: "iPhone", addedAt: 1)
        let c = PairedHost(id: "cccccccccccccccc", name: "旧主机", origin: "http://10.0.0.8:30190", deviceId: "d3", deviceName: "iPhone", addedAt: 1, revoked: true)
        let rows = HostSwitch.list([a, b, c], looks: [b.id: .offline("连不上主机（超时）。"), c.id: .online], current: a.id)
        XCTAssertEqual(rows.map { $0["id"] as? String }, [a.id, b.id, c.id])
        XCTAssertEqual(rows.map { $0["status"] as? String }, ["online", "offline", "revoked"])
        XCTAssertEqual(rows.map { $0["current"] as? Bool }, [true, false, false])
        XCTAssertEqual(rows[1]["detail"] as? String, "连不上主机（超时）。")
        XCTAssertNil(rows[2]["detail"])
        XCTAssertEqual(HostSwitch.list([b], looks: [:], current: a.id).first?["status"] as? String, "unchecked")
        XCTAssertEqual(HostSwitch.plan(id: a.id, hosts: [a, b, c], current: a.id), .current, "the page's own host: nothing to do")
        XCTAssertEqual(HostSwitch.plan(id: b.id, hosts: [a, b, c], current: a.id), .login(b))
        XCTAssertEqual(HostSwitch.plan(id: "ffffffffffffffff", hosts: [a, b], current: a.id), .refuse(code: "not-found", message: HostSwitch.notFound))
        XCTAssertEqual(HostSwitch.plan(id: c.id, hosts: [a, b, c], current: a.id), .refuse(code: "revoked", message: HostFailure.deviceInvalid.message))
        XCTAssertEqual(HostSwitch.code(.unreachable("超时")), "unreachable")
        XCTAssertEqual(HostSwitch.code(.unavailable), "unreachable")
        XCTAssertEqual(HostSwitch.code(.refused("")), "refused")
        XCTAssertEqual(HostSwitch.code(.tls), "failed")
    }

    func testHostRoute() {
        let o = "http://10.0.0.5:30190"
        XCTAssertTrue(Origins.hostRoute(active: o, url: "\(o)/api/migrations/kit"))
        XCTAssertTrue(Origins.hostRoute(active: o, url: "\(o)/api/sessions/s/file-download?path=%E8%BF%81%2Fa.txt"), "a query may hold anything")
        XCTAssertFalse(Origins.hostRoute(active: o, url: "\(o)/app/"))
        XCTAssertFalse(Origins.hostRoute(active: o, url: "http://10.0.0.5:30191/api/x"))
        XCTAssertFalse(Origins.hostRoute(active: o, url: "http://u:p@10.0.0.5:30190/api/x"))
        XCTAssertFalse(Origins.hostRoute(active: o, url: "\(o)/api/../app/"))
        XCTAssertFalse(Origins.hostRoute(active: o, url: "\(o)/api/%2e%2e/app/"))
        XCTAssertFalse(Origins.hostRoute(active: o, url: "\(o)/api%2Fx"))
        XCTAssertFalse(Origins.hostRoute(active: nil, url: "\(o)/api/x"))
    }

    func testSaveNames() {
        XCTAssertEqual(SaveNames.clean("pf-v02/迁移数据包 (1).tar.gz", mime: ""), "迁移数据包 (1).tar.gz")
        XCTAssertEqual(SaveNames.clean("../../etc/passwd", mime: ""), "passwd")
        XCTAssertEqual(SaveNames.clean("a<b>c:d?.txt", mime: ""), "a_b_c_d_.txt")
        XCTAssertEqual(SaveNames.clean("...bashrc..", mime: ""), "bashrc")
        XCTAssertEqual(SaveNames.clean("  a   b.txt ", mime: ""), "a b.txt")
        XCTAssertEqual(SaveNames.clean(" ./ ", mime: ""), "download")
        XCTAssertEqual(SaveNames.clean("", mime: "image/png"), "download.png")
        XCTAssertEqual(SaveNames.clean("image", mime: "image/svg+xml;charset=utf-8"), "image.svg")
        let long = SaveNames.clean(String(repeating: "长", count: 200) + ".tar.gz", mime: "")
        XCTAssertEqual(long.count, SaveNames.max)
        XCTAssertTrue(long.hasSuffix("长.tar.gz"))
        XCTAssertEqual(SaveNames.split("kit.tar.gz").1, ".tar.gz")
        XCTAssertEqual(SaveNames.split("Makefile").1, "")
    }

    func testFrameOrigin() {
        let o = "http://10.0.0.5:30190"
        XCTAssertTrue(Bridge.accepts(isMainFrame: true, scheme: "http", host: "10.0.0.5", port: 30190, active: o))
        XCTAssertFalse(Bridge.accepts(isMainFrame: false, scheme: "http", host: "10.0.0.5", port: 30190, active: o), "iframes never")
        XCTAssertFalse(Bridge.accepts(isMainFrame: true, scheme: "http", host: "10.0.0.5", port: 30191, active: o), "same IP, other port")
        XCTAssertFalse(Bridge.accepts(isMainFrame: true, scheme: "https", host: "10.0.0.5", port: 30190, active: o))
        XCTAssertTrue(Bridge.accepts(isMainFrame: true, scheme: "https", host: "pf.tail1.ts.net", port: 0, active: "https://pf.tail1.ts.net"), "port 0 = default")
        XCTAssertTrue(Bridge.accepts(isMainFrame: true, scheme: "https", host: "pf.tail1.ts.net", port: 443, active: "https://pf.tail1.ts.net"))
        XCTAssertTrue(Bridge.accepts(isMainFrame: true, scheme: "http", host: "fd7a::1", port: 8080, active: "http://[fd7a::1]:8080"))
        XCTAssertFalse(Bridge.accepts(isMainFrame: true, scheme: "http", host: "10.0.0.5", port: 30190, active: nil))
    }

    func testBackPolicy() {
        XCTAssertEqual(BackPolicy.afterPage(handled: true), .handledByPage)
        XCTAssertEqual(BackPolicy.afterPage(handled: false), .hostList, "no 'background' on iOS: the list is always reachable")
    }

    #if os(Linux) || os(macOS)
    /// Runs the shim in Node with a fake `window.webkit.messageHandlers` (the page's view of the contract).
    func testShimContractInNode() throws {
        let node = ["/usr/bin/node", "/usr/local/bin/node", "/opt/homebrew/bin/node"].first { FileManager.default.isExecutableFile(atPath: $0) }
        guard let node else { throw XCTSkip("node not installed") }
        let origin = "http://10.0.0.5:30190"
        let harness = """
        const sent = [];
        let reauthAnswer = true;
        globalThis.window = globalThis;
        globalThis.top = globalThis;
        globalThis.location = { origin: process.argv[2] };
        window.webkit = { messageHandlers: { \(Bridge.handlerName): { postMessage(m) { sent.push(m); return Promise.resolve(m.t === 'reauth' ? reauthAnswer : undefined); } } } };
        \(Bridge.shim(version: "0.3.0 (27.1)", origin: origin))
        (async () => {
          const c = window.polyforgeClient;
          const out = { exists: !!c };
          if (c) {
            out.platform = c.platform; out.version = c.version; out.frozen = Object.isFrozen(c);
            out.backBefore = window.\(Bridge.backFunction)();
            const off = c.onBack(() => true);
            out.backHandled = window.\(Bridge.backFunction)();
            off();
            out.backAfterOff = window.\(Bridge.backFunction)();
            c.onBack(() => { throw new Error('x'); });
            out.backThrows = window.\(Bridge.backFunction)();
            out.reauth = await c.reauth();
            reauthAnswer = 'yes';
            out.reauthNonBool = await c.reauth();
            try { c.setThemeSource('purple'); out.badTheme = 'accepted'; } catch (e) { out.badTheme = e.name; }
            c.setThemeSource('dark');
            out.sent = sent.map((m) => m.t + (m.value ? ':' + m.value : ''));
            out.enumerable = Object.keys(window).includes('\(Bridge.backFunction)');
            out.hasWorkstations = 'workstations' in c;
          }
          console.log(JSON.stringify(out));
        })();
        """
        func run(_ originArg: String) throws -> [String: Any] {
            let f = tempDir().appendingPathComponent("shim.js")
            try harness.write(to: f, atomically: true, encoding: .utf8)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: node)
            p.arguments = [f.path, originArg]
            let pipe = Pipe()
            p.standardOutput = pipe
            try p.run()
            p.waitUntilExit()
            XCTAssertEqual(p.terminationStatus, 0)
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let o = try run(origin)
        XCTAssertEqual(o["platform"] as? String, "ios")
        XCTAssertEqual(o["version"] as? String, "0.3.0 (27.1)")
        XCTAssertEqual(o["frozen"] as? Bool, true)
        XCTAssertEqual(o["backBefore"] as? Bool, false)
        XCTAssertEqual(o["backHandled"] as? Bool, true)
        XCTAssertEqual(o["backAfterOff"] as? Bool, false)
        XCTAssertEqual(o["backThrows"] as? Bool, false)
        XCTAssertEqual(o["reauth"] as? Bool, true)
        XCTAssertEqual(o["reauthNonBool"] as? Bool, false, "only a real true counts")
        XCTAssertEqual(o["badTheme"] as? String, "TypeError")
        XCTAssertEqual(o["sent"] as? [String], ["hello", "onBack", "onBack", "reauth", "reauth", "theme:dark"])
        XCTAssertEqual(o["enumerable"] as? Bool, false)
        XCTAssertEqual(o["hasWorkstations"] as? Bool, false)
        let other = try run("http://10.0.0.5:30191")
        XCTAssertEqual(other["exists"] as? Bool, false, "the shim does nothing on another origin")
    }
    #endif

    /// No fixed wait after a load judges the host page (dev.30 SHELLFIX, as Android in dev.28 ANDLOAD): a page still
    /// downloading 5 s after its load began is slow, not old. The host's version gate is the device API at pairing and
    /// login (HostAPIError.tooOld). The app layer builds only on a Mac, so its sources are read here.
    func testNoTimedPageCheck() throws {
        let ios = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../..").standardized
        var read = 0
        for dir in ["App/Sources", "PolyforgeCore/Sources/PolyforgeCore"] {
            let at = ios.appendingPathComponent(dir)
            for name in try FileManager.default.contentsOfDirectory(atPath: at.path) where name.hasSuffix(".swift") {
                let text = try String(contentsOf: at.appendingPathComponent(name), encoding: .utf8)
                read += 1
                XCTAssertFalse(text.contains("pageReady"), "\(dir)/\(name)")
                XCTAssertFalse(text.contains("主机页面版本较旧"), "\(dir)/\(name)")
            }
        }
        XCTAssertGreaterThan(read, 10)
    }

    func testNavGate() {
        var g = NavGate()
        g.finish()
        XCTAssertNil(g.result, "nothing started")
        g.start()
        g.finish()
        XCTAssertNil(g.result, "a stale finish of a superseded navigation (AND-DIAG §1) does not count")
        g.response(status: 404)
        g.commit(url: "https://pf.tail1.ts.net/")
        g.finish()
        XCTAssertEqual(g.result, .committed(url: "https://pf.tail1.ts.net/", httpStatus: 404))
        g.start()
        g.fail("NSURLErrorDomain -1200")
        g.commit(url: "x"); g.finish()
        XCTAssertEqual(g.result, .failed("NSURLErrorDomain -1200"))
    }

    func testSelfCheckJudge() {
        let moved = SelfCheckJudge.ProxyDelta(connects: 0, plainHTTP: 0, bytesDown: 1650)
        let still = SelfCheckJudge.ProxyDelta(connects: 0, plainHTTP: 0, bytesDown: 0)
        XCTAssertTrue(SelfCheckJudge.page(.committed(url: "https://h/app/", httpStatus: 200), delta: moved, expectProxy: true).ok, "a reused tunnel counts by bytes")
        XCTAssertFalse(SelfCheckJudge.page(.committed(url: "https://h/app/", httpStatus: 200), delta: still, expectProxy: true).ok)
        XCTAssertTrue(SelfCheckJudge.page(.committed(url: "http://d/app/", httpStatus: 200), delta: still, expectProxy: false).ok)
        XCTAssertFalse(SelfCheckJudge.page(.committed(url: "http://d/app/", httpStatus: 200), delta: moved, expectProxy: false).ok)
        let r404 = SelfCheckJudge.page(.committed(url: "https://h/", httpStatus: 404), delta: moved, expectProxy: true)
        XCTAssertTrue(r404.ok, "the host answered")
        XCTAssertTrue(r404.notes.joined().contains("/app/"))
        XCTAssertFalse(SelfCheckJudge.page(.failed("tunnel"), delta: moved, expectProxy: true).ok)
        XCTAssertFalse(SelfCheckJudge.page(nil, delta: moved, expectProxy: true).ok)
        let status = #"{"proxy":{"plainHttp":9,"targets":{"h:443":{"connects":2,"bytesDown":100,"plainHttp":1}}}}"#
        XCTAssertEqual(SelfCheckJudge.counters(statusJSON: status, hostPort: "h:443"), .init(connects: 2, plainHTTP: 1, bytesDown: 100))
        XCTAssertEqual(SelfCheckJudge.counters(statusJSON: "{}", hostPort: "h:443"), .init(connects: 0, plainHTTP: 0, bytesDown: 0))
    }

    func testCookieSpecAndHTTPCookie() throws {
        let raw = "pi_web_session=\(String(repeating: "a", count: 43)); HttpOnly; SameSite=Strict; Path=/; Max-Age=43200"
        let c = try XCTUnwrap(CookieSpec.parse(raw))
        XCTAssertEqual(c.name, "pi_web_session")
        XCTAssertTrue(c.httpOnly)
        XCTAssertFalse(c.secure)
        XCTAssertEqual(c.sameSite, "strict")
        XCTAssertEqual(c.maxAge, 43200)
        XCTAssertNil(c.domain, "host-only")
        XCTAssertFalse(String(describing: c).contains("aaaa"), "the value never reaches a log")
        let p = try XCTUnwrap(c.properties(origin: "http://10.0.0.5:30190", now: Date(timeIntervalSince1970: 0)))
        XCTAssertEqual(p[.domain] as? String, "10.0.0.5")
        XCTAssertEqual(p[.path] as? String, "/")
        XCTAssertNil(p[.secure])
        let cookie = try XCTUnwrap(HTTPCookie(properties: p))
        XCTAssertEqual(cookie.domain, "10.0.0.5")
        XCTAssertEqual(p[.expires] as? Date, Date(timeIntervalSince1970: 43200))
        XCTAssertEqual(cookie.name, "pi_web_session")
        XCTAssertEqual(cookie.path, "/")
        XCTAssertTrue(CookieSpec.parse(raw + "; Secure")!.secure)
        XCTAssertNil(CookieSpec.parse("novalue"))
        XCTAssertNil(CookieSpec.parse("a="))
    }

    func testGoTransportDecode() throws {
        let r = try GoTransport.decode(#"{"status":401,"headers":{"Set-Cookie":["a=b"],"retry-after":["5"]},"body":"{\"code\":\"device-invalid\"}"}"#)
        XCTAssertEqual(r.status, 401)
        XCTAssertEqual(r.headers["set-cookie"], ["a=b"])
        XCTAssertEqual(r.headers["retry-after"], ["5"])
        XCTAssertThrowsError(try GoTransport.decode(#"{"kind":"tls","error":"x509"}"#)) { XCTAssertEqual($0 as? TransportError, .tls) }
        XCTAssertThrowsError(try GoTransport.decode(#"{"kind":"timeout"}"#)) { XCTAssertEqual($0 as? TransportError, .timeout) }
        XCTAssertThrowsError(try GoTransport.decode(#"{"kind":"refused"}"#)) { XCTAssertEqual($0 as? TransportError, .refused) }
        XCTAssertThrowsError(try GoTransport.decode(#"{"kind":"too-large"}"#)) { XCTAssertEqual($0 as? TransportError, .tooLarge) }
        XCTAssertThrowsError(try GoTransport.decode("not json"))
    }
}
