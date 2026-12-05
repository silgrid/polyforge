import Foundation

/// The page's host switcher (owner 12-05 「乙」, the bridge's listHosts / switchHost; M-NAV draws it), as the Android
/// app's HostSwitch.kt: the saved hosts as the page sees them (nothing new is stored: the host list and its probe
/// results), what a switch does before anything is loaded, and a failed switch's reason. AppModel runs it.
public enum HostSwitch {
    /// The host list's last look at a host (AppModel.HostStatus).
    public enum Look: Equatable, Sendable { case checking, online, offline(String), refused(String) }

    /// listHosts' answer: every saved host in the list's order, `current` for the page's own; 'unchecked' when not looked
    /// at since the app started (the page's own host is 'online' then: its page loaded), 'revoked' for a removed phone.
    public static func list(_ hosts: [PairedHost], looks: [String: Look], current: String?) -> [[String: Any]] {
        hosts.map { h in
            var o: [String: Any] = ["id": h.id, "name": h.name, "origin": h.origin, "current": h.id == current]
            switch h.revoked ? nil : looks[h.id] {
            case nil: o["status"] = h.revoked ? "revoked" : (h.id == current ? "online" : "unchecked")
            case .checking: o["status"] = "checking"
            case .online: o["status"] = "online"
            case .offline(let why): o["status"] = "offline"; o["detail"] = why
            case .refused(let why): o["status"] = "refused"; o["detail"] = why
            }
            return o
        }
    }

    public enum Plan: Equatable, Sendable {
        case current
        case refuse(code: String, message: String)
        case login(PairedHost)
    }

    public static let notFound = "这台主机已不在 App 的主机列表里。"

    /// Nothing for the page's own host, a refusal (no longer saved, revoked), or a login to the host first.
    public static func plan(id: String, hosts: [PairedHost], current: String?) -> Plan {
        guard let host = hosts.first(where: { $0.id == id }) else { return .refuse(code: "not-found", message: notFound) }
        if host.id == current { return .current }
        if host.revoked { return .refuse(code: "revoked", message: HostFailure.deviceInvalid.message) }
        return .login(host)
    }

    /// A device login that failed (the credential kept): its reason code.
    public static func code(_ f: HostFailure) -> String {
        switch f {
        case .unreachable, .unavailable: return "unreachable"
        case .refused: return "refused"
        default: return "failed"
        }
    }

    public static func failure(_ code: String, _ message: String) -> [String: Any] { ["ok": false, "code": code, "message": message] }
}
