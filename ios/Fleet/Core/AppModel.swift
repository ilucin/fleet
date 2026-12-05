import Foundation
import Observation
import SwiftUI

/// App-wide state: which server, its settings, and the polled session list.
@MainActor @Observable
final class AppModel {
    var serverURL: URL?
    var token: String?
    var settings: SettingsResponse?

    var hosts: [FleetHost] = []
    var listError: String?
    var lastLoaded: Date?
    /// `host/session_id` of the sessions linked to each bridge (slack, veranda, github, productive).
    var connected: [String: Set<String>] = [:]

    /// Voice mode across sessions: reading queues, the session on screen, replies seen (VoiceQueues).
    let voice = VoiceQueues()
    /// The app is in the foreground (scene phase `active`).
    var isActive = true

    private var pollTask: Task<Void, Never>?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var lastBridgesLoad: Date = .distantPast
    private var lastDormantLoad: Date = .distantPast

    init() {
        if let s = UserDefaults.standard.string(forKey: "serverURL") { serverURL = URL(string: s) }
        token = Keychain.get("token")
    }

    var client: FleetClient? { serverURL.map { FleetClient(baseURL: $0, token: token) } }
    var isConfigured: Bool { serverURL != nil }

    func configure(url: URL, token: String?) {
        serverURL = url
        self.token = token
        UserDefaults.standard.set(url.absoluteString, forKey: "serverURL")
        Keychain.set(token, for: "token")
        hosts = []
        settings = nil
    }

    func signOut() {
        stopPolling()
        serverURL = nil
        token = nil
        UserDefaults.standard.removeObject(forKey: "serverURL")
        Keychain.delete("token")
        hosts = []
    }

    // MARK: Polling (5 s, as the web UI; only while the app is active)

    func startPolling() {
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
        endBackgroundTask()
    }

