// MAC-ONLY: needs Frameworks/Tsbridge.xcframework (./build-xcframework.sh) and the iOS SDK. Not compiled on Linux.
//
// The gomobile binding of the shared tsbridge Go package (V/android/tsbridge + V/ios/tsbridge-ios) behind PolyforgeCore's
// NodeBridge. gomobile's Objective-C names (verify against Tsbridge.xcframework/…/Headers/Tsbridge.objc.h on the first
// Mac build): package functions are `TsbridgeStart(…, NSErrorPointer) -> Bool`, `TsbridgeFetch(…) -> String`, …; the Go
// interface `Host` becomes the Objective-C protocol `TsbridgeHost`, which Swift names `TsbridgeHostProtocol` because
// gomobile also emits a class `TsbridgeHost`.
import Foundation
import PolyforgeCore
import Tsbridge

/// tsbridge.Host, implemented in Swift: node state in the Keychain (never under the tsnet dir, AND3
/// TestStateOnlyThroughHost), the interface list from getifaddrs, OnState forwarded to the EmbeddedNode actor.
final class GoHost: NSObject, TsbridgeHostProtocol {
    let state: KeychainStateStore
    let onStateChange: @Sendable (String, String, String) -> Void
    let ring: Diagnostics.Ring

    init(state: KeychainStateStore, log: Diagnostics.Ring, onState: @escaping @Sendable (String, String, String) -> Void) {
        self.state = state
        self.ring = log
        self.onStateChange = onState
    }

    // ReadState returns the stored value or an empty slice when absent.
    func readState(_ id_: String?) throws -> Data {
        state.read(id_ ?? "") ?? Data()
    }

    // WriteState(id, nil) deletes (AND3 defect 2: tailscale deletes an old profile that way).
    func writeState(_ id_: String?, data: Data?) throws {
        guard let id = id_, !id.isEmpty else { return }
        if let d = data, !d.isEmpty { try state.write(id, d) } else { state.delete(id) }
    }

    func interfacesJSON() -> String { NetworkInterfaces.json(NetworkInterfaces.current()) }

    func onState(_ state: String?, authURL: String?, infoJSON: String?) {
        onStateChange(state ?? "", authURL ?? "", infoJSON ?? "{}")
    }

    func log(_ line: String?) { ring.add(line ?? "") }
}

/// NodeBridge over the gomobile functions. Every call blocks; EmbeddedNode calls them off the main thread.
final class GoBridge: NodeBridge, @unchecked Sendable {
    let host: GoHost

    init(host: GoHost) { self.host = host }

    private func check(_ ok: Bool, _ err: NSError?) throws {
        if !ok { throw err ?? NSError(domain: "tsbridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "unknown error"]) }
    }

    func start(dir: String, hostname: String, controlURL: String) throws {
        var err: NSError?
        let ok = TsbridgeStart(dir, hostname, controlURL, "", host, &err)
        try check(ok, err)
    }

    func close() throws { var err: NSError?; try check(TsbridgeClose(&err), err) }
    func login() throws { var err: NSError?; try check(TsbridgeLogin(&err), err) }
    func logout() throws { var err: NSError?; try check(TsbridgeLogout(&err), err) }
    func proxyAddr() -> String { TsbridgeProxyAddr() }
    func proxyCredential() -> (user: String, password: String) { (TsbridgeProxyUser(), TsbridgeProxyPass()) }
    func setTargets(_ csv: String) { TsbridgeSetTargets(csv) }
    func setDirectTargets(_ csv: String) { TsbridgeSetDirectTargets(csv) }
    func fetch(_ method: String, _ url: String, _ headersJSON: String, _ body: Data?, _ timeoutMs: Int64) -> String {
        TsbridgeFetch(method, url, headersJSON, body, timeoutMs)
    }
    func fetchDirect(_ method: String, _ url: String, _ headersJSON: String, _ body: Data?, _ timeoutMs: Int64) -> String {
        TsbridgeFetchDirect(method, url, headersJSON, body, timeoutMs)
    }
    func probeTarget(_ hostPort: String, _ timeoutMs: Int64) -> String { TsbridgeProbeTarget(hostPort, timeoutMs) }
    func closeProxyTunnels(_ why: String) -> Int64 { TsbridgeCloseProxyTunnels(why) }
    func networkChanged(_ iface: String) { TsbridgeNetworkChanged(iface) }
    func nodeJSON() -> String { TsbridgeNodeJSON() }
    func statusJSON() -> String { TsbridgeStatusJSON() }
    func proxyEventsJSON() -> String { TsbridgeProxyEventsJSON() }
}
