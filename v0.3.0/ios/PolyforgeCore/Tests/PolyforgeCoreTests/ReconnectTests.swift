import XCTest
@testable import PolyforgeCore

/// The reconnect rules mirrored from AND4 (ReconnectMachine doc comment).
final class ReconnectTests: XCTestCase {
    typealias M = ReconnectMachine
    let wifi = NetworkPath(satisfied: true, primary: "en0", primaryType: "wifi")
    let cell = NetworkPath(satisfied: true, primary: "pdp_ip0", primaryType: "cellular")
    let none = NetworkPath(satisfied: false, primary: nil, primaryType: nil)
    var now: Int64 = 0

    func shown(_ r: Route = .embeddedTailnet) -> M {
        var m = M()
        _ = m.handle(.hostShown(r), now: 0)
        _ = m.handle(.path(wifi), now: 0)
        return m
    }

    func probeGen(_ fx: [M.Effect]) -> Int? { for e in fx { if case .probe(let g, _) = e { return g } }; return nil }
    func scheduled(_ fx: [M.Effect]) -> (Int, M.Timer, Int)? { for e in fx { if case .schedule(let g, let t, let ms) = e { return (g, t, ms) } }; return nil }
    func bar(_ fx: [M.Effect]) -> M.Bar?? { for e in fx { if case .bar(let b) = e { return .some(b) } }; return nil }

    func testFirstPathReportIsNotAChangeAndRotationsAreIgnored() {
        var m = M()
        _ = m.handle(.hostShown(.embeddedTailnet), now: 0)
        XCTAssertEqual(m.handle(.path(wifi), now: 0), [], "the first report is the starting point")
        XCTAssertEqual(m.handle(.path(NetworkPath(satisfied: true, primary: "en0", primaryType: "wifi")), now: 1), [],
                       "same primary interface (IPv6 rotation, cellular appearing behind Wi-Fi): nothing")
    }

    func testNetworkChangeWithGoodProbeShowsNothingAndDoesNotReload() throws {
        var m = shown()
        let fx = m.handle(.path(cell), now: 10)
        let (g, t, ms) = try XCTUnwrap(scheduled(fx))
        XCTAssertEqual(t, .debounce)
        XCTAssertEqual(ms, M.debounceMs)
        let fx2 = m.handle(.timer(gen: g, .debounce), now: 1510)
        XCTAssertTrue(fx2.contains(.networkChanged("pdp_ip0")))
        XCTAssertTrue(bar(fx2) == nil, "silent probe: no bar")
        let pg = try XCTUnwrap(probeGen(fx2))
        XCTAssertEqual(m.phase, .verifying(.network))
        let fx3 = m.handle(.probeDone(gen: pg, ok: true, ms: 40, error: nil), now: 1600)
        XCTAssertEqual(fx3, [], "AND4: no recovery, no bar, no reload, tunnels kept")
        XCTAssertEqual(m.phase, .idle)
        XCTAssertEqual(m.history.last?.trigger, "network")
        XCTAssertTrue(m.history.last!.outcome.hasPrefix("probe ok, no recovery"))
    }

    func testChangesAreDebounced() throws {
        var m = shown()
        let (g1, _, _) = try XCTUnwrap(scheduled(m.handle(.path(cell), now: 0)))
        let (g2, _, _) = try XCTUnwrap(scheduled(m.handle(.path(wifi), now: 300)))
        XCTAssertEqual(m.handle(.timer(gen: g1, .debounce), now: 1500), [], "superseded by the later change")
        XCTAssertNotNil(probeGen(m.handle(.timer(gen: g2, .debounce), now: 1800)))
    }

    func testFailedProbeRecoversWithBarButWithoutReload() throws {
        var m = shown()
        let (g, _, _) = try XCTUnwrap(scheduled(m.handle(.path(cell), now: 0)))
        let pg = try XCTUnwrap(probeGen(m.handle(.timer(gen: g, .debounce), now: 1500)))
        let fx = m.handle(.probeDone(gen: pg, ok: false, ms: 10_000, error: "i/o timeout"), now: 11_500)
        XCTAssertTrue(fx.contains(.closeTunnels("network")), "tunnels on the dead path are dropped only now")
        XCTAssertEqual(bar(fx), .some(M.Bar(text: M.recoveringText, kind: .progress)))
        let pg2 = try XCTUnwrap(probeGen(fx))
        let ok = m.handle(.probeDone(gen: pg2, ok: true, ms: 300, error: nil), now: 12_000)
        XCTAssertEqual(ok, [.bar(nil)], "bar hidden, the page keeps its state and reconnects itself (no .reload)")
        XCTAssertTrue(m.history.last!.outcome.hasPrefix("recovered"))
    }