    /// The app went to the background. With a session in voice mode, the list poll goes on for as
    /// long as iOS lets the app run (the background task's grace time, plus while a reply is read
    /// aloud), so a voice-mode session that replies meanwhile is notified; else polling stops.
    /// Once iOS suspends the app nothing runs: the banner says it on return (ios/README.md).
    func enteredBackground() {
        isActive = false
        guard isConfigured, allSessions.contains(where: { VoiceQueues.inVoiceMode($0.id) }) else { return stopPolling() }
        guard backgroundTask == .invalid else { return }
        // When the grace time ends the poll is not stopped: it goes on while a reading keeps the
        // app running, and freezes with the app when iOS suspends it.
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "voice-poll") { [weak self] in
            MainActor.assumeIsolated { self?.endBackgroundTask() }
        }
        startPolling()
    }

    func becameActive() {
        isActive = true
        endBackgroundTask()
        if isConfigured { startPolling() }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    func refresh() async {
        guard let client else { return }
        do {
            let fleet = try await client.fleet()
            hosts = fleet.hosts
            listError = nil
            lastLoaded = Date()
            voice.listed(allSessions, active: isActive)
        } catch {
            if (error as? URLError)?.code != .cancelled { listError = error.localizedDescription }
        }
        if settings == nil { settings = try? await client.settings() }
        if Date().timeIntervalSince(lastDormantLoad) > 30 {
            lastDormantLoad = Date()
            await loadDormant(client)
        }
        if Date().timeIntervalSince(lastBridgesLoad) > 20 {
            lastBridgesLoad = Date()
            await loadBridges(client)
        }
    }

    static let bridges = ["slack", "veranda", "github", "productive"]

    private func loadBridges(_ client: FleetClient) async {
        var result: [String: Set<String>] = [:]
        await withTaskGroup(of: (String, Set<String>).self) { group in
            for name in Self.bridges {
                group.addTask {
                    guard let r = try? await client.bridge(name), r.enabled != false else { return (name, []) }
                    return (name, Set((r.links ?? []).compactMap { l in
                        guard let session = l.session, let host = l.host ?? r.host else { return nil }
                        return "\(host)/\(session)"
                    }))
                }
            }
            for await (name, keys) in group { result[name] = keys }
        }
        connected = result
    }

    // MARK: Unread (§life.unread: the session's host decides; the app bridges until the next poll)

    /// `host/session_id` → the reply this app marked read through (its `replied_at`, then the server's `readAt`).
    private var readMarks: [String: Double] = [:]
    /// The reply each session was last marked read at: a failed mark is not retried for it.
    private var readAttempted: [String: Double] = [:]

    func isUnread(_ s: Session) -> Bool {
        if let local = readMarks[s.id] { return (s.replied_at ?? 0) > local }
        return s.unread == true
    }

    /// The open chat: mark it read when it is unread — on open, and again when a reply lands while it
    /// stays open. One write per reply, never per poll.
    func markReadIfUnread(_ s: Session) {
        if let local = readMarks[s.id], let r = s.read_at, r >= local { readMarks[s.id] = nil }
        guard isUnread(s), let replied = s.replied_at, !s.session_id.hasPrefix("pid-"),
              readAttempted[s.id] != replied, let client else { return }
        readAttempted[s.id] = replied
        let before = readMarks[s.id]
        readMarks[s.id] = replied
        Task {
            do {
                let r = try await client.markRead(s)
                if let at = r.readAt, (readMarks[s.id] ?? 0) <= at { readMarks[s.id] = at }
            } catch {
                readMarks[s.id] = before
            }
        }
    }

    // MARK: Paused and Closed (GET …/dormant every 30 s, as the web UI)

    struct HostDormant: Equatable { var host: String; var paused: [DormantView]; var closed: [DormantView] }
    var dormant: [HostDormant] = []
    /// `host/target` (`host/closed/target`) of the resumes in flight.
    var dormantBusy: Set<String> = []

    func loadDormant(_ client: FleetClient? = nil) async {
        guard let client = client ?? self.client else { return }
        let names = hosts.filter { $0.ok != false }.map(\.name)
        var got: [String: HostDormant?] = [:]
        await withTaskGroup(of: (String, HostDormant?).self) { group in
            for h in names {
                group.addTask {
                    do {
                        let r = try await client.dormant(host: h)
                        return (h, HostDormant(host: h, paused: r.dormant ?? [], closed: r.closed ?? []))
                    } catch let e as APIError where e.status == 404 || e.status == 501 {
                        return (h, HostDormant(host: h, paused: [], closed: [])) // predates session recovery
                    } catch {
                        return (h, nil) // transient: keep what we had
                    }
                }
            }
            for await (h, d) in group { got[h] = d }
        }
        dormant = names.compactMap { h in (got[h] ?? nil) ?? dormant.first { $0.host == h } }
            .filter { !$0.paused.isEmpty || !$0.closed.isEmpty }
    }

    /// Bring one back (starts agents); toasts the result and refreshes both lists.
    func resume(host: String, target: String, closed: Bool) async {
        guard let client else { return }
        let key = "\(host)/\(closed ? "closed/" : "")\(target)"
        dormantBusy.insert(key)
        defer { dormantBusy.remove(key) }
        do {
            let r = try await client.restore(host: host, target: target, closed: closed)
            let restored = r.restored ?? [], failed = r.failed ?? []
            let launched = restored.reduce(0) { $0 + ($1.launched?.count ?? 0) }
            let lines = (launched > 0 ? ["\(launched) Claude session\(launched == 1 ? "" : "s") resuming"] : [])
                + failed.map { "\($0.target): \($0.error)" } + restored.flatMap { $0.warnings ?? [] }
            show(restored.isEmpty ? "Nothing resumed" : "Resumed \(restored.compactMap(\.session).joined(separator: ", "))",
                 lines.isEmpty ? nil : lines.joined(separator: "\n"), error: restored.isEmpty || !failed.isEmpty)
        } catch {
            show("Resume failed", error.localizedDescription, error: true)
        }
        await loadDormant(client)
        await refresh()
    }

    func forget(host: String, target: String, closed: Bool) async {
        guard let client else { return }
        do {
            try await client.forget(host: host, target: target, closed: closed)
            show("Forgot \(target)", "It will not come back.")
        } catch {
            show("Forget failed", error.localizedDescription, error: true)
        }
        await loadDormant(client)
    }

    /// The Paused or Closed entries of these hosts that match the search, most recently down first.
    func dormantEntries(closed: Bool, hosts names: Set<String>, search: String) -> [DormantEntry] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        func at(_ v: DormantView) -> Date { Self.isoDate(v.closedAt ?? v.since) ?? .distantPast }
        return dormant.filter { names.contains($0.host) }
            .flatMap { h in (closed ? h.closed : h.paused).map { DormantEntry(host: h.host, view: $0, closed: closed) } }
            .filter { e in
                guard !q.isEmpty else { return true }
                let v = e.view
                return ([v.name, v.target, v.tmuxSession, e.host] + (v.sessions ?? []).flatMap { [$0.title, $0.name, $0.cwd] })
                    .compactMap { $0?.lowercased() }.contains { $0.contains(q) }
            }
            .sorted { at($0.view) > at($1.view) }
    }

    nonisolated static func isoDate(_ s: String?) -> Date? {
        guard let s else { return nil }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }

    // MARK: List

    /// Every session, snoozed ones included (a chat / its details stay open while snoozed).
    var allSessions: [Session] {
        hosts.flatMap { h in (h.sessions ?? []).map { var s = $0; if s.host.isEmpty { s.host = h.name }; return s } }
            .filter { $0.operator != true }
    }

    /// The list's sessions: snoozed ones are set aside until their time.
    var sessions: [Session] { allSessions.filter { !$0.isSnoozed } }

    // MARK: New session

    /// Hosts a session can start on: reachable, not `spawn: false`; mine first, shared sheds last.
    var spawnTargets: [FleetHost] {
        let ok = hosts.filter { $0.ok != false && $0.spawn != false }
        return ok.filter { $0.shared != true } + ok.filter { $0.shared == true }
    }

    /// GET …/harnesses per host, asked once per app run (nil inside: unknown / older server).
    var harnessCache: [String: [HarnessInfo]?] = [:]
    func loadHarnesses(_ host: String) async {
        guard harnessCache[host] == nil, let client else { return }
        let r = try? await client.harnesses(host: host)
        harnessCache[host] = .some(r?.harnesses)
    }

    /// The list opens this session (a freshly spawned one): replaces whatever is open.
    var openRequest: String?

    /// After a spawn: poll the fleet until the session registers (its tmux session or name), up to 45 s.
    func watchForSpawned(host: String, name: String, tmux: String?) async -> Session? {
        let deadline = Date().addingTimeInterval(45)
        while Date() < deadline {
            try? await Task.sleep(for: .milliseconds(1500))
            await refresh()
            if let s = allSessions.first(where: { $0.host == host && (($0.tmux_session != nil && $0.tmux_session == (tmux ?? name)) || $0.name == name) }) {
                return s
            }
        }
        return nil
    }

    /// A short confirmation at the bottom of the screen (web: the toasts).
    var toast: Toast?
    struct Toast: Equatable { var title: String; var detail: String?; var error = false; var loading = false; var id = UUID() }
    /// `sticky`: stays until replaced (a spawn being watched).
    @discardableResult
    func show(_ title: String, _ detail: String? = nil, error: Bool = false, loading: Bool = false, sticky: Bool = false) -> UUID {
        let t = Toast(title: title, detail: detail, error: error, loading: loading)
        toast = t
        if !sticky { Task { try? await Task.sleep(for: .seconds(error ? 5 : 3)); if toast?.id == t.id { toast = nil } } }
        return t.id
    }

    var unreachableHosts: [FleetHost] { hosts.filter { $0.ok == false } }

    func session(id: String) -> Session? { allSessions.first { $0.id == id } }

    func hostNames(in scope: HostScope) -> [String] {
        hosts.filter { scope.contains($0) }.map(\.name)
    }

    /// The kinds a session belongs to: bots, app panels and the bridges it is linked to.
    /// A stable colour per host, as on the web (sorted host names → host-0…3).
    func hostColor(_ host: String) -> Color {
        // Web: lib/format.ts hostColorSlot — sorted order while there are ≤ 4 hosts, else a hash of the name.
        let names = hosts.map(\.name).sorted()
        if names.count <= Theme.hosts.count, let i = names.firstIndex(of: host) { return Theme.hosts[i] }
        var hash: UInt32 = 0
        for ch in host.unicodeScalars { hash = hash &* 31 &+ ch.value }
        return Theme.hosts[Int(hash % UInt32(Theme.hosts.count))]
    }

    func kinds(of s: Session) -> Set<SessionKind> {
        var k: Set<SessionKind> = []
        if s.origin != nil { k.insert(.bots) }
        if s.embed != nil { k.insert(.apps) }
        if connected["slack"]?.contains(s.id) == true { k.insert(.slack) }
        if connected["veranda"]?.contains(s.id) == true { k.insert(.veranda) }
        if connected["github"]?.contains(s.id) == true { k.insert(.github) }
        if connected["productive"]?.contains(s.id) == true { k.insert(.productive) }
        return k
    }

    /// As the web UI: bot, app and linked sessions stay out of "Sessions" unless they wait on you.
    func matches(_ s: Session, kind: SessionKind) -> Bool {
        let k = kinds(of: s)
        if kind == .sessions { return k.isEmpty || s.state == .waiting }
        return k.contains(kind)
    }

    func scoped(_ scope: HostScope, host: String?) -> [Session] {
        let names = Set(hostNames(in: scope))
        return sessions.filter { names.contains($0.host) && (host == nil || $0.host == host) }
    }

    /// Kinds with at least one session in this scope ("Sessions" always).
    func availableKinds(_ scope: HostScope, host: String?) -> [SessionKind] {
        let list = scoped(scope, host: host)
        return SessionKind.allCases.filter { kind in kind == .sessions || list.contains { matches($0, kind: kind) } }
    }

    func count(_ scope: HostScope, host: String?, kind: SessionKind) -> Int {
        scoped(scope, host: host).filter { matches($0, kind: kind) }.count
    }

    /// The list as the web UI has it (lib/sessions.ts listView → clusterByStack → stackRuns):
    /// newest prompt first (one back from a snooze on top), one stack's sessions kept together
    /// under its lead, runs of 2+ as a stack entry.
    func entries(scope: HostScope, host: String?, kind: SessionKind, search: String) -> [ListEntry] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let now = Date().timeIntervalSince1970 * 1000
        func back(_ s: Session) -> Bool { (s.snooze?.until).map { $0 <= now } ?? false }
        let sorted = scoped(scope, host: host).filter { s in
            guard matches(s, kind: kind) else { return false }
            guard !q.isEmpty else { return true }
            return [s.display_title, s.name, s.gen_title, s.title, s.cwd, s.tmux_session, s.host, s.stack?.label]
                .compactMap { $0?.lowercased() }.contains { $0.contains(q) }
        }
        .sorted { back($0) != back($1) ? back($0) : $0.sortKey > $1.sortKey }
        return Self.stackRuns(Self.clusterByStack(sorted))
    }

    static func clusterByStack(_ list: [Session]) -> [Session] {
        var members: [String: [Session]] = [:]
        for s in list { if let k = s.stackKey { members[k, default: []].append(s) } }
        guard members.values.contains(where: { $0.count > 1 }) else { return list }
        var out: [Session] = [], done: Set<String> = []
        for s in list {
            guard let k = s.stackKey else { out.append(s); continue }
            if done.insert(k).inserted {
                let m = members[k] ?? [s]
                if let i = m.firstIndex(where: \.isStackLead), i > 0 {
                    out.append(m[i]); out += m[..<i]; out += m[(i + 1)...]
                } else { out += m }
            }
        }
        return out
    }

    static func stackRuns(_ list: [Session]) -> [ListEntry] {
        var out: [ListEntry] = []
        var i = 0
        while i < list.count {
            let k = list[i].stackKey
            var j = i + 1
            while let k, j < list.count, list[j].stackKey == k { j += 1 }
            if let k, j - i > 1 { out.append(.stack(key: k, sessions: Array(list[i..<j]))) } else { out.append(.session(list[i])) }
            i = j
        }
        return out
    }
}

