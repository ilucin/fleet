import Foundation

// Codable mirrors of Fleet's web API (docs/architecture.md → HTTP API). The contract is
// add-only, so every field the server may omit is optional and unknown fields are ignored.

struct FleetResponse: Decodable {
    var `self`: String?
    var hosts: [FleetHost]
}

struct FleetHost: Decodable {
    var name: String
    var ok: Bool?
    var error: String?
    var sessions: [Session]?
}

struct Session: Decodable, Identifiable, Hashable {
    var host: String
    var session_id: String
    var display_title: String?
    var name: String?
    var gen_title: String?
    var title: String?
    var status: String?
    var waiting_for: String?
    var updated_at: Double?
    var prompted_at: Double?
    var `operator`: Bool?
    var stack: Stack?
    var snooze: Snooze?
    var done: Done?
    var cwd: String?
    var harness: String?
    var model: String?
    var backend: String?
    var tmux_session: String?
    var pid: Int?
    var context: Context?
    var background: Background?
    var git: Git?
    var origin: Origin?
    var embed: String?

    struct Origin: Decodable, Hashable { var job: String?; var run: String? }
    struct Stack: Decodable, Hashable { var id: String; var label: String?; var host: String?; var lead: String? }
    struct Snooze: Decodable, Hashable { var at: Double?; var until: Double? }
    struct Done: Decodable, Hashable { var at: Double?; var note: String? }
    struct Context: Decodable, Hashable { var used: Double?; var window: Double?; var pct: Double?; var model: String? }
    struct Git: Decodable, Hashable { var branch: String?; var root: String?; var repo: String? }
    struct Background: Decodable, Hashable {
        var agents: [Agent]?
        var shells: Int?
        struct Agent: Decodable, Hashable { var id: String?; var description: String?; var activity: String? }
    }

    var id: String { "\(host)/\(session_id)" }

    /// Started by a bot or an app's embedded panel: kept out of the main list unless it needs you.
    var isSetAside: Bool { origin != nil || embed != nil }

    /// Same order as the web UI (lib/title.ts): chosen name, then generated title, then the id.
    var displayTitle: String {
        for t in [display_title, name, gen_title] {
            if let t, !t.trimmingCharacters(in: .whitespaces).isEmpty { return t }
        }
        return String(session_id.prefix(8))
    }

    var state: SessionState { SessionState(rawValue: status ?? "") ?? .unknown }
    var lastActivity: Date? { updated_at.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var sortKey: Double { prompted_at ?? updated_at ?? 0 }

    var isSnoozed: Bool {
        guard let until = snooze?.until else { return false }
        return until > Date().timeIntervalSince1970 * 1000
    }

    /// Repo name for the fallback grouping: the cwd without a worktree suffix.
    var repoKey: String {
        guard var p = cwd, !p.isEmpty else { return "Other" }
        for marker in ["/.claude/worktrees/", "/.worktrees/", "/worktrees/"] {
            if let r = p.range(of: marker) { p = String(p[..<r.lowerBound]) }
        }
        return (p as NSString).lastPathComponent
    }
}

enum SessionState: String {
    case busy, idle, waiting, unknown
    var label: String {
        switch self {
        case .busy: "working"
        case .idle: "idle"
        case .waiting: "needs you"
        case .unknown: "unknown"
        }
    }
}

struct GroupsResponse: Decodable {
    var enabled: Bool?
    var groups: [Group]?
    struct Group: Decodable {
        var id: String
        var label: String
        var members: [Member]?
    }
    struct Member: Decodable { var host: String; var id: String }
}

struct MessagesResponse: Decodable {
    var status: String?
    var name: String?
    var messages: [Message]
    var total: Int?
    var truncated: Bool?
    var queue: Queue?
    struct Queue: Decodable { var items: [QueueItem]?; var paused: Bool?; var held: Bool? }
    struct QueueItem: Decodable, Hashable { var id: String; var text: String }
}

struct Message: Decodable, Hashable {
    var role: String?
    var kind: String?
    var text: String
    var ts: Double?
    var final: Bool?
    var name: String?
    var args: String?
    var id: String?
    var questions: [Question]?
    var answers: [String?]?
    var declined: Bool?
    var queued: Bool?

    struct Question: Decodable, Hashable {
        var question: String
        var header: String?
        var multiSelect: Bool?
        var options: [Option]
        var noOther: Bool?
        struct Option: Decodable, Hashable { var label: String; var description: String? }
    }

    var isFinalAssistant: Bool { kind == "assistant" && final != false }
    var date: Date? { ts.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

struct SettingsResponse: Decodable {
    var apiVersion: Int?
    var `self`: String?
    var uploads: Uploads?
    var transcribe: Flag?
    var speak: Flag?
    struct Uploads: Decodable { var maxMB: Double? }
    struct Flag: Decodable { var enabled: Bool? }
}

struct UploadResponse: Decodable { var host: String?; var path: String; var name: String?; var size: Int? }
struct TranscribeResponse: Decodable { var text: String; var model: String? }

struct Brief: Decodable {
    var exists: Bool?
    var markdown: String?
    var parsed: Parsed?
    var generating: Bool?
    struct Parsed: Decodable { var summary: String?; var resources: [Resource]?; var todos: [Todo]? }
    struct Resource: Decodable, Hashable { var kind: String?; var label: String?; var url: String?; var path: String?; var text: String; var prState: String? }
    struct Todo: Decodable, Hashable { var done: Bool; var text: String }
}

/// One connection of a session to Slack, GitHub, Productive or Veranda, flattened for display.
struct Connection: Hashable, Identifiable {
    var id: String
    var kind: String
    var title: String
    var url: String?
    var detail: String?
}

/// The four bridges answer the same outline; only the link fields differ.
struct BridgeResponse: Decodable {
    var enabled: Bool?
    var configured: Bool?
    var host: String?
    var links: [Link]?
    struct Link: Decodable {
        var id: String?
        var host: String?
        var session: String?
        // Slack
        var channel: String?
        var permalink: String?
        var dm: DM?
        // GitHub / Productive
        var repo: String?
        var number: Int?
        var url: String?
        var title: String?
        var taskId: String?
        // Veranda
        var room: String?
        var asleep: Bool?
        struct DM: Decodable { var name: String? }
    }
}