    func testRepeatedFailuresEndInRetryAndRetryRecovers() throws {
        var m = shown()
        let (g, _, _) = try XCTUnwrap(scheduled(m.handle(.path(cell), now: 0)))
        var pg = try XCTUnwrap(probeGen(m.handle(.timer(gen: g, .debounce), now: 0)))
        pg = try XCTUnwrap(probeGen(m.handle(.probeDone(gen: pg, ok: false, ms: 1, error: "x"), now: 0)))  // attempt 1
        for (i, pause) in M.retryPausesMs.enumerated() {
            let fx = m.handle(.probeDone(gen: pg, ok: false, ms: 1, error: "x"), now: 0)
            let (tg, t, ms) = try XCTUnwrap(scheduled(fx), "pause \(i)")
            XCTAssertEqual(t, .retryProbe)
            XCTAssertEqual(ms, pause)
            let fx2 = m.handle(.timer(gen: tg, .retryProbe), now: 0)
            XCTAssertFalse(fx2.contains(.closeTunnels("network")), "tunnels are closed once")
            pg = try XCTUnwrap(probeGen(fx2))
        }
        let fail = m.handle(.probeDone(gen: pg, ok: false, ms: 1, error: "no route"), now: 0)
        guard case .failed(let msg) = m.phase else { return XCTFail("\(m.phase)") }
        XCTAssertTrue(msg.contains("no route"))
        XCTAssertEqual(bar(fail)??.retry, true)
        let retry = m.handle(.retryTapped, now: 0)
        let rg = try XCTUnwrap(probeGen(retry))
        XCTAssertEqual(m.handle(.probeDone(gen: rg, ok: true, ms: 5, error: nil), now: 0), [.bar(nil), .reload],
                       "a user's retry after a failure reloads once the host answers")
    }

    func testForegroundAfterNodeClosedRestartsThenProbesWithoutReload() throws {
        var m = shown()
        let fx = m.handle(.foreground(nodeWasClosed: true), now: 0)
        XCTAssertEqual(fx, [.bar(M.Bar(text: M.recoveringText, kind: .progress)), .startNode])
        XCTAssertEqual(m.handle(.nodeGate(.starting), now: 0), [])
        let fx2 = m.handle(.nodeGate(.ready), now: 900)
        let pg = try XCTUnwrap(probeGen(fx2))
        XCTAssertEqual(m.handle(.probeDone(gen: pg, ok: true, ms: 30, error: nil), now: 1000), [.bar(nil)])
    }

    func testForegroundNeedsUserAsksForLogin() {
        var m = shown()
        _ = m.handle(.foreground(nodeWasClosed: true), now: 0)
        let g = Tailnet.Gate.needsLogin(url: "https://login.tailscale.com/a/x", expired: true)
        XCTAssertEqual(m.handle(.nodeGate(g), now: 0), [.bar(nil), .askUser(g)])
        XCTAssertEqual(m.phase, .needsUser)
        XCTAssertNotNil(probeGen(m.handle(.nodeGate(.ready), now: 0)), "after the login the probe runs")
    }

    func testShortBackgroundIsASilentProbe() {
        var m = shown()
        XCTAssertNotNil(probeGen(m.handle(.foreground(nodeWasClosed: false), now: 0)))
        XCTAssertEqual(m.phase, .verifying(.foreground))
        var d = shown(.direct)
        XCTAssertEqual(d.handle(.foreground(nodeWasClosed: true), now: 0), [], "direct hosts: the page reconnects itself")
    }

