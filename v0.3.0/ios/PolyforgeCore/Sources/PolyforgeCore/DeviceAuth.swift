import Foundation

/// A FIFO async mutex: `run` bodies never overlap, even across suspension points (an actor alone is reentrant).
public actor AsyncLock {
    private var busy = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    public init() {}

    private func acquire() async {
        if !busy { busy = true; return }
        await withCheckedContinuation { waiters.append($0) }
    }

    private func release() {
        if waiters.isEmpty { busy = false } else { waiters.removeFirst().resume() }
    }

    public func run<T: Sendable>(_ body: @Sendable () async -> T) async -> T {
        await acquire()
        let v = await body()
        release()
        return v
    }
}

/// The host's cookie and site data in its WKWebsiteDataStore, as DeviceAuth needs them (App/WebCookies.swift).
public protocol CookieSink: Sendable {
    /// Stores the host's Set-Cookie value in the host's data store; returns once WKHTTPCookieStore confirmed it.
    func put(host: PairedHost, setCookie: String) async
    /// Drops the host's whole data store (cookie, storage, cache).
    func clear(host: PairedHost) async
}

/// The device name sent with a claim (AH §3.2: 1–64 characters, no control characters). iOS 16+ only reports the model
/// ("iPhone"), so the user may type one before pairing (plan-ios I15).
public enum DeviceName {
    public static func clean(_ input: String?, model: String) -> String {
        let typed = (input ?? "").unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
        let s = String(String.UnicodeScalarView(typed)).trimmingCharacters(in: .whitespacesAndNewlines)
        let base = s.isEmpty ? model.trimmingCharacters(in: .whitespacesAndNewlines) : s
        let out = String((base.isEmpty ? "iPhone" : base).prefix(64)).trimmingCharacters(in: .whitespaces)
        return out.isEmpty ? "iPhone" : out
    }
}

/// Pairing and device logins (plan-ios §3, AH §3, R401): every exchange with a credential goes through here, one at a
/// time (a device login ends the device's previous cookie, so two at once would log each other out, AH §3.7.3). A login
/// puts the new cookie into the host's data store before it returns, so a page waiting on `reauth` can resend at once.
public final class DeviceAuth: Sendable {
    let hosts: HostStore
    let creds: CredentialStore
    let cookies: CookieSink
    let deviceName: @Sendable () -> String
    let api: @Sendable (String) -> HostAPI
    let now: @Sendable () -> Int64
    private let lock = AsyncLock()

    public init(hosts: HostStore, creds: CredentialStore, cookies: CookieSink, deviceName: @escaping @Sendable () -> String,
                api: @escaping @Sendable (String) -> HostAPI, now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        self.hosts = hosts; self.creds = creds; self.cookies = cookies; self.deviceName = deviceName; self.api = api; self.now = now
    }

    public enum Outcome: Sendable {
        case ok(PairedHost)
        /// The host refused the credential (or it was unreadable): it is deleted, the host marked revoked.
        case revoked(PairedHost, String)
        /// Anything else (offline, 429, 503, refused, too old): the credential is kept.
        case failed(HostFailure)
    }

    /// POST /api/devices/login for `hostId`, cookie stored on success (opening a host, reauth).
    public func login(_ hostId: String) async -> Outcome { await lock.run { await self.loginLocked(hostId) } }

    private func loginLocked(_ hostId: String) async -> Outcome {
        guard let host = hosts.get(hostId) else { return .failed(.invalid("unknown host")) }
        if host.revoked { return .revoked(host, HostFailure.deviceInvalid.message) }
        guard let cred = creds.load(hostId) else { return await revoke(host, "这台主机的设备凭据已无法读取，请重新扫码。") }
        switch await api(host.origin).login(cred) {
        case .success(let s):
            await cookies.put(host: host, setCookie: s.setCookie)
            return .ok(host)
        case .failure(.deviceInvalid):
            return await revoke(host, HostFailure.deviceInvalid.message)
        case .failure(let f):
            return .failed(f)
        }
    }

