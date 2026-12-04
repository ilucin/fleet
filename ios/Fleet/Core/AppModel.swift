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
    var groups: GroupsResponse?
    var listError: String?
    var lastLoaded: Date?
    /// `host/session_id` of the sessions linked to each bridge (slack, veranda, github, productive).
    var connected: [String: Set<String>] = [:]

    private var pollTask: Task<Void, Never>?
    private var lastGroupsLoad: Date = .distantPast
    private var lastBridgesLoad: Date = .distantPast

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
        groups = nil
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
    }

    func refresh() async {
        guard let client else { return }
        do {
            let fleet = try await client.fleet()
            hosts = fleet.hosts
            listError = nil
            lastLoaded = Date()
        } catch {
            if (error as? URLError)?.code != .cancelled { listError = error.localizedDescription }
        }
        if settings == nil { settings = try? await client.settings() }
        if Date().timeIntervalSince(lastGroupsLoad) > 30 {
            lastGroupsLoad = Date()
            groups = try? await client.groups()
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

    // MARK: List

    var sessions: [Session] {
        hosts.flatMap { h in (h.sessions ?? []).map { var s = $0; if s.host.isEmpty { s.host = h.name }; return s } }
            .filter { $0.operator != true && !$0.isSnoozed }
    }

    var unreachableHosts: [FleetHost] { hosts.filter { $0.ok == false } }

    func session(id: String) -> Session? { sessions.first { $0.id == id } }

    func hostNames(in scope: HostScope) -> [String] {
        hosts.filter { scope.contains($0) }.map(\.name)
    }

    /// The kinds a session belongs to: bots, app panels and the bridges it is linked to.
    /// A stable colour per host, as on the web (sorted host names → host-0…3).
    func hostColor(_ host: String) -> Color {
        let names = hosts.map(\.name).sorted()
        let i = names.firstIndex(of: host) ?? abs(host.hashValue)
        return Theme.hosts[i % Theme.hosts.count]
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

    /// Sections like the web UI's grouped list: the grouping pass's groups when it runs,
    /// else by repo. Inside a section: waiting first, then most recent. Sections with someone
    /// waiting first, then someone busy, then by size.
    func sections(scope: HostScope, host: String?, kind: SessionKind, search: String) -> [SessionSection] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let visible = scoped(scope, host: host).filter { s in
            guard matches(s, kind: kind) else { return false }
            guard !q.isEmpty else { return true }
            return [s.display_title, s.name, s.gen_title, s.title, s.cwd, s.tmux_session, s.host]
                .compactMap { $0?.lowercased() }.contains { $0.contains(q) }
        }

        var buckets: [String: (label: String, items: [Session])] = [:]
        var order: [String] = []
        let groupList = (groups?.enabled == true) ? (groups?.groups ?? []) : []
        var memberOf: [String: GroupsResponse.Group] = [:]
        for g in groupList { for m in g.members ?? [] where memberOf["\(m.host)/\(m.id)"] == nil { memberOf["\(m.host)/\(m.id)"] = g } }

        for s in visible {
            let key: String, label: String
            if !groupList.isEmpty {
                if let g = memberOf[s.id] ?? s.pid.flatMap({ memberOf["\(s.host)/\($0)"] }) {
                    key = "g:" + g.id; label = g.label
                } else { key = "~ungrouped"; label = "Ungrouped" }
            } else {
                key = "r:" + s.repoKey; label = s.repoKey
            }
            if buckets[key] == nil { buckets[key] = (label, []); order.append(key) }
            buckets[key]!.items.append(s)
        }

        func rank(_ s: Session) -> Int { s.state == .waiting ? 0 : 1 }
        var result = order.map { key -> SessionSection in
            let b = buckets[key]!
            let items = b.items.sorted { rank($0) != rank($1) ? rank($0) < rank($1) : $0.sortKey > $1.sortKey }
            return SessionSection(id: key, label: b.label, sessions: items)
        }
        result.sort { a, b in
            if a.id == "~ungrouped" || b.id == "~ungrouped" { return b.id == "~ungrouped" && a.id != "~ungrouped" }
            if a.waiting != b.waiting { return a.waiting > b.waiting }
            if a.busy != b.busy { return a.busy > b.busy }
            if a.sessions.count != b.sessions.count { return a.sessions.count > b.sessions.count }
            return a.label.localizedCaseInsensitiveCompare(b.label) == .orderedAscending
        }
        return result
    }
}

struct SessionSection: Identifiable {
    var id: String
    var label: String
    var sessions: [Session]
    var waiting: Int { sessions.filter { $0.state == .waiting }.count }
    var busy: Int { sessions.filter { $0.state == .busy }.count }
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
