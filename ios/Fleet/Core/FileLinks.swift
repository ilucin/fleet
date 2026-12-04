import Foundation
import Observation

struct FileStat: Decodable, Hashable, Identifiable {
    var input: String
    var path: String
    var rel: String?
    var line: Int?
    var col: Int?
    var exists: Bool
    var forbidden: Bool?
    var isFile: Bool?
    var isDir: Bool?
    var size: Int?
    var mtime: Double?
    /// markdown, text, image, pdf, other
    var kind: String?
    var id: String { path + (line.map { ":\($0)" } ?? "") }
}

struct FileStatResponse: Decodable { var files: [FileStat]? }

/// Which paths mentioned in one session's chat exist on its host (web: hooks/useFileLinks.ts).
/// `request` batches `POST …/files/stat` (debounced); a path that did not exist is asked again
/// after a minute, since the agent may create it.
@MainActor @Observable
final class FileLinks {
    private(set) var version = 0
    @ObservationIgnored private var entries: [String: (stat: FileStat?, at: Date)] = [:]
    @ObservationIgnored private var queued: Set<String> = []
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var flushTask: Task<Void, Never>?
    @ObservationIgnored private var unsupportedUntil = Date.distantPast
    @ObservationIgnored var client: (() -> (FleetClient, Session)?)?

    func request(_ paths: [String]) {
        let now = Date()
        guard now > unsupportedUntil else { return }
        var added = false
        for p in paths {
            if let e = entries[p], e.stat?.exists == true || now.timeIntervalSince(e.at) < 60 { continue }
            if queued.contains(p) || inFlight.contains(p) { continue }
            queued.insert(p)
            added = true
        }
        if added && flushTask == nil {
            flushTask = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(150))
                await self?.flush()
            }
        }
    }

    private func flush() async {
        flushTask = nil
        guard let (client, session) = client?() else { return }
        let batch = Array(queued.prefix(200))
        guard !batch.isEmpty else { return }
        batch.forEach { queued.remove($0); inFlight.insert($0) }
        defer {
            batch.forEach { inFlight.remove($0) }
            if !queued.isEmpty && flushTask == nil { flushTask = Task { [weak self] in await self?.flush() } }
        }
        do {
            let r = try await client.fileStat(session, paths: batch)
            let now = Date()
            var seen: Set<String> = []
            for f in r.files ?? [] { entries[f.input] = (f, now); seen.insert(f.input) }
            for p in batch where !seen.contains(p) { entries[p] = (nil, now) }
            version += 1
        } catch let e as APIError where [404, 405, 501].contains(e.status) {
            unsupportedUntil = Date().addingTimeInterval(300)
        } catch {}
    }

    /// An existing regular file, or nil.
    func file(_ raw: String) -> FileStat? {
        _ = version
        guard let s = entries[raw]?.stat, s.exists, s.isFile == true else { return nil }
        return s
    }

    func isLink(_ raw: String) -> Bool { file(raw) != nil }

    @ObservationIgnored private var dataCache: [String: Data] = [:]

    /// The bytes of a linked file (thumbnails), cached for the session.
    func data(_ stat: FileStat) async -> Data? {
        if let d = dataCache[stat.path] { return d }
        guard let (client, session) = client?(), let d = try? await client.fileRaw(session, path: stat.path) else { return nil }
        dataCache[stat.path] = d
        return d
    }

    /// Looks one path up now (links inside a previewed file).
    func stat(_ raw: String) async -> FileStat? {
        if let f = file(raw) { return f }
        guard let (client, session) = client?() else { return nil }
        guard let r = try? await client.fileStat(session, paths: [raw]), let f = r.files?.first else { return nil }
        entries[raw] = (f, Date())
        return f.exists && f.isFile == true ? f : nil
    }
}

/// A tappable file reference travels through `openURL` as `fleet-file:<raw>`.
enum FileURL {
    static let scheme = "fleet-file"
    static func make(_ raw: String) -> URL? {
        var c = URLComponents()
        c.scheme = scheme
        c.path = raw
        return c.url
    }
    static func raw(_ url: URL) -> String? {
        guard url.scheme == scheme else { return nil }
        return URLComponents(url: url, resolvingAgainstBaseURL: false)?.path
    }
}
