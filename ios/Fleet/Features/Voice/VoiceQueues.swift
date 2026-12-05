import Foundation
import Observation
import UIKit
import UserNotifications

/// Voice mode across sessions, for this app run (web: hooks/useVoiceQueue.ts + VoiceNotice.tsx):
/// each voice-mode session's reading queue (VoiceTrack), the session on screen (the only one that
/// speaks), and the `replied_at` the user last saw of each other one. It outlives the chat screen,
/// so replies still waiting when the user hops to another session are read when they come back.
///
/// A voice-mode session that replies while it is not on screen reads nothing: in the foreground
/// the banner offers it (VoiceBanner), in the background a local notification does (VoiceNotifier).
@MainActor @Observable
final class VoiceQueues {
    /// `host/session_id` → its reading queue.
    private(set) var tracks: [String: VoiceTrack] = [:]
    /// `host/session_id` → the `replied_at` the user has seen (nil inside: none yet; absent: never listed).
    private(set) var seen: [String: Double?] = [:]
    /// The session whose chat is open, or nil.
    private(set) var onScreen: String?
    /// The session whose queued reply is being read, or nil.
    private(set) var readingKey: String?
    /// `host/session_id` → the `replied_at` seen when its chat opened: replies after it, which came
    /// while the user was elsewhere, are read when its track starts.
    private var sinceOnOpen: [String: Double?] = [:]

    static func voiceModeKey(_ key: String) -> String { "voiceMode.\(key)" }
    static func inVoiceMode(_ key: String) -> Bool { UserDefaults.standard.bool(forKey: voiceModeKey(key)) }

    /// `Read replies aloud` in voice mode, on the device, on by default (web: `fleet.voiceMode.speak`).
    static var readAloud: Bool {
        get { UserDefaults.standard.object(forKey: "voiceMode.speak") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "voiceMode.speak") }
    }

    // MARK: Store

    func track(_ key: String) -> VoiceTrack? { tracks[key] }

    func setTrack(_ key: String, _ track: VoiceTrack?) {
        guard tracks[key] != track else { return }
        tracks[key] = track
    }

    func edit(_ key: String, _ fn: (VoiceTrack) -> VoiceTrack) {
        if let t = tracks[key] { setTrack(key, fn(t)) }
    }

    func seenAt(_ key: String) -> Double?? { seen[key] }

    func setSeen(_ key: String, _ at: Double?) {
        if let cur = seen[key], cur == at { return }
        seen[key] = .some(at)
    }

    /// A chat opens: it becomes the one that speaks.
    func open(_ key: String) {
        sinceOnOpen[key] = seen[key] ?? nil
        onScreen = key
        VoiceNotifier.shared.withdraw(key)
    }

    /// A chat closes: its reading stops and stays first in its queue, to be read again on return.
    func close(_ key: String, speaker: Speaker) {
        if onScreen == key { onScreen = nil }
        // Not when another chat's reading already took over (the next screen opened first).
        if readingKey == key || readingKey == nil { speaker.stop() }
    }

    // MARK: Reading (the chat on screen calls these)

    /// A poll of the open chat: its final replies join the queue (VoiceTrack rules). A track that
    /// starts now queues the replies after the `replied_at` seen when the chat opened.
    func sync(_ key: String, replies: [VoiceReply]) {
        let read = Self.readAloud
        if let t = tracks[key] { return setTrack(key, t.adding(replies, read: read)) }
        let since = sinceOnOpen.removeValue(forKey: key) ?? nil
        setTrack(key, VoiceTrack(replies: replies, since: since, read: read))
    }

    /// Read the head of `key`'s queue when nothing else is read and no take records; each reading
    /// ends before the next starts. Only the session on screen speaks.
    func pump(_ key: String, speaker: Speaker, client: FleetClient?, recording: Bool) {
        guard onScreen == key, Self.inVoiceMode(key), Self.readAloud, !recording, !speaker.isSpeaking,
              let client, let t = tracks[key], t.reading == nil, let head = t.queue.first else { return }
        setTrack(key, t.starting(head.id))
        readingKey = key
        Task {
            let outcome = await speaker.read(head.text, client: client)
            // Cut from outside (the user left, a speaker button): read again later.
            edit(key) { outcome == .stopped ? $0.interrupting(head.id) : $0.finishing(head.id) }
            if readingKey == key, tracks[key]?.reading == nil { readingKey = nil }
            if outcome == .done { pump(key, speaker: speaker, client: client, recording: false) }
        }
    }

    /// The mic, `Read replies aloud` off: the reading stops and nothing waits any more.
    func stopAll(_ key: String, speaker: Speaker) {
        edit(key) { $0.cleared() }
        speaker.stop()
    }

    /// Skip: the reply being read ends; the next one follows.
    func skip(_ key: String, speaker: Speaker) {
        if let r = tracks[key]?.reading { edit(key) { $0.finishing(r) } }
        speaker.stop()
    }

    /// Voice mode turned on or off: the next voice mode starts afresh (what is there then is not read).
    func reset(_ key: String) {
        setTrack(key, nil)
        sinceOnOpen[key] = nil
    }

    /// The banner's `×`: its replies are not read; opening it later reads only what comes after.
    func dismiss(_ s: Session) {
        setSeen(s.id, s.replied_at)
        setTrack(s.id, nil)
    }

    // MARK: Across sessions

    /// After each list poll: keep the `replied_at` seen current for the session on screen (and set it
    /// for one not listed before), and notify, while the app is in the background, of each voice-mode
    /// session that replied while it was not on screen.
    func listed(_ sessions: [Session], active: Bool) {
        for s in sessions where Self.inVoiceMode(s.id) {
            if s.id == onScreen || seen[s.id] == nil { setSeen(s.id, s.replied_at) }
        }
        guard !active else { return }
        for s in waiting(sessions) where s.replied_at != nil {
            VoiceNotifier.shared.post(s, seen: seen[s.id] ?? nil)
        }
    }

    /// The voice-mode sessions, not on screen, that replied since the user last saw them or have
    /// replies waiting in their queue.
    func waiting(_ sessions: [Session]) -> [Session] {
        sessions.filter { s in
            guard s.id != onScreen, Self.inVoiceMode(s.id) else { return false }
            let replied: Bool
            if let at = seen[s.id], let r = s.replied_at { replied = r > (at ?? 0) } else { replied = false }
            return replied || !(tracks[s.id]?.queue.isEmpty ?? true)
        }
    }
}

