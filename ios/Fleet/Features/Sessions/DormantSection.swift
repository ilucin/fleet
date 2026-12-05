import SwiftUI

/// Why a Paused or Closed entry ended, as the web UI words it (web/ui/src/lib/dormant.ts reasonInfo):
/// a short label, its tone and the longer why.
struct ReasonInfo {
    enum Tone { case paused, asleep, muted, done, auto, warn }
    var label: String
    var tone: Tone
    var title: String

    /// Entries from servers that predate reasons: slept → paused, else reboot; closed → unknown.
    init(_ v: DormantView, closed: Bool) {
        let note = v.reasonNote?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let reason = (v.reason?.isEmpty == false ? v.reason : nil) ?? (closed ? "unknown" : v.slept == true ? "paused" : "reboot")
        func withNote(_ l: String) -> String { note.isEmpty ? l : "\(l) · \(note)" }
        switch reason {
        case "paused": (label, tone, title) = ("paused", .paused, "You paused it: resume it when you get back to it")
        case "asleep": (label, tone, title) = (withNote("asleep"), .asleep, "Its connection put it to sleep after idling" + (note.isEmpty ? "" : " — \(note)"))
        case "relief": (label, tone, title) = (withNote("load relief"), .asleep, "Stopped while the host was overloaded; it comes back when the host recovers")
        case "reboot": (label, tone, title) = ("reboot", .muted, "Stopped by a reboot")
        case "closed": (label, tone, title) = ("by you", .done, "You closed it")
        case "auto": (label, tone, title) = (withNote("auto"), .auto, "Fleet closed it" + (note.isEmpty ? "" : " — \(note)"))
        case "exited": (label, tone, title) = ("ended on its own", .warn, "Nothing in Fleet closed it: /exit, a crash, or a kill outside Fleet")
        default: (label, tone, title) = (reason, .muted, closed ? "Closed before Fleet recorded why" : reason)
        }
    }

    var color: Color {
        switch tone {
        case .paused: Theme.primary
        case .asleep: Theme.idle
        case .muted: Theme.dimmer
        case .done: Theme.mutedForeground
        case .auto: Theme.busy
        case .warn: Theme.waiting
        }
    }
}

/// The small outlined pill with the reason (web: ReasonBadge).
struct ReasonBadge: View {
    var view: DormantView
    var closed: Bool
    var body: some View {
        let r = ReasonInfo(view, closed: closed)
        Text(r.label)
            .font(.system(size: 11, weight: .medium)).lineLimit(1)
            .foregroundStyle(r.color)
            .padding(.horizontal, 6).frame(height: 18)
            .overlay(Capsule().stroke(r.tone == .muted || r.tone == .done ? Theme.border : r.color.opacity(0.45), lineWidth: 1))
            .accessibilityHint(r.title)
    }
}

struct HostBadge: View {
    var host: String
    var color: Color
    var body: some View {
        Text(host)
            .font(.system(size: 10, weight: .semibold)).tracking(0.3)
            .foregroundStyle(color)
            .padding(.horizontal, 5).frame(height: 18)
            .background(color.opacity(0.1), in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(color.opacity(0.3), lineWidth: 1))
            .fixedSize()
    }
}

enum DormantFormat {
    /// The Claude titles inside an entry, or what it is when it has none.
    static func titles(_ v: DormantView) -> String {
        let t = (v.sessions ?? []).map(\.label)
        if !t.isEmpty { return t.joined(separator: " · ") }
        return v.kind == "tmux" ? "no Claude panes" : ""
    }

    private static func plural(_ n: Int, _ w: String) -> String { "\(n) \(w)\(n == 1 ? "" : "s")" }

    private static func ago(_ iso: String?) -> String {
        guard let d = AppModel.isoDate(iso) else { return "" }
        return SessionRow.relTime(d.timeIntervalSince1970 * 1000)
    }

    /// Paused: "tmux · 2 windows · 3 panes · down 3h"; a paused lone session: "<cwd> · 3h ago".
    /// Closed: "tmux · 2 windows · 3 panes · closed 2h ago", "in tmux api · <cwd> · closed 5m ago".
    static func meta(_ e: DormantEntry) -> String {
        let v = e.view
        let cwd = v.sessions?.first?.cwd.map { SessionDetailsView.shortCwd($0) }
        var parts: [String]
        if v.kind == "tmux" {
            parts = ["tmux", plural(v.windows ?? 0, "window"), plural(v.panes ?? 0, "pane")]
        } else if e.closed {
            parts = [v.tmuxSession.map { "in tmux \($0)" } ?? "not in tmux"] + (cwd.map { [$0] } ?? [])
        } else {
            parts = [v.slept == true ? (cwd ?? "claude") : "not in tmux"]
        }
        let a = ago(e.closed ? (v.closedAt ?? v.since) : v.since)
        if !a.isEmpty { parts.append(e.closed ? "closed \(a) ago" : v.slept == true ? "\(a) ago" : "down \(a)") }
        return parts.joined(separator: " · ")
    }
}