    func testOfflineBarAndBack() throws {
        var m = shown()
        let (g, _, _) = try XCTUnwrap(scheduled(m.handle(.path(none), now: 0)))
        XCTAssertEqual(m.handle(.timer(gen: g, .debounce), now: 0), [.bar(M.Bar(text: M.offlineText, kind: .progress))])
        let (g2, _, _) = try XCTUnwrap(scheduled(m.handle(.path(wifi), now: 0)))
        let fx = m.handle(.timer(gen: g2, .debounce), now: 0)
        XCTAssertEqual(bar(fx), .some(M.Bar(text: M.recoveringText, kind: .progress)))
        XCTAssertNotNil(probeGen(fx))
        // A direct host only loses the offline bar.
        var d = shown(.direct)
        let (dg, _, _) = try XCTUnwrap(scheduled(d.handle(.path(none), now: 0)))
        _ = d.handle(.timer(gen: dg, .debounce), now: 0)
        let (dg2, _, _) = try XCTUnwrap(scheduled(d.handle(.path(wifi), now: 0)))
        XCTAssertEqual(d.handle(.timer(gen: dg2, .debounce), now: 0), [.networkChanged("en0"), .bar(nil)])
    }

    func test503IsRetriedWithBackoffThenGivesUp() throws {
        var m = shown(.direct)
        for (i, pause) in M.restartPausesMs.enumerated() {
            let fx = m.handle(.mainFrameFailed(status: 503, error: "HTTP 503"), now: 0)
            XCTAssertEqual(bar(fx), .some(M.Bar(text: M.restartingText, kind: .progress)))
            let (g, t, ms) = try XCTUnwrap(scheduled(fx))
            XCTAssertEqual(t, .reload)
            XCTAssertEqual(ms, pause, "attempt \(i + 1)")
            XCTAssertEqual(m.handle(.timer(gen: g, .reload), now: 0), [.reload])
        }
        _ = m.handle(.mainFrameFailed(status: 503, error: "HTTP 503"), now: 0)
        guard case .failed = m.phase else { return XCTFail("\(m.phase)") }
        XCTAssertEqual(m.handle(.retryTapped, now: 0), [.bar(nil), .reload])
    }

    func test503ThenPageLoadsHidesBar() throws {
        var m = shown(.direct)
        let (g, _, _) = try XCTUnwrap(scheduled(m.handle(.mainFrameFailed(status: 503, error: ""), now: 0)))
        _ = m.handle(.timer(gen: g, .reload), now: 0)
        XCTAssertEqual(m.handle(.pageLoaded, now: 0), [.bar(nil)])
        XCTAssertEqual(m.phase, .idle)
    }

    func testFailedMainFrameOnTailnetHostReloadsAfterProbe() throws {
        var m = shown()
        let fx = m.handle(.mainFrameFailed(status: nil, error: "NSURLErrorDomain -1004"), now: 0)
        let pg = try XCTUnwrap(probeGen(fx))
        XCTAssertEqual(m.handle(.probeDone(gen: pg, ok: true, ms: 5, error: nil), now: 0), [.bar(nil), .reload])
        // A direct host shows the error with 「重试」.
        var d = shown(.direct)
        XCTAssertEqual(d.handle(.mainFrameFailed(status: nil, error: "连不上"), now: 0), [.bar(M.Bar(text: "连不上", kind: .error))])
    }

    func testStaleEventsAreIgnoredAndSwitchingHostsResets() throws {
        var m = shown()
        let (g, _, _) = try XCTUnwrap(scheduled(m.handle(.path(cell), now: 0)))
        let pg = try XCTUnwrap(probeGen(m.handle(.timer(gen: g, .debounce), now: 0)))
        XCTAssertEqual(m.handle(.hostShown(.direct), now: 0), [.bar(nil)])
        XCTAssertEqual(m.handle(.probeDone(gen: pg, ok: false, ms: 1, error: "x"), now: 0), [], "a probe of the previous host")
        XCTAssertEqual(m.phase, .idle)
    }

    func testHistoryIsBounded() throws {
        var m = shown()
        for i in 0..<30 {
            let (g, _, _) = try XCTUnwrap(scheduled(m.handle(.path(i % 2 == 0 ? cell : wifi), now: Int64(i))))
            if let pg = probeGen(m.handle(.timer(gen: g, .debounce), now: Int64(i))) { _ = m.handle(.probeDone(gen: pg, ok: true, ms: 1, error: nil), now: Int64(i)) }
        }
        XCTAssertEqual(m.history.count, 20)
    }
}
