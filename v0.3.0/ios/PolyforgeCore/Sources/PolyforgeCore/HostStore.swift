import Foundation

/// A host this iPhone was paired with. `revoked`: the host refused the device credential (device removed, host key
/// rotated, AH §3.3 `device-invalid`); the credential is deleted and only a new scan brings the host back.
/// `storeId`: the UUID of the host's own `WKWebsiteDataStore(forIdentifier:)` (plan-ios §2.3.3 — cookies, storage and
/// the proxy configuration are per host, so two hosts on one IP with different ports never share a cookie).
public struct PairedHost: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var origin: String
    public var deviceId: String
    public var deviceName: String
    public var addedAt: Int64
    public var lastOpenedAt: Int64
    public var revoked: Bool
    public var storeId: UUID

    public init(id: String, name: String, origin: String, deviceId: String, deviceName: String, addedAt: Int64,
                lastOpenedAt: Int64 = 0, revoked: Bool = false, storeId: UUID = UUID()) {
        self.id = id; self.name = name; self.origin = origin; self.deviceId = deviceId; self.deviceName = deviceName
        self.addedAt = addedAt; self.lastOpenedAt = lastOpenedAt; self.revoked = revoked; self.storeId = storeId
    }

    public func cleartext(suffix: String?) -> Bool { Origins.isCleartext(origin, suffix: suffix) }
}

/// `hosts.json` in Application Support (the app marks it excluded from backup), written atomically. No secret: the
/// credentials live in the Keychain (CredentialStore). At most one host per origin: a new pairing with a known origin
/// replaces that host's device and keeps its id and data store.
public final class HostStore: @unchecked Sendable {
    let file: URL
    private let lock = NSLock()
    private var cache: [PairedHost]?
    /// Called after every write (the app sets isExcludedFromBackup there).
    public var afterWrite: (@Sendable (URL) -> Void)?
    /// False when no hosts.json existed when the store was made: a fresh install (or reinstall). The app then clears
    /// Keychain items a previous install left behind (plan-ios §2.7).
    public let existedAtStart: Bool

    public init(file: URL) {
        self.file = file
        existedAtStart = FileManager.default.fileExists(atPath: file.path)
    }

    private struct Doc: Codable { var version: Int; var hosts: [PairedHost] }

    public func all() -> [PairedHost] { lock.lock(); defer { lock.unlock() }; return allLocked() }

    private func allLocked() -> [PairedHost] {
        if let c = cache { return c }
        let c = read()
        cache = c
        return c
    }

    public func get(_ id: String) -> PairedHost? { all().first { $0.id == id } }
    public func byOrigin(_ origin: String) -> PairedHost? { all().first { $0.origin == origin } }

    /// The host shown last (启动时直接进上次打开的主机), unless it was revoked.
    public func lastOpened() -> PairedHost? {
        all().filter { !$0.revoked && $0.lastOpenedAt > 0 }.max { $0.lastOpenedAt < $1.lastOpenedAt }
    }

    /// 16 lowercase hex characters.
    public static func newId() -> String {
        var g = SystemRandomNumberGenerator()
        return (0..<8).map { _ in String(format: "%02x", UInt8.random(in: 0...255, using: &g)) }.joined()
    }

    /// Adds `host`, or replaces the host with the same id or origin (keeping that id and data store). Returns it.
    @discardableResult
    public func put(_ host: PairedHost) throws -> PairedHost {
        lock.lock(); defer { lock.unlock() }
        var list = allLocked()
        var stored = host
        if let i = list.firstIndex(where: { $0.id == host.id || $0.origin == host.origin }) {
            stored.id = list[i].id
            stored.storeId = list[i].storeId
            list[i] = stored
        } else {
            list.append(stored)
        }
        try write(list)
        return stored
    }

    @discardableResult
    public func update(_ id: String, _ change: (inout PairedHost) -> Void) throws -> PairedHost? {
        lock.lock(); defer { lock.unlock() }
        var list = allLocked()
        guard let i = list.firstIndex(where: { $0.id == id }) else { return nil }
        var h = list[i]
        change(&h)
        h.id = id
        list[i] = h
        try write(list)
        return h
    }

    public func remove(_ id: String) throws {
        lock.lock(); defer { lock.unlock() }
        try write(allLocked().filter { $0.id != id })
    }

    private func write(_ list: [PairedHost]) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        try enc.encode(Doc(version: 1, hosts: list)).write(to: file, options: .atomic)
        cache = list
        afterWrite?(file)
    }

    private func read() -> [PairedHost] {
        guard let data = try? Data(contentsOf: file), let doc = try? JSONDecoder().decode(Doc.self, from: data), doc.version == 1 else { return [] }
        return doc.hosts.compactMap { h in
            guard let o = Origins.origin(h.origin), h.id.count <= 32, h.id.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber) }) else { return nil }
            var h = h
            h.origin = o
            return h
        }
    }
}

/// A paired device's long-lived credential for one host (AH §3.2): never in the WKWebView, never in a log.
public struct DeviceCredential: Equatable, Sendable, CustomStringConvertible {
    public let deviceId: String
    public let credential: String
    public init(deviceId: String, credential: String) { self.deviceId = deviceId; self.credential = credential }
    public var description: String { "DeviceCredential(\(deviceId), credential=…)" }

    /// The Keychain item's bytes.
    public func encoded() -> Data {
        (try? JSONSerialization.data(withJSONObject: ["v": 1, "deviceId": deviceId, "credential": credential], options: [.sortedKeys])) ?? Data()
    }

    public static func decode(_ data: Data) -> DeviceCredential? {
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], (o["v"] as? Int) == 1,
              let id = o["deviceId"] as? String, let c = o["credential"] as? String,
              HostAPI.validDeviceId(id), HostAPI.validSecret(c) else { return nil }
        return DeviceCredential(deviceId: id, credential: c)
    }
}

/// Where device credentials live: the Keychain on the phone (`…ThisDeviceOnly`, never synced; App/Keychain.swift),
/// memory in tests.
public protocol CredentialStore: Sendable {
    func save(_ hostId: String, _ cred: DeviceCredential) throws
    /// nil when absent or unreadable (an unreadable item is deleted).
    func load(_ hostId: String) -> DeviceCredential?
    func delete(_ hostId: String)
}

public final class MemoryCredentialStore: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]
    public init() {}
    public func save(_ hostId: String, _ cred: DeviceCredential) throws { lock.lock(); items[hostId] = cred.encoded(); lock.unlock() }
    public func load(_ hostId: String) -> DeviceCredential? {
        lock.lock(); defer { lock.unlock() }
        guard let d = items[hostId] else { return nil }
        guard let c = DeviceCredential.decode(d) else { items[hostId] = nil; return nil }
        return c
    }
    public func delete(_ hostId: String) { lock.lock(); items[hostId] = nil; lock.unlock() }
    public func exists(_ hostId: String) -> Bool { lock.lock(); defer { lock.unlock() }; return items[hostId] != nil }
    /// Test hook: corrupt an item.
    public func corrupt(_ hostId: String) { lock.lock(); items[hostId] = Data("x".utf8); lock.unlock() }
}