/// Under the live list: the sessions paused (by you, asleep until their connection wakes them, or
/// stopped by a reboot) or recently closed, one collapsible section each, newest first, with Peek
/// and Resume (web: DormantSection / ClosedSection, phone layout). Forget is in the row's menu.
struct DormantSection: View {
    var closed: Bool
    var entries: [DormantEntry]
    /// A search shows its matches without expanding.
    var searching: Bool
    var onPeek: (DormantEntry) -> Void
    @Environment(AppModel.self) private var model
    @AppStorage private var open: Bool

    init(closed: Bool, entries: [DormantEntry], searching: Bool, onPeek: @escaping (DormantEntry) -> Void) {
        self.closed = closed
        self.entries = entries
        self.searching = searching
        self.onPeek = onPeek
        _open = AppStorage(wrappedValue: false, closed ? "list.closedOpen" : "list.pausedOpen")
    }

    var body: some View {
        if !entries.isEmpty {
            let expanded = open || searching
            VStack(alignment: .leading, spacing: 8) {
                Button { withAnimation(.snappy) { open.toggle() } } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                        Image(systemName: closed ? "clock.arrow.circlepath" : "moon").font(.caption.weight(.semibold))
                        Text(closed ? "Closed" : "Paused")
                        Text("· \(entries.count)").fontWeight(.regular).foregroundStyle(Theme.dimmer).monospacedDigit()
                        Spacer()
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.mutedForeground)
                    .padding(.horizontal, 4).frame(minHeight: 32)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(closed ? "Closed" : "Paused") sessions, \(entries.count)")
                .accessibilityValue(expanded ? "expanded" : "collapsed")
                if expanded {
                    ForEach(entries) { e in
                        DormantRow(entry: e, hostColor: model.hostColor(e.host),
                                   busy: model.dormantBusy.contains(e.id),
                                   onPeek: { onPeek(e) },
                                   onResume: { Task { await model.resume(host: e.host, target: e.view.target, closed: e.closed) } },
                                   onForget: { Task { await model.forget(host: e.host, target: e.view.target, closed: e.closed) } })
                    }
                    .transition(.opacity)
                }
            }
        }
    }
}

struct DormantRow: View {
    var entry: DormantEntry
    var hostColor: Color
    var busy: Bool
    var onPeek: () -> Void
    var onResume: () -> Void
    var onForget: () -> Void

    var body: some View {
        let v = entry.view
        let name = v.name ?? v.target
        let titles = DormantFormat.titles(v)
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(name).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.foreground).lineLimit(1)
                    Spacer(minLength: 4)
                    HostBadge(host: entry.host, color: hostColor)
                }
                if !titles.isEmpty && titles != name {
                    Text(titles).font(.system(size: 12)).foregroundStyle(Theme.mutedForeground).lineLimit(2)
                }
                let meta = Text(DormantFormat.meta(entry)).font(.system(size: 11)).foregroundStyle(Theme.dimmer).monospacedDigit()
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) { ReasonBadge(view: v, closed: entry.closed); meta.lineLimit(1).fixedSize() }
                    VStack(alignment: .leading, spacing: 3) { ReasonBadge(view: v, closed: entry.closed); meta.lineLimit(1) }
                }
                .padding(.top, 1)
            }
            .opacity(0.8)
            InactiveActions(busy: busy, onPeek: onPeek, onResume: onResume)
                .padding(.top, 8)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(Theme.card.opacity(entry.closed ? 0.3 : 0.5), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous)
            .strokeBorder(Theme.border.opacity(entry.closed ? 0.6 : 0.85), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .contentShape(RoundedRectangle(cornerRadius: 10))
        .contextMenu {
            Button { onPeek() } label: { Label("Peek", systemImage: "eye") }
            Button { onResume() } label: { Label("Resume", systemImage: "play.fill") }
            Divider()
            Button(role: .destructive) { onForget() } label: { Label("Forget", systemImage: "trash") }
        }
    }
}

/// The action pair of every paused or closed session, right-aligned and always in this order: Peek
/// (quiet, read-only), then Resume (the primary, tinted).
struct InactiveActions: View {
    var busy: Bool
    var onPeek: (() -> Void)?
    var onResume: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Spacer(minLength: 0)
            if let onPeek {
                Button(action: onPeek) {
                    Label("Peek", systemImage: "eye")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.mutedForeground)
                        .padding(.horizontal, 12).frame(height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Read its conversation without resuming it")
            }
            ResumeButton(busy: busy, action: onResume)
        }
    }
}

struct ResumeButton: View {
    var busy: Bool
    var compact = false
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if busy { ProgressView().controlSize(.mini) } else { Image(systemName: "play.fill").font(.caption) }
                Text("Resume")
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Theme.primary)
            .padding(.horizontal, compact ? 6 : 14).frame(height: compact ? 30 : 36)
            .background {
                // In a toolbar (compact) the bar draws the button's surface.
                if !compact {
                    RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Theme.primary.opacity(0.08))
                        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Theme.primary.opacity(0.4), lineWidth: 1))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }
}

