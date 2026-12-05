import Capacitor
import Foundation
import UIKit

final class LabViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(WorkstationPlugin())
    }
}

// Delegate callbacks and plugin operations share the main queue.
@objc(WorkstationPlugin)
final class WorkstationPlugin: CAPPlugin, CAPBridgedPlugin, URLSessionDataDelegate, @unchecked Sendable {
    let identifier = "WorkstationPlugin"
    let jsName = "Workstation"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "perform", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]

    private final class Pending {
        let call: CAPPluginCall
        let id: String
        let streaming: Bool
        var status = 0
        var body = Data()

        init(_ call: CAPPluginCall, id: String, streaming: Bool) {
            self.call = call
            self.id = id
            self.streaming = streaming
        }
    }

    private var connectionId: String?
    private var origin: URL?
    private var transport: URLSession?
    private var tasks: [URLSessionTask: Pending] = [:]

    override func load() {
        NotificationCenter.default.addObserver(self, selector: #selector(backgrounded(_:)),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    @objc private func backgrounded(_ notification: Notification) {
        cancelTasks()
    }

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("connectionId"), let raw = call.getString("origin"),
                  let parts = URLComponents(string: raw), parts.scheme == "https",
                  let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
                  parts.query == nil, parts.fragment == nil, parts.percentEncodedPath.isEmpty,
                  let url = parts.url else {
                call.reject("Invalid HTTPS workstation origin")
                return
            }
            self.reset()
            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.urlCredentialStorage = nil
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.timeoutIntervalForRequest = 90
            self.transport = URLSession(configuration: config, delegate: self, delegateQueue: .main)
            self.origin = url
            self.connectionId = id
            call.resolve()
        }
    }

    @objc func perform(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard UIApplication.shared.applicationState != .background,
                  let id = call.getString("requestId"), let target = call.getString("connectionId"),
                  self.connectionId == target, let origin = self.origin, let transport = self.transport,
                  let operation = call.getString("operation") else {
                call.reject("Workstation connection is unavailable")
                return
            }
            let path: String
            var body: Data?
            let streaming = operation == "events"
            switch operation {
            case "auth": path = "/api/web-auth"
            case "signIn":
                path = "/api/web-auth"
                guard let password = call.getString("password"),
                      let json = try? JSONSerialization.data(withJSONObject: ["password": password]) else {
                    call.reject("Missing sign-in password")
                    return
                }
                body = json
                call.options = [:]
            case "sessions": path = "/api/sessions?summary=1"
            case "events", "lease":
                guard let sid = call.getString("sessionId"), sid != ".", sid != "..",
                      sid.range(of: #"\A[A-Za-z0-9._-]{1,160}\z"#, options: .regularExpression) != nil else {
                    call.reject("Invalid session ID")
                    return
                }
                path = "/api/agent/\(sid)/\(operation)"
            default:
                call.reject("Unsupported workstation operation")
                return
            }
            guard let url = URL(string: path, relativeTo: origin)?.absoluteURL else {
                call.reject("Invalid workstation API URL")
                return
            }
            var request = URLRequest(url: url, timeoutInterval: streaming ? 90 : 15)
            request.setValue(streaming ? "text/event-stream" : "application/json", forHTTPHeaderField: "Accept")
            if operation == "lease" || operation == "signIn" { request.httpMethod = "POST" }
            if let body = body {
                request.httpBody = body
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            let task = transport.dataTask(with: request)
            self.tasks[task] = Pending(call, id: id, streaming: streaming)
            task.resume()
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let target = call.getString("connectionId"), self.connectionId == target,
               let id = call.getString("requestId"), let task = self.tasks.first(where: { $0.value.id == id })?.key {
                self.cancelTask(task)
            }
            call.resolve()
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let target = call.getString("connectionId"), self.connectionId == target { self.reset() }
            call.resolve()
        }
    }

    private func cancelTask(_ task: URLSessionTask) {
        tasks.removeValue(forKey: task)?.call.reject("Workstation request cancelled")
        task.cancel()
    }

    private func cancelTasks() {
        for task in Array(tasks.keys) { cancelTask(task) }
    }

    private func reset() {
        cancelTasks()
        transport?.invalidateAndCancel()
        transport = nil
        connectionId = nil
        origin = nil
    }

    // Keep the configured HTTPS authority fixed, even if an API responds with a redirect.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil)
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        urlSession(session, didReceive: challenge, completionHandler: completionHandler)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        guard let pending = tasks[dataTask], let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        pending.status = http.statusCode
        if pending.streaming && http.statusCode != 200 {
            tasks.removeValue(forKey: dataTask)
            pending.call.resolve(["status": http.statusCode])
            completionHandler(.cancel)
        } else if pending.streaming && response.mimeType?.lowercased() != "text/event-stream" {
            tasks.removeValue(forKey: dataTask)
            pending.call.reject("Expected a Pi Web event stream", "PROTOCOL")
            completionHandler(.cancel)
        } else {
            completionHandler(.allow)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let pending = tasks[dataTask] else { return }
        if pending.streaming {
            notifyListeners("streamBytes", data: ["requestId": pending.id, "bytes": data.base64EncodedString()])
        } else if pending.body.count + data.count <= 8 * 1024 * 1024 {
            pending.body.append(data)
        } else {
            tasks.removeValue(forKey: dataTask)
            pending.call.reject("Pi Web response exceeds the lab size limit", "PROTOCOL")
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let pending = tasks.removeValue(forKey: task) else { return }
        guard error == nil, pending.status != 0 else {
            if let failure = error as? URLError, (-1206 ... -1200).contains(failure.errorCode) {
                pending.call.reject("iOS could not establish trusted TLS. Check the workstation certificate and hostname.", "TLS")
            } else {
                pending.call.reject("Workstation request failed", "NETWORK")
            }
            return
        }
        pending.call.resolve(["status": pending.status, "body": String(decoding: pending.body, as: UTF8.self)])
    }
}
