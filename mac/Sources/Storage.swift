// photos.jpeg for macOS — catalog, thumbnails, file scanning and export writing.
import Foundation
import CryptoKit

enum PJError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let m) = self { return m }; return nil }
}

final class Storage {
    static let shared = Storage()

    static let rawExtensions: Set<String> = ["lfr", "lfp", "nef", "nrw", "gpr", "crw", "cr2", "cr3", "arw", "srf", "sr2", "dng", "orf", "rw2",
                                             "raf", "pef", "srw", "raw", "rwl", "erf", "3fr", "kdc", "dcr", "mrw", "mef", "mos", "iiq", "x3f"]
    static let standardExtensions: Set<String> = ["jpg", "jpeg", "jpe", "jfif", "png", "webp", "avif", "gif", "bmp", "tif", "tiff", "heic", "heif",
                                                  "hif", "jxl", "jp2", "j2k", "jpf", "jpx", "ico", "cur", "dib", "apng", "psd", "psb", "exr", "hdr", "pic", "pfm", "pbm", "pgm", "ppm", "pnm", "pam", "tga", "icb", "vda", "qoi"]
    static let videoExtensions: Set<String> = ["mp4", "mov", "m4v", "mkv", "webm", "mts", "m2ts", "mxf", "avi", "lrv", "360", "insv", "mpg", "mpeg", "m2v", "vob", "wmv", "flv", "3gp", "3g2", "mod", "tod", "dv", "ogv",
                                               "braw", "r3d", "ari", "arx", "crm", "nev"]
    static let imageExtensions = rawExtensions.union(standardExtensions)
    /// Everything the catalog can hold (photos + video)
    static let mediaExtensions = imageExtensions.union(videoExtensions)
    static let writableExtensions: Set<String> = ["jpg", "jpeg", "png", "webp", "tif", "tiff", "jxl", "dng", "psd", "json", "mp4", "mov"]

    let fm = FileManager.default
    let root: URL
    var catalogURL: URL { root.appendingPathComponent("catalog.json") }
    var thumbsURL: URL { root.appendingPathComponent("thumbs", isDirectory: true) }
    private var lastBackup = Date.distantPast
    private var dailyBackupDone = false

    private init() {
        if let dir = TestEnv.dataDir { root = dir; return }      // tests and development: see TestSupport.swift
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        root = support.appendingPathComponent("photos.jpeg", isDirectory: true)
    }

    func prepare() {
        try? fm.createDirectory(at: thumbsURL, withIntermediateDirectories: true)
    }

    static func isImage(_ path: String) -> Bool {
        imageExtensions.contains((path as NSString).pathExtension.lowercased())
    }
    static func isMedia(_ path: String) -> Bool {
        mediaExtensions.contains((path as NSString).pathExtension.lowercased())
    }
    static func isVideo(_ path: String) -> Bool {
        videoExtensions.contains((path as NSString).pathExtension.lowercased())
    }
    static func isRaw(_ path: String) -> Bool {
        rawExtensions.contains((path as NSString).pathExtension.lowercased())
    }

    // MARK: Catalog

    func loadCatalog() -> String? {
        for url in [catalogURL, catalogURL.appendingPathExtension("bak")] {
            if let s = try? String(contentsOf: url, encoding: .utf8), !s.isEmpty { return s }
        }
        return nil
    }

    func saveCatalog(_ json: String) throws {
        if !dailyBackupDone { dailyBackupDone = true; dailyBackup() }      // see Housekeeping.swift
        if Date().timeIntervalSince(lastBackup) > 600, fm.fileExists(atPath: catalogURL.path) {
            lastBackup = Date()
            let bak = catalogURL.appendingPathExtension("bak")
            try? fm.removeItem(at: bak)
            try? fm.copyItem(at: catalogURL, to: bak)
        }
        try json.data(using: .utf8)!.write(to: catalogURL, options: .atomic)
    }

    // MARK: Thumbnails

    static func safeId(_ id: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_-"))
        var out = ""
        for u in id.unicodeScalars.prefix(80) { out.unicodeScalars.append(allowed.contains(u) ? u : "_") }
        return out
    }
    func thumbURL(_ id: String) -> URL { thumbsURL.appendingPathComponent(Storage.safeId(id) + ".jpg") }

    // MARK: Models (a "lite" build leaves them out of the app and fetches each on first use)

