import Foundation
import Observation

/// One open session: polls its transcript (3 s, plus quick polls after a send) and sends text.
/// In voice mode each load hands the final replies to the reading queue (`onLoaded`, VoiceQueues).
@MainActor @Observable
final class ChatModel {
    let sessionID: String
    var messages: [Message] = []
    var queue: [MessagesResponse.QueueItem] = []
    var status: SessionState = .unknown
    var truncated = false
    var error: String?
    var loaded = false
    var pending: [Pending] = []
    var limit = 60

    struct Pending: Identifiable, Hashable { var id = UUID(); var text: String; var at = Date() }

    var voiceMode: Bool {
        didSet { UserDefaults.standard.set(voiceMode, forKey: VoiceQueues.voiceModeKey(sessionID)) }
    }

    /// After every successful load (the screen feeds the voice queue from it).
    var onLoaded: (() -> Void)?

    private var pollTask: Task<Void, Never>?

    init(sessionID: String) {
        self.sessionID = sessionID
        voiceMode = VoiceQueues.inVoiceMode(sessionID)
    }

    /// The final replies in chat order, for the voice queue (web: lib/operator.ts conversation).
    var replies: [VoiceReply] {
        messages.filter { $0.isFinalAssistant && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .map { VoiceReply(text: $0.text, ts: $0.ts) }
    }

    func start(app: AppModel) {
        guard pollTask == nil else { return }
        let id = sessionID
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                if let c = app.client, let s = app.session(id: id) { await self.load(c, s) }
                // Until the first load (the list may still be on its way), retry quickly.
                try? await Task.sleep(for: self.loaded ? .seconds(3) : .milliseconds(300))
            }
        }
    }

    func stop() { pollTask?.cancel(); pollTask = nil }

    func load(_ client: FleetClient, _ s: Session) async {
        do {
            let r = try await client.messages(s, limit: limit)
            messages = r.messages
            queue = r.queue?.items ?? []
            status = SessionState(rawValue: r.status ?? "") ?? .unknown
            truncated = r.truncated ?? false
            error = nil
            loaded = true
            reconcilePending()
            onLoaded?()
        } catch {
            print("messages load failed:", error)
            if (error as? URLError)?.code != .cancelled { self.error = error.localizedDescription }
        }
    }

    /// Optimistic bubbles stay until the transcript shows the message (or 30 s pass).
    private func reconcilePending() {
        let recentUser = messages.suffix(12).filter { $0.kind == "user" }.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
        pending.removeAll { p in
            recentUser.contains(p.text.trimmingCharacters(in: .whitespacesAndNewlines))
                || queue.contains { $0.text == p.text }
                || Date().timeIntervalSince(p.at) > 30
        }
    }

    func send(_ text: String, client: FleetClient, session: Session) async throws {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        pending.append(Pending(text: t))
        do {
            if status == .busy || session.state == .busy {
                try await client.queue(session, text: t)
            } else {
                try await client.send(session, text: t)
            }
        } catch {
            pending.removeAll { $0.text == t }
            throw error
        }
        for delay in [0.8, 2.0] {
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(delay))
                await self?.load(client, session)
            }
        }
    }

    static let voiceTag = "[voice mode]"

    static func tagVoice(_ text: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty || t.hasPrefix(voiceTag) ? t : "\(voiceTag) \(t)"
    }

    /// Same brief as the web UI (web/ui/src/lib/voiceMode.ts), sent once when voice mode turns on.
    static let voiceBrief = """
    \(voiceTag) Voice mode is on. I'm away from the screen (driving, walking) and talk to you from my phone: my messages are speech-to-text (expect misheard words), and your final reply of each turn is read aloud to me. For every message tagged \(voiceTag), until untagged messages come back:

    - Speak, don't write: two to four short plain sentences, under 400 characters. No markdown, lists, tables, code, URLs, paths or ids. Lead with the answer; offer detail instead of dumping it.
    - Answer in the language I speak; keep English technical words as they are.
    - Stay available to talk: act as an orchestrator. Delegate real work (reading code, edits, tests, builds, research) to background subagents (Agent tool with run_in_background, or a new fleet session for big jobs) and reply right away with what you started. Do only quick lookups yourself. When a subagent finishes, tell me its outcome in a sentence or two.
    - Ask before anything hard to undo. One short question at a time, yes or no where you can.

    Reply with one short sentence that you're ready.
    """
}
