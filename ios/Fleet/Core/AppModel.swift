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

    private var pollTask: Task<Void, Never>?
    private var lastGroupsLoad: Date = .distantPast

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
    }

    // MARK: List

    var sessions: [Session] {
        hosts.flatMap { h in (h.sessions ?? []).map { var s = $0; if s.host.isEmpty { s.host = h.name }; return s } }
            .filter { $0.operator != true && !$0.isSnoozed }
    }

    var unreachableHosts: [FleetHost] { hosts.filter { $0.ok == false } }

    func session(id: String) -> Session? { sessions.first { $0.id == id } }

    /// Sections like the web UI's grouped list: the grouping pass's groups when it runs,
    /// else by repo. Inside a section: waiting first, then most recent. Sections with someone
    /// waiting first, then someone busy, then by size.
    func sections(filter: ListFilter, search: String) -> [SessionSection] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let visible = sessions.filter { s in
            guard filter.matches(s) else { return false }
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

enum ListFilter: String, CaseIterable, Identifiable {
    case all, waiting, busy, idle, bots
    var id: String { rawValue }
    var label: String {
        switch self {
        case .all: "All"
        case .waiting: "Needs you"
        case .busy: "Working"
        case .idle: "Idle"
        case .bots: "Bots & apps"
        }
    }
    func matches(_ s: Session) -> Bool {
        if self == .bots { return s.isSetAside }
        if s.isSetAside && s.state != .waiting { return false }
        switch self {
        case .all, .bots: return true
        case .waiting: return s.state == .waiting
        case .busy: return s.state == .busy
        case .idle: return s.state == .idle
        }
    }
}