/// One Paused (`closed: false`) or Closed entry of a host, for the list and Peek.
struct DormantEntry: Identifiable, Hashable {
    var host: String
    var view: DormantView
    var closed: Bool
    var id: String { "\(host)/\(closed ? "closed/" : "")\(view.target)" }
}

enum ListEntry: Identifiable {
    case session(Session)
    case stack(key: String, sessions: [Session])
    var id: String {
        switch self {
        case .session(let s): s.id
        case .stack(let k, _): "stack:" + k
        }
    }
    var sessions: [Session] {
        switch self {
        case .session(let s): [s]
        case .stack(_, let l): l
        }
    }
}

/// My own machines vs. the shared sheds (`shared: true` in /api/fleet).
enum HostScope: String, CaseIterable, Identifiable {
    case `private`, shared
    var id: String { rawValue }
    var label: String { self == .private ? "Private" : "Shared" }
    func contains(_ h: FleetHost) -> Bool { (h.shared == true) == (self == .shared) }
}

/// The web UI's set-aside filters: plain sessions, and those bots, apps or a bridge talk to.
enum SessionKind: String, CaseIterable, Identifiable {
    case sessions, bots, slack, veranda, github, productive, apps
    var id: String { rawValue }
    var label: String {
        switch self {
        case .sessions: "Sessions"
        case .bots: "Bots"
        case .slack: "Slack"
        case .veranda: "Veranda"
        case .github: "GitHub"
        case .productive: "Productive"
        case .apps: "Apps"
        }
    }
    var icon: String {
        switch self {
        case .sessions: "terminal.fill"
        case .bots: "gearshape.2.fill"
        case .slack: "number"
        case .veranda: "bubble.left.and.bubble.right.fill"
        case .github: "arrow.triangle.pull"
        case .productive: "checkmark.seal.fill"
        case .apps: "square.grid.2x2.fill"
        }
    }
    var tint: Color {
        switch self {
        case .sessions: .indigo
        case .bots: .teal
        case .slack: .purple
        case .veranda: .orange
        case .github: Color(.label)
        case .productive: .blue
        case .apps: .pink
        }
    }
}
