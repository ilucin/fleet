import Foundation

// Codable mirrors of Fleet's web API (specified in plain/: core/web-api.plain and each area's module). The contract is
// add-only, so every field the server may omit is optional and unknown fields are ignored.

struct FleetResponse: Decodable {
    var `self`: String?
    var hosts: [FleetHost]
}

struct FleetHost: Decodable {
    var name: String
    var ok: Bool?
    /// A shared shed (others' sessions too), as opposed to one of my own machines.
    var shared: Bool?
    var error: String?
    var sessions: [Session]?
    /// `spawn: false`: the host runs no agent sessions.
    var spawn: Bool?
    var spawnDirs: [SpawnDir]?
    /// Allowed, offered only on request in New session.
    var hiddenSpawnDirs: [SpawnDir]?
}

struct SpawnDir: Decodable, Hashable { var label: String; var path: String }
struct ModelOption: Decodable, Hashable { var id: String; var label: String }

struct HarnessInfo: Decodable, Hashable {
    var id: String
    var label: String
    var command: String?
    var installed: Bool?
    var models: [ModelOption]?
    var defaultModel: String?
    var defaultEffort: String?
}
struct HarnessesResponse: Decodable { var harnesses: [HarnessInfo]? }

struct SpawnResponse: Decodable {
    var host: String?
    var name: String
    var tmuxSession: String?
    var harness: String?
    var usage: Usage?
    struct Usage: Decodable { var primary: String?; var note: String?; var fellBack: Bool? }
}

struct StackSpawnResponse: Decodable {
    var host: String?
    var stack: StackView?
    var created: Bool?
    var generated: Bool?
    var spawn: Spawned?
    struct StackView: Decodable { var label: String? }
    struct Spawned: Decodable { var host: String?; var name: String?; var tmuxSession: String? }
}

struct UsageCheck: Decodable {
    var enabled: Bool
    var harness: String?
    var fellBack: Bool?
    var primaryState: State?
    var fallback: Fallback?
    struct State: Decodable { var exhausted: Bool?; var reasons: [String]? }
    struct Fallback: Decodable { var harness: String?; var usable: Bool?; var whyNot: String? }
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
    /// When the model last finished a turn, and when the session was last opened (epoch ms).
    var replied_at: Double?
    var read_at: Double?
    /// The model replied since it was last opened (the host decides; older CLIs omit it).
    var unread: Bool?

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

    /// A stack's identity across hosts (its home host + id); nil when in none.
    var stackKey: String? { stack.map { "\($0.host ?? host)/\($0.id)" } }
    var isStackLead: Bool { stack?.lead != nil && stack?.lead == session_id }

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
    /// kind "scheduled": when the task runs, in words.
    var schedule: String?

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
    var models: [ModelOption]?
    var stacks: Flag?
    var memos: Flag?
    /// The optional features (§feat.registry): which are active on this server.
    var features: [Feature]?
    struct Uploads: Decodable { var maxMB: Double? }
    struct Feature: Decodable { var id: String; var active: Bool? }

    /// Live voice is offered when the server's `live` feature is active, as the web decides it.
    var liveActive: Bool { features?.first { $0.id == "live" }?.active ?? false }
    struct Flag: Decodable { var enabled: Bool? }
}

struct UploadResponse: Decodable { var host: String?; var path: String; var name: String?; var size: Int? }
struct TranscribeResponse: Decodable { var text: String; var model: String? }

struct Brief: Decodable {
    var exists: Bool?
    var markdown: String?
    var parsed: Parsed?
    var generating: Bool?
    var continuePrompt: String?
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

// MARK: Paused and Closed (GET /api/hosts/:host/dormant)

struct DormantResponse: Decodable {
    var host: String?
    var dormant: [DormantView]?
    var closed: [DormantView]?
}

/// One paused (dormant) or recently closed entry: a tmux session with its Claude sessions, or a
/// lone Claude session. Closed entries add `closedAt` and, when their tmux pane lives on, `tmuxSession`.
struct DormantView: Decodable, Hashable {
    var kind: String?
    /// What a restore takes: the tmux name, or the session id.
    var target: String
    var name: String?
    var since: String?
    var windows: Int?
    var panes: Int?
    var sessions: [DormantSession]?
    var slept: Bool?
    /// paused, asleep, relief, reboot; closed, auto, exited (§recov.reason-view).
    var reason: String?
    var reasonNote: String?
    var closedAt: String?
    var tmuxSession: String?
}

struct DormantSession: Decodable, Hashable {
    var sessionId: String
    var name: String?
    var title: String?
    var cwd: String?
    var label: String { [title, name].compactMap { $0 }.first { !$0.isEmpty } ?? String(sessionId.prefix(8)) }
}

struct DormantMessagesResponse: Decodable {
    var host: String?
    var id: String?
    var name: String?
    var title: String?
    var cwd: String?
    var state: String?
    var since: String?
    var messages: [Message]
    var total: Int?
    var truncated: Bool?
}

struct RestoreResponse: Decodable {
    var host: String?
    var restored: [Restored]?
    var failed: [Failed]?
    struct Restored: Decodable { var session: String?; var launched: [AnyDecodable]?; var warnings: [String]? }
    struct Failed: Decodable { var target: String; var error: String }
}

struct ReadResponse: Decodable { var readAt: Double? }