/// Peek: a paused or closed session's conversation, read-only, from its transcript on its host
/// (`GET …/dormant/messages`), drawn with the chat's message views. A tmux entry with several Claude
/// sessions switches between them. Resume brings it back and closes this.
struct PeekView: View {
    var entry: DormantEntry
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var pick = 0
    @State private var limit = 60
    @State private var data: DormantMessagesResponse?
    @State private var error: String?
    @State private var noTranscript = false
    @State private var fileLinks = FileLinks()

    private var sessions: [DormantSession] { entry.view.sessions ?? [] }
    private var session: DormantSession? { sessions.indices.contains(pick) ? sessions[pick] : nil }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                header
                Divider()
                content.frame(maxHeight: .infinity)
            }
            .background(Theme.background)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }.accessibilityLabel("Close")
                }
                ToolbarItem(placement: .principal) {
                    Label("Peek", systemImage: "eye").labelStyle(.titleAndIcon).font(.subheadline.weight(.semibold))
                }
                ToolbarItem(placement: .topBarTrailing) {
                    ResumeButton(busy: model.dormantBusy.contains(entry.id), compact: true) {
                        dismiss()
                        Task { await model.resume(host: entry.host, target: entry.view.target, closed: entry.closed) }
                    }
                }
            }
        }
        .environment(fileLinks)
        .task(id: "\(pick)/\(limit)") {
            while !Task.isCancelled {
                await load()
                // A closed transcript rarely changes: a slow refresh.
                try? await Task.sleep(for: .seconds(60))
            }
        }
    }

    private var title: String { session?.label ?? entry.view.name ?? entry.view.target }

    private var header: some View {
        let v = entry.view
        let meta = [entry.closed ? "closed" : "paused",
                    AppModel.isoDate(data?.since ?? v.closedAt ?? v.since).map { SessionRow.relTime($0.timeIntervalSince1970 * 1000) },
                    (data?.cwd ?? session?.cwd).map { SessionDetailsView.shortCwd($0) }]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Text(title).font(.headline).lineLimit(2)
                Spacer(minLength: 4)
                HostBadge(host: entry.host, color: model.hostColor(entry.host))
            }
            HStack(spacing: 6) {
                ReasonBadge(view: v, closed: entry.closed)
                Text("read-only · \(meta)").font(.caption).foregroundStyle(Theme.dimmer).lineLimit(1).monospacedDigit()
            }
            if sessions.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(sessions.enumerated()), id: \.offset) { i, s in
                            Button { choose(i) } label: { Text(s.label).lineLimit(1) }
                                .buttonStyle(ChipStyle(selected: i == pick))
                        }
                    }
                }
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var visible: [Message] {
        (data?.messages ?? []).filter { m in
            if m.kind == "assistant" && m.final == false { return false }
            return !(m.text.isEmpty && m.kind != "question" && m.kind != "command")
        }
    }

    @ViewBuilder private var content: some View {
        if let error {
            ContentUnavailableView("Could not load", systemImage: "exclamationmark.triangle", description: Text(error))
        } else if session == nil {
            ContentUnavailableView("No Claude session in this entry", systemImage: "tray")
        } else if noTranscript {
            ContentUnavailableView("No transcript", systemImage: "doc.questionmark", description: Text("Its transcript is gone from the host."))
        } else if data == nil {
            ProgressView("Loading conversation…").frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            let list = visible
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if data?.truncated == true, limit < 500 {
                        Button {
                            limit = limit < 200 ? 200 : 500
                        } label: { Label("Load older", systemImage: "chevron.up.2") }
                            .buttonStyle(.bordered).font(.footnote).frame(maxWidth: .infinity)
                    }
                    if list.isEmpty {
                        ContentUnavailableView("No messages", systemImage: "bubble.left.and.bubble.right")
                    }
                    ForEach(Array(list.enumerated()), id: \.offset) { i, m in
                        MessageView(message: m,
                                    caption: ChatFormat.sameGroup(m, i + 1 < list.count ? list[i + 1] : nil) ? "" : ChatFormat.clock(m.ts),
                                    actions: nil, speak: nil)
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
        }
    }

    private func choose(_ i: Int) {
        guard i != pick else { return }
        pick = i
        limit = 60
        data = nil
        error = nil
        noTranscript = false
    }

    private func load() async {
        guard let c = model.client, let s = session else { return }
        do {
            data = try await c.dormantMessages(host: entry.host, session: s.sessionId, limit: limit)
            error = nil
            noTranscript = false
        } catch let e as APIError where e.status == 404 && e.message.localizedCaseInsensitiveContains("transcript") {
            noTranscript = true
        } catch {
            if (error as? URLError)?.code != .cancelled, !(error is CancellationError) { self.error = error.localizedDescription }
        }
    }
}
