// photos.jpeg for macOS — updates.
//
// The release workflow puts a small update-mac.json next to each release's files:
//   { "version": "2.5.0", "url": "https://…/photos.jpeg-2.5.0-mac-universal.dmg",
//     "sha256": "<hex>", "notes": "…", "changes": ["…", …] }
// …/releases/latest/download/update-mac.json always answers with the newest one.
//
// When its version is higher than this app's, the editor shows what is new (src/js/updates.js).
// The disk image is downloaded to the Downloads folder, its SHA-256 is checked against the
// manifest, and it is opened: the app is dragged onto Applications as on a first install. (The app
// is not signed with a Developer ID, so it cannot replace itself the way a notarized app could.)
// Nothing is sent except the request for the manifest.
import AppKit
import CryptoKit

enum Updater {
    static let manifest = TestEnv.updateURL ?? "https://github.com/jswyhart/photos.jpeg/releases/latest/download/update-mac.json"

    struct Info {
        let version: String
        let url: URL
        let sha: String
        let notes: String
        let changes: [String]
    }
    private static let lock = NSLock()
    private static var latest: Info?
    private static var downloaded: URL?

    static var current: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0" }

    /// "2.10.0" is newer than "2.9.3": compared number by number.
    static func newer(_ a: String, than b: String) -> Bool {
        let x = a.split(separator: ".").map { Int($0) ?? 0 }, y = b.split(separator: ".").map { Int($0) ?? 0 }
        for i in 0..<max(x.count, y.count) {
            let p = i < x.count ? x[i] : 0, q = i < y.count ? y[i] : 0
            if p != q { return p > q }
        }
        return false
    }

    /// One request, waited for (this runs on the bridge's background queue). Returns the body and the status code.
    private static func fetch(_ url: URL) throws -> (Data, Int) {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.setValue("photos.jpeg-updater", forHTTPHeaderField: "User-Agent")
        let done = DispatchSemaphore(value: 0)
        var out: (Data, Int)?
        var failure: Error?
        URLSession.shared.dataTask(with: req) { data, response, error in
            if let error = error { failure = error }
            else { out = (data ?? Data(), (response as? HTTPURLResponse)?.statusCode ?? 0) }
            done.signal()
        }.resume()
        done.wait()
        if let failure = failure { throw PJError.message("The check for updates did not get an answer: \(failure.localizedDescription)") }
        return out ?? (Data(), 0)
    }

    /// What the editor asks for: { supported, current, latest ("" = up to date), notes, changes, how, canInstall }.
    static func check() throws -> [String: Any] {
        var answer: [String: Any] = ["supported": true, "current": current, "latest": "", "notes": "", "changes": [String](), "how": "dmg", "canInstall": true]
        guard let url = URL(string: manifest) else { return answer }
        let (data, status) = try fetch(url)
        lock.lock(); latest = nil; lock.unlock()
        if status == 404 { return answer }                 // the newest release carries no update information
        guard status == 200, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = obj["version"] as? String else { throw PJError.message("The update information is not valid.") }
        guard newer(version, than: current) else { return answer }
        // over https only; the automated tests (TestSupport.swift) serve a made-up release from this computer
        let local = { (u: URL) in TestEnv.updateURL != nil && u.scheme == "http" && u.host == "127.0.0.1" }
        guard let link = obj["url"] as? String, let file = URL(string: link), file.scheme == "https" || local(file),
              let sha = (obj["sha256"] as? String)?.lowercased(), sha.count == 64 else { throw PJError.message("The update information is not valid.") }
        let info = Info(version: version, url: file, sha: sha, notes: obj["notes"] as? String ?? "", changes: (obj["changes"] as? [String] ?? []).filter { !$0.isEmpty })
        lock.lock(); latest = info; lock.unlock()
        answer["latest"] = info.version; answer["notes"] = info.notes; answer["changes"] = Array(info.changes.prefix(60))
        return answer
    }

    /// Download the disk image to the Downloads folder and check it against the manifest. progress: 0…1.
    static func download(_ progress: @escaping (Double) -> Void) throws -> [String: Any] {
        lock.lock(); var info = latest; lock.unlock()
        if info == nil { _ = try check(); lock.lock(); info = latest; lock.unlock() }
        guard let want = info else { throw PJError.message("There is no newer version to download.") }
        let fm = FileManager.default
        let folder = TestEnv.dataDir ?? fm.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory
        let target = folder.appendingPathComponent("photos.jpeg-\(want.version).dmg")

        let done = DispatchSemaphore(value: 0)
        var failure: String?
        let task = URLSession.shared.downloadTask(with: want.url) { temp, response, error in
            defer { done.signal() }
            if let error = error { failure = "The download failed: \(error.localizedDescription)"; return }
            guard let temp = temp, (response as? HTTPURLResponse)?.statusCode == 200 else { failure = "The download failed — is this Mac online?"; return }
            do {
                try? fm.removeItem(at: target)
                try fm.moveItem(at: temp, to: target)      // the temporary file is gone once this block returns
            } catch { failure = "The update could not be saved to the Downloads folder: \(error.localizedDescription)" }
        }
        var said = -1.0
        let watch = task.progress.observe(\.fractionCompleted) { p, _ in
            let f = p.fractionCompleted
            if f - said >= 0.01 { said = f; progress(min(1, f)) }
        }
        task.resume()
        done.wait()
        watch.invalidate()
        if let failure = failure { throw PJError.message(failure) }

        guard let bytes = try? Data(contentsOf: target, options: .mappedIfSafe) else { throw PJError.message("The downloaded update could not be read.") }
        let sha = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        guard sha == want.sha else {
            try? fm.removeItem(at: target)
            throw PJError.message("The downloaded update doesn't match its published checksum, so it was not kept.")
        }
        progress(1)
        lock.lock(); downloaded = target; lock.unlock()
        return ["ready": true, "version": want.version, "path": target.path]
    }

    /// Open the downloaded disk image: the app is dragged onto Applications from there.
    static func install() throws -> [String: Any] {
        lock.lock(); let file = downloaded; lock.unlock()
        guard let file = file, FileManager.default.fileExists(atPath: file.path) else { throw PJError.message("The update has not been downloaded yet.") }
        DispatchQueue.main.async { NSWorkspace.shared.open(file) }
        return ["opened": true]
    }
}