    /// name → (size in bytes, SHA-256); the same table as windows/Models.cs
    static let models: [String: (size: Int, sha: String)] = [
        "u2netp.onnx": (4574861, "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8"),
        "efficientvit-seg-b1-ade20k.onnx": (19312501, "d6013483203730a1b12c700013bd440231d6778064ffdb63b0582785e40e89a5"),
        "face_detection_yunet_2023mar.onnx": (232589, "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
        "face_recognition_sface_2021dec.onnx": (38696353, "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
        "realesr-general-x4v3.onnx": (4866396, "924ebad6532777303582d4ce7811849b88869231a3ae7093e0f21200249df8d5"),
        "nafnet-sidd-width32-h.onnx": (58834928, "16bd968f41c22d8de75b9f1221a193ee38be1f891a80d6ae9d3cde12e20b4fd7"),
        "migan.onnx": (29546882, "593eba0b7e04730f1b61c0a3cbca68d97d8d6a7ff5c6a44a7b9d7fcd880fc5ae"),
        "lama_fp32.onnx": (208044816, "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6"),
        "depth-anything-v2-small-fp16.onnx": (49642442, "2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04"),
        "realesrgan-x4plus.onnx": (67051618, "4ed6a45a8185bde6c8d7c7790a6e80e3c5b9f608946f634021068dd0fd0473c8"),
        "ort.webgpu.min.mjs": (70742, "329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379"),
        "ort-wasm-simd-threaded.asyncify.mjs": (53457, "59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302"),
        "ort-wasm-simd-threaded.asyncify.wasm": (28747738, "ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec")
    ]
    /// Files no build carries: always downloaded on first use, from the repository's "models" folder (see windows/Models.cs)
    static let extraModels: Set<String> = ["nafnet-sidd-width32-h.onnx", "migan.onnx", "lama_fp32.onnx", "depth-anything-v2-small-fp16.onnx", "realesrgan-x4plus.onnx", "ort.webgpu.min.mjs", "ort-wasm-simd-threaded.asyncify.mjs", "ort-wasm-simd-threaded.asyncify.wasm"]
    static let extraBase = "https://raw.githubusercontent.com/jswyhart/photos.jpeg/main/models/"
    /// … and of those, the ones kept as files of the "models-1" release (too large for a repository folder)
    static let releasedModels: Set<String> = ["lama_fp32.onnx", "depth-anything-v2-small-fp16.onnx"]
    static let releasedBase = "https://github.com/jswyhart/photos.jpeg/releases/download/models-1/"
    static let modelBase = "https://raw.githubusercontent.com/jswyhart/photos.jpeg/main/src/vendor/ml/"
    var modelsURL: URL { root.appendingPathComponent("models", isDirectory: true) }

    private static var checkedModels: [String: Bool] = [:]
    private static let checkedLock = NSLock()
    /// The downloaded copy of a model, or nil when there is none, when the name is not one of ours, or when the
    /// copy is not the file this version expects (an older model, a damaged file): that one counts as missing and
    /// the next download replaces it. The size is looked at each session; the SHA-256 is worked out once and
    /// remembered in a small file next to the model (name + ".sha").
    func modelURL(_ name: String) -> URL? {
        guard let want = Storage.models[name] else { return nil }
        let u = modelsURL.appendingPathComponent(name)
        guard FileManager.default.fileExists(atPath: u.path) else { return nil }
        Storage.checkedLock.lock(); defer { Storage.checkedLock.unlock() }
        if let known = Storage.checkedModels[name] { return known ? u : nil }
        var ok = false
        let size = ((try? FileManager.default.attributesOfItem(atPath: u.path))?[.size] as? NSNumber)?.intValue ?? -1
        if size == want.size {
            let mark = modelsURL.appendingPathComponent(name + ".sha")
            if let said = try? String(contentsOf: mark, encoding: .utf8), said.trimmingCharacters(in: .whitespacesAndNewlines) == want.sha { ok = true }
            else if let data = try? Data(contentsOf: u, options: .mappedIfSafe) {
                ok = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() == want.sha
                if ok { try? want.sha.write(to: mark, atomically: true, encoding: .utf8) }
            }
        }
        Storage.checkedModels[name] = ok
        return ok ? u : nil
    }
    func modelStatus() -> [[String: Any]] {
        let bundled = Bundle.main.resourceURL!.appendingPathComponent("web/vendor/ml", isDirectory: true)
        return Storage.models.map { name, v in
            let have = FileManager.default.fileExists(atPath: bundled.appendingPathComponent(name).path) || modelURL(name) != nil
            // stale: a copy is there, but an older (or damaged) one — the download replaces it
            let stale = !have && FileManager.default.fileExists(atPath: modelsURL.appendingPathComponent(name).path)
            return ["name": name, "size": v.size, "have": have, "stale": stale, "extra": Storage.extraModels.contains(name)]
        }
    }
    /// Download one model from the app's repository, check its size and SHA-256, and keep it.
    func modelFetch(_ name: String) throws -> [String: Any] {
        guard let want = Storage.models[name], let url = URL(string: (Storage.releasedModels.contains(name) ? Storage.releasedBase : Storage.extraModels.contains(name) ? Storage.extraBase : Storage.modelBase) + name) else { throw PJError.message("That is not a model of this app") }
        if modelURL(name) != nil { return ["name": name, "ok": true] }
        let data: Data
        do { data = try Data(contentsOf: url) } catch { throw PJError.message("The download failed — is this Mac online?") }
        let sha = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard data.count == want.size, sha == want.sha else { throw PJError.message("The downloaded file is not the one this app expects, so it was not kept") }
        try FileManager.default.createDirectory(at: modelsURL, withIntermediateDirectories: true)
        try data.write(to: modelsURL.appendingPathComponent(name), options: .atomic)
        try? want.sha.write(to: modelsURL.appendingPathComponent(name + ".sha"), atomically: true, encoding: .utf8)
        Storage.checkedLock.lock(); Storage.checkedModels[name] = true; Storage.checkedLock.unlock()
        return ["name": name, "ok": true]
    }

    /// Catalog clean-up: counts (and, when asked, removes) the files in the thumbnail store that no photo,
    /// mask, fill or face of the catalog refers to any more. Files written in the last ten minutes are left
    /// alone: something may be about to refer to them. (There is no RAW cache on the Mac: Core Image develops.)
    func cleanStore(keep ids: [String], remove: Bool) -> [String: Any] {
        let keep = Set(ids.map { Storage.safeId($0).lowercased() + ".jpg" })
        var thumbs = 0, thumbBytes = 0, orphans = 0, orphanBytes = 0, removed = 0
        let cutoff = Date().addingTimeInterval(-600)
        let files = (try? FileManager.default.contentsOfDirectory(at: thumbsURL, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey])) ?? []
        for f in files {
            let v = try? f.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
            let size = v?.fileSize ?? 0
            thumbs += 1; thumbBytes += size
            if keep.contains(f.lastPathComponent.lowercased()) || (v?.contentModificationDate ?? Date()) > cutoff { continue }
            orphans += 1; orphanBytes += size
            if remove, (try? FileManager.default.removeItem(at: f)) != nil { removed += 1 }
        }
        return ["thumbs": thumbs, "thumbBytes": thumbBytes, "orphans": orphans, "orphanBytes": orphanBytes, "removed": removed,
                "rawFiles": 0, "rawBytes": 0, "rawRemoved": 0]
    }

    // MARK: Scanning

    func describe(_ url: URL) -> [String: Any]? {
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]),
              values.isRegularFile == true else { return nil }
        return [
            "path": url.path,
            "name": url.lastPathComponent,
            "size": values.fileSize ?? 0,
            "mtime": (values.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000,
            "folder": url.deletingLastPathComponent().path
        ]
    }

