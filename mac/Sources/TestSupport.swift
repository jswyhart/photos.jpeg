// photos.jpeg for macOS — what the automated tests (tests/run.sh) and development use.
// Nothing here is active unless the app is started with these environment variables:
//   PJ_DATA_DIR    keep the catalog, thumbnails and models in this folder instead of Application Support
//   PJ_WEB_ROOT    serve the editor from this folder (the repository's src) instead of the bundled copy
//   PJ_UPDATE_URL  ask this address for updates
//   PJ_TEST_PORT   answer on 127.0.0.1:<port>: POST /eval runs the request body as the body of an async
//                  JavaScript function in the editor and replies with what it returns (the Windows suite
//                  uses the web view's debugging port for this; WKWebView has none)
import AppKit
import WebKit
import Network

enum TestEnv {
    private static func value(_ name: String) -> String? {
        guard let v = ProcessInfo.processInfo.environment[name], !v.isEmpty else { return nil }
        return v
    }
    static let dataDir: URL? = value("PJ_DATA_DIR").map { URL(fileURLWithPath: $0, isDirectory: true) }
    static let webRoot: URL? = value("PJ_WEB_ROOT").map { URL(fileURLWithPath: $0, isDirectory: true) }
    static let updateURL: String? = value("PJ_UPDATE_URL")
    static let port: UInt16? = value("PJ_TEST_PORT").flatMap { UInt16($0) }
    /// A run on a scratch catalog: nothing of it may reach the real one, the page's own storage included.
    static var isolated: Bool { dataDir != nil }
}

/// A one-request-per-connection HTTP listener on the loopback address.
final class TestServer {
    private let listener: NWListener
    private weak var app: AppDelegate?
    private let queue = DispatchQueue(label: "pj.test")

    init?(port: UInt16, app: AppDelegate) {
        let params = NWParameters.tcp
        params.requiredInterfaceType = .loopback
        params.allowLocalEndpointReuse = true
        guard let p = NWEndpoint.Port(rawValue: port), let l = try? NWListener(using: params, on: p) else { return nil }
        listener = l
        self.app = app
        l.newConnectionHandler = { [weak self] c in self?.accept(c) }
        l.start(queue: queue)
    }

    private func accept(_ c: NWConnection) {
        c.start(queue: queue)
        read(c, Data())
    }

    private func read(_ c: NWConnection, _ soFar: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            guard let self = self else { return }
            var buf = soFar
            if let data = data { buf.append(data) }
            if let (head, body) = self.split(buf) {
                let lines = head.components(separatedBy: "\r\n")
                var length = 0
                for l in lines.dropFirst() {
                    let kv = l.split(separator: ":", maxSplits: 1)
                    if kv.count == 2, kv[0].lowercased() == "content-length" { length = Int(kv[1].trimmingCharacters(in: .whitespaces)) ?? 0 }
                }
                if body.count >= length { self.serve(c, lines.first ?? "", body.prefix(length)); return }
            }
            if done || error != nil { c.cancel(); return }
            self.read(c, buf)
        }
    }

    private func split(_ buf: Data) -> (String, Data)? {
        guard let r = buf.range(of: Data("\r\n\r\n".utf8)), let head = String(data: buf[buf.startIndex..<r.lowerBound], encoding: .utf8) else { return nil }
        return (head, Data(buf[r.upperBound...]))
    }

    private func serve(_ c: NWConnection, _ requestLine: String, _ body: Data) {
        let parts = requestLine.split(separator: " ")
        let path = parts.count > 1 ? String(parts[1]) : "/"
        DispatchQueue.main.async { [weak self] in
            guard let app = self?.app else { c.cancel(); return }
            if path.hasPrefix("/ready") { self?.send(c, ["ok": true, "ready": app.isRendererReady]); return }
            guard path.hasPrefix("/eval"), let source = String(data: body, encoding: .utf8), let web = app.web else {
                self?.send(c, ["ok": false, "error": "POST /eval with JavaScript in the body"]); return
            }
            web.callAsyncJavaScript(source, arguments: [:], in: nil, in: .page) { result in
                switch result {
                case .success(let v):
                    let value: Any = JSONSerialization.isValidJSONObject([v]) ? v : NSNull()
                    self?.send(c, ["ok": true, "value": value])
                case .failure(let e):
                    let info = (e as NSError).userInfo
                    let message = info["WKJavaScriptExceptionMessage"] as? String ?? e.localizedDescription
                    self?.send(c, ["ok": false, "error": message])
                }
            }
        }
    }

    private func send(_ c: NWConnection, _ object: [String: Any]) {
        let body = (try? JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed])) ?? Data("{\"ok\":false}".utf8)
        var out = Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8)
        out.append(body)
        c.send(content: out, completion: .contentProcessed { _ in c.cancel() })
    }
}
