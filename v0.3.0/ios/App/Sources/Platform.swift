// MAC-ONLY: Security, Network, UIKit (iOS SDK). Not compiled on Linux.
//
// Platform adapters behind PolyforgeCore's protocols: Keychain (device credentials, node state), UserDefaults
// (settings), NWPathMonitor (network changes), file locations.
import Foundation
import Network
import PolyforgeCore
import Security
import UIKit

enum AppInfo {
    static var bundleId: String { Bundle.main.bundleIdentifier ?? "dev.polyforge.ios" }
    static var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.3.0" }
    static var build: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0" }
    /// What the page sees as polyforgeClient.version and in the user agent.
    static var fullVersion: String { "\(version) (\(build))" }
    /// iOS 16+ gives apps no user-set device name and UIDevice.model is always "iPhone" on a phone (plan-ios I15).
    static let model = "iPhone"
    @MainActor static var system: String { "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)" }

    static var supportDir: URL {
        let u = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }

    /// tsnet's Dir (logs, cache, tmp — never the node keys, which go through KeychainStateStore). Not backed up.
    static var tsnetDir: URL {
        var u = supportDir.appendingPathComponent("tsnet", isDirectory: true)
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        excludeFromBackup(&u)
        return u
    }

    static func excludeFromBackup(_ url: inout URL) {
        var v = URLResourceValues()
        v.isExcludedFromBackup = true
        try? url.setResourceValues(v)
    }
}

/// Generic-password Keychain items of one service, `…AfterFirstUnlockThisDeviceOnly`: never synced to iCloud Keychain,
/// never restored to another device (plan-ios §2.7).
struct KeychainItems: Sendable {
    let service: String

    private func query(_ account: String?) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        if let account { q[kSecAttrAccount as String] = account }
        return q
    }

    func read(_ account: String) -> Data? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }

    func write(_ account: String, _ data: Data) throws {
        let attrs: [String: Any] = [kSecValueData as String: data,
                                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(query(account) as CFDictionary, attrs as CFDictionary)
        if status == errSecItemNotFound {
            var add = query(account)
            add.merge(attrs) { $1 }
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    func delete(_ account: String) { SecItemDelete(query(account) as CFDictionary) }
    func deleteAll() { SecItemDelete(query(nil) as CFDictionary) }

    func count() -> Int {
        var q = query(nil)
        q[kSecReturnAttributes as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitAll
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return 0 }
        return (out as? [[String: Any]])?.count ?? 0
    }
}

/// Device credentials: service `<bundle>.cred`, account = host id.
final class KeychainCredentialStore: CredentialStore, @unchecked Sendable {
    let items = KeychainItems(service: AppInfo.bundleId + ".cred")
    func save(_ hostId: String, _ cred: DeviceCredential) throws { try items.write(hostId, cred.encoded()) }
    func load(_ hostId: String) -> DeviceCredential? {
        guard let d = items.read(hostId) else { return nil }
        guard let c = DeviceCredential.decode(d) else { items.delete(hostId); return nil }
        return c
    }
    func delete(_ hostId: String) { items.delete(hostId) }
}

/// The embedded node's state (ipn.StateStore through tsbridge Host.ReadState/WriteState): service `<bundle>.tsstate`.
final class KeychainStateStore: @unchecked Sendable {
    let items = KeychainItems(service: AppInfo.bundleId + ".tsstate")
    func read(_ key: String) -> Data? { items.read(key) }
    func write(_ key: String, _ data: Data) throws { try items.write(key, data) }
    func delete(_ key: String) { items.delete(key) }
    func forget() { items.deleteAll() }
    var storedKeys: Int { items.count() }
}

final class UserDefaultsStore: KeyValueStore, @unchecked Sendable {
    let d = UserDefaults.standard
    func string(_ key: String) -> String? { d.string(forKey: key) }
    func set(_ key: String, _ value: String?) { if let value { d.set(value, forKey: key) } else { d.removeObject(forKey: key) } }
}

/// NWPathMonitor → NetworkPath on the main queue (ReconnectMachine decides what counts as a change).
final class NetworkMonitor {
    private let monitor = NWPathMonitor()
    var onChange: ((NetworkPath) -> Void)?
    private(set) var current: NetworkPath?

    func start() {
        monitor.pathUpdateHandler = { [weak self] path in
            let first = path.availableInterfaces.first
            let type: String? = first.map {
                switch $0.type {
                case .wifi: return "wifi"
                case .cellular: return "cellular"
                case .wiredEthernet: return "wired"
                case .loopback: return "loopback"
                default: return "other"
                }
            }
            let p = NetworkPath(satisfied: path.status == .satisfied, primary: first?.name, primaryType: type)
            DispatchQueue.main.async {
                self?.current = p
                self?.onChange?(p)
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.polyforge.ios.path"))
    }
}