    func scan(paths: [String], limit: Int = 50_000) -> [[String: Any]] {
        var out: [[String: Any]] = []
        for p in paths {
            let url = URL(fileURLWithPath: p)
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: p, isDirectory: &isDir) else { continue }
            if isDir.boolValue {
                guard let en = fm.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
                                             options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { continue }
                var found: [URL] = []
                for case let f as URL in en where Storage.isMedia(f.path) {
                    found.append(f)
                    if found.count + out.count >= limit { break }
                }
                found.sort { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
                out.append(contentsOf: found.compactMap(describe))
            } else if Storage.isMedia(p), let d = describe(url) {
                out.append(d)
            }
            if out.count >= limit { break }
        }
        return out
    }

    // MARK: Export

    /// Writes data; mode is "unique" (pick a new name), "overwrite" or "skip". Returns the final path, or nil when skipped.
    func write(path: String, data: Data, mode: String) throws -> String? {
        guard path.hasPrefix("/") else { throw PJError.message("Invalid export path") }
        let url = URL(fileURLWithPath: path)
        guard Storage.writableExtensions.contains(url.pathExtension.lowercased()) else {
            throw PJError.message("Refusing to write this file type")
        }
        try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        var target = url
        if fm.fileExists(atPath: target.path) {
            switch mode {
            case "skip": return nil
            case "overwrite": break
            default:
                let base = url.deletingPathExtension().lastPathComponent, ext = url.pathExtension
                var i = 2
                repeat {
                    target = url.deletingLastPathComponent().appendingPathComponent("\(base)-\(i).\(ext)")
                    i += 1
                } while fm.fileExists(atPath: target.path)
            }
        }
        try data.write(to: target, options: .atomic)
        return target.path
    }

    /// Unique / overwrite / skip resolution for streaming writes. Returns nil when skipped.
    func resolveTarget(path: String, mode: String) throws -> URL? {
        guard path.hasPrefix("/") else { throw PJError.message("Invalid export path") }
        let url = URL(fileURLWithPath: path)
        guard Storage.writableExtensions.contains(url.pathExtension.lowercased()) else { throw PJError.message("Refusing to write this file type") }
        try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard fm.fileExists(atPath: url.path) else { return url }
        switch mode {
        case "skip": return nil
        case "overwrite": return url
        default:
            let base = url.deletingPathExtension().lastPathComponent, ext = url.pathExtension
            var i = 2, target = url
            repeat { target = url.deletingLastPathComponent().appendingPathComponent("\(base)-\(i).\(ext)"); i += 1 } while fm.fileExists(atPath: target.path)
            return target
        }
    }

    var optimizedMediaDir: URL { root.appendingPathComponent("optimized-media", isDirectory: true) }

    var defaultExportDir: String {
        let pictures = fm.urls(for: .picturesDirectory, in: .userDomainMask).first ?? fm.homeDirectoryForCurrentUser
        return pictures.appendingPathComponent("photos.jpeg Exports").path
    }
}