/// Local notifications for voice-mode sessions that reply while the app is in the background (no
/// push: only while the app still runs, see ios/README.md → Voice mode in the background).
/// Tapping one opens that session, whose waiting replies are then read.
@MainActor
final class VoiceNotifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = VoiceNotifier()

    /// Set by the app: opens a session (`host/session_id`), with the `replied_at` seen when notified.
    var open: ((String, Double?) -> Void)?
    /// `host/session_id` → the `replied_at` last notified, so one reply is notified once.
    private var notified: [String: Double] = [:]

    func install() { UNUserNotificationCenter.current().delegate = self }

    /// Asked once, the first time voice mode is turned on (iOS asks the user only once anyway).
    func requestPermission() {
        guard !UserDefaults.standard.bool(forKey: "voiceMode.notificationsAsked") else { return }
        UserDefaults.standard.set(true, forKey: "voiceMode.notificationsAsked")
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    func post(_ s: Session, seen: Double?) {
        guard let replied = s.replied_at, notified[s.id] != replied else { return }
        notified[s.id] = replied
        let c = UNMutableNotificationContent()
        c.title = "\(s.displayTitle) replied"
        c.body = "Tap to listen"
        c.sound = .default
        c.threadIdentifier = "voice"
        var info: [String: Any] = ["session": s.id]
        if let seen { info["seen"] = seen }
        c.userInfo = info
        // One per session: a newer reply replaces the one shown.
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "voice:\(s.id)", content: c, trigger: nil))
    }

    /// The session is open now: its notification has done its job.
    func withdraw(_ key: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["voice:\(key)"])
    }

    // Completion-handler forms, answered on the main thread: the async forms complete off it,
    // which UIKit asserts against when a tap brings the app to the foreground.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([]) // in the foreground the in-app banner says it
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let key = info["session"] as? String
        let seen = info["seen"] as? Double
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                if let key { self.open?(key, seen) }
            }
            completionHandler()
        }
    }
}