    private func revoke(_ host: PairedHost, _ message: String) async -> Outcome {
        creds.delete(host.id)
        await cookies.clear(host: host)
        let h = (try? hosts.update(host.id) { $0.revoked = true }) ?? nil
        return .revoked(h ?? host, message)
    }

    /// Marks `hostId` opened now (启动时直接进上次打开的主机).
    public func opened(_ hostId: String) { _ = try? hosts.update(hostId) { $0.lastOpenedAt = now() } }

    public enum Paired: Sendable {
        case ok(PairedHost, replaced: Bool)
        case failed(HostFailure)
    }

    /// The QR path: probe, claim with the ticket at the code's origin, keep the credential in the Keychain, store the
    /// cookie the claim set. A known origin keeps its host entry (and data store) and gets the new device.
    public func pair(_ link: Origins.PairingLink) async -> Paired {
        await lock.run {
            let client = self.api(link.origin)
            if case .failure(let f) = await client.probe() { return .failed(f) }
            switch await client.claim(ticket: link.ticket, name: self.deviceName()) {
            case .failure(let f): return .failed(f)
            case .success(let c): return await self.store(link.origin, c)
            }
        }
    }

    private func store(_ origin: String, _ c: HostAPI.Claimed) async -> Paired {
        let known = hosts.byOrigin(origin)
        let id = known?.id ?? HostStore.newId()
        do {
            try creds.save(id, c.credential)
            let host = try hosts.put(PairedHost(id: id, name: known?.name ?? Origins.displayName(origin), origin: origin,
                                          deviceId: c.credential.deviceId, deviceName: c.deviceName, addedAt: known?.addedAt ?? now(),
                                          lastOpenedAt: known?.lastOpenedAt ?? 0, revoked: false, storeId: known?.storeId ?? UUID()))
            await cookies.put(host: host, setCookie: c.session.setCookie)
            return .ok(host, replaced: known != nil)
        } catch {
            creds.delete(id)
            return .failed(.invalid("本机保存失败"))
        }
    }

    /// 「手动填写」: sign in with the host key, make a ticket, claim it, end the key session. The key is used for this
    /// one exchange and dropped. The host decides the ticket's origin (its ts.net address while 对外访问 is on).
    public func pairWithKey(origin: String, key: String) async -> Paired {
        await lock.run {
            let client = self.api(origin)
            if case .failure(let f) = await client.probe() { return .failed(f) }
            let session: HostAPI.Session
            switch await client.signIn(key: key) {
            case .failure(let f): return .failed(f)
            case .success(let s): session = s
            }
            let result: Paired
            switch await client.pairing(session) {
            case .failure(let f): result = .failed(f)
            case .success(let p):
                if let link = Origins.pairingLink(p.url) {
                    let target = link.origin == origin ? client : self.api(link.origin)
                    switch await target.claim(ticket: link.ticket, name: self.deviceName()) {
                    case .failure(let f): result = .failed(f)
                    case .success(let c): result = await self.store(link.origin, c)
                    }
                } else {
                    result = .failed(.invalid("pairing url"))
                }
            }
            await client.signOut(session)
            return result
        }
    }

    /// 「移除此主机」: tell the host (device login, then DELETE its own device) when it can, then drop the credential,
    /// the data store and the entry whatever the host said. Returns whether the host confirmed.
    public func remove(_ hostId: String) async -> Bool {
        await lock.run {
            guard let host = self.hosts.get(hostId) else { return false }
            var told = false
            if !host.revoked, let cred = self.creds.load(hostId) {
                let client = self.api(host.origin)
                if case .success(let s) = await client.login(cred) { told = await client.removeSelf(deviceId: cred.deviceId, session: s) }
            }
            self.creds.delete(hostId)
            await self.cookies.clear(host: host)
            try? self.hosts.remove(hostId)
            return told
        }
    }
}
