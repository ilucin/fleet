import SwiftUI

/// The session's details as a bottom drawer (web: components/session/DetailsPanel.tsx, the mobile
/// ⋯ drawer): header with name + regenerate, host · cwd, context; snooze and close top right
/// (close takes two taps: the first arms it for 5 s and offers Pause beside it); then the
/// stack, connections, brief and the ids.
struct SessionDetailsView: View {
    var sessionID: String
    /// After close / pause / snooze: back to the list.
    var onLeave: () -> Void
    /// "New session from here" (Hand off / Sibling).
    var onNewFromHere: (SpawnPrefill) -> Void = { _ in }
    @Environment(AppModel.self) private var app
    @Environment(MeetingRecorder.self) private var meeting
    @Environment(LiveRecorder.self) private var live
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @AppStorage("chat.hideNotes") private var hideNotes = false
    @State private var brief: Brief?
    @State private var connections: [Connection] = []
    @State private var loading = true
    @State private var naming = false
    @State private var armed = false
    @State private var armTask: Task<Void, Never>?
    @State private var closing = false
    @State private var sleeping = false
    @State private var snoozeOpen = false

    private var session: Session? { app.session(id: sessionID) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header
                if snoozeOpen, let s = session {
                    SnoozePicker(session: s) { snoozed in
                        withAnimation(.snappy) { snoozeOpen = false }
                        if snoozed { dismiss(); onLeave() }
                    }
                    .padding(.bottom, 8)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }
                actions
                if let st = session?.stack {
                    DetailSection("Stack") {
                        Label(st.label ?? st.id, systemImage: "square.3.layers.3d")
                            .font(.subheadline).foregroundStyle(Theme.foreground).padding(.vertical, 8)
                    }
                }
                connectionsSection
                briefSections
                infoSection
            }
            .padding(.horizontal, 16)
            .padding(.top, 20)
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
        .background(Theme.background)
        .task(id: session != nil) { await load() }
        .onDisappear { armTask?.cancel() }
    }

    // MARK: Header

    private var header: some View {
        HStack(alignment: .top, spacing: 6) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 4) {
                    Text(session?.displayTitle ?? String(sessionID.split(separator: "/").last?.prefix(8) ?? ""))
                        .font(.headline).foregroundStyle(Theme.foreground).lineLimit(1)
                    if session != nil {
                        Button { Task { await regenerate() } } label: {
                            Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold))
                                .rotationEffect(.degrees(naming ? 360 : 0))
                                .animation(naming ? .linear(duration: 1).repeatForever(autoreverses: false) : .default, value: naming)
                                .frame(width: 28, height: 28)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Theme.mutedForeground)
                        .disabled(naming)
                        .accessibilityLabel("Regenerate name")
                    }
                }
                Text([session?.host, session?.cwd.map(Self.shortCwd)].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption.monospaced()).foregroundStyle(Theme.mutedForeground).lineLimit(1).truncationMode(.head)
                if let c = session?.context, let pct = c.pct {
                    (Text("Context \(Self.ctxSummary(c))").foregroundStyle(pct > 85 ? Theme.destructive : pct >= 60 ? Theme.waiting : Theme.dimmer)
                     + Text(c.model.map { " · \($0)" } ?? "").foregroundStyle(Theme.dimmer))
                        .font(.caption).monospacedDigit().lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 6) {
                if let s = session, !armed && !sleeping {
                    let snoozed = s.isSnoozed
                    Button { withAnimation(.snappy) { snoozeOpen.toggle() } } label: {
                        Image(systemName: "alarm").font(.system(size: 15, weight: .medium)).frame(width: 34, height: 34)
                            .background(snoozeOpen || snoozed ? Theme.muted : .clear, in: RoundedRectangle(cornerRadius: 9))
                            .foregroundStyle(snoozed ? Theme.primary : Theme.mutedForeground)
                    }
                    .buttonStyle(.plain)
                    .disabled(closing)
                    .accessibilityLabel("Snooze session")
                }
                if armed || sleeping {
                    Button { Task { await pause() } } label: {
                        HStack(spacing: 5) {
                            if sleeping { ProgressView().controlSize(.mini) } else { Image(systemName: "moon").font(.caption.weight(.semibold)) }
                            Text("Pause").font(.subheadline.weight(.medium))
                        }
                        .padding(.horizontal, 10).frame(height: 34)
                        .foregroundStyle(Theme.foreground)
                        .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.input, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(closing || sleeping)
                    .accessibilityLabel("Pause session")
                    .transition(.scale(scale: 0.8).combined(with: .opacity))
                }
                Button { Task { await close() } } label: {
                    HStack(spacing: 5) {
                        if closing { ProgressView().controlSize(.mini).tint(armed ? .white : Theme.destructive) }
                        else { Image(systemName: "power").font(.system(size: 14, weight: .semibold)) }
                        if armed { Text("Close").font(.subheadline.weight(.semibold)) }
                    }
                    .padding(.horizontal, armed ? 10 : 0)
                    .frame(minWidth: 34, minHeight: 34)
                    .foregroundStyle(armed ? Color.white : Theme.destructive)
                    .background(armed ? Theme.destructive : Theme.destructive.opacity(0.12), in: RoundedRectangle(cornerRadius: 9))
                }
                .buttonStyle(.plain)
                .disabled(closing || sleeping)
                .accessibilityLabel(armed ? "Confirm close session" : "Close session")
            }
            .animation(.snappy, value: armed)
        }
        .padding(.bottom, 8)
    }

    // MARK: Actions

    private var actions: some View {
        HStack(spacing: 6) {
            if let s = session {
                OutlineButton("New", systemImage: "arrow.triangle.branch") { newFromHere(s) }
            }
            if let cmd = attachCommand {
                OutlineButton("Attach", systemImage: "apple.terminal") {
                    UIPasteboard.general.string = cmd
                    app.show("Copied", cmd)
                }
            }
            if let s = session, canMeet(s) {
                OutlineButton("Meeting", systemImage: "person.2.wave.2") { Task { await startMeeting(s) } }
            }
            OutlineButton(hideNotes ? "Show notes" : "Hide notes", systemImage: "text.alignleft") { hideNotes.toggle() }
        }
        .padding(.top, 2).padding(.bottom, 8)
    }

    /// Web: SessionScreen newFromHere: this host and directory, the brief's continue prompt, Sibling offered.
    private func newFromHere(_ s: Session) {
        let home = s.stack.map { $0.host ?? s.host } ?? s.host
        let sibling: SiblingTarget? = app.settings?.stacks?.enabled == false ? nil : SiblingTarget(
            host: home,
            sessionId: s.stack != nil && home != s.host ? nil : s.session_id,
            stackId: s.stack != nil && home != s.host ? s.stack?.id : nil,
            cwd: s.cwd, cwdHost: s.host,
            label: s.stack?.label ?? s.displayTitle,
            creates: s.stack == nil)
        let cp = brief?.continuePrompt?.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression) ?? ""
        let prefill = SpawnPrefill(host: s.host, dir: s.cwd, prompt: cp.isEmpty ? "" : cp + "\n\n", sibling: sibling)
        dismiss()
        onNewFromHere(prefill)
    }

    /// `Meeting`: record here and link the recording to this session (web: Details → Start meeting).
    /// One meeting at a time on this device (a recording no session took yet can be linked here);
    /// the session needs its session id. Not while Live voice has the mic.
    private func canMeet(_ s: Session) -> Bool {
        app.settings?.memos?.enabled == true && !live.isRunning && (!meeting.isRecording || meeting.meeting == nil) && !s.session_id.isEmpty && !s.session_id.hasPrefix("pid-")
    }

    private func startMeeting(_ s: Session) async {
        let wasRecording = meeting.isRecording
        do {
            try await meeting.startMeeting(MeetingSession(host: s.host, id: s.session_id))
            dismiss()
            app.show("Meeting started", "Recording — say a question, then tap Ask.")
        } catch {
            if !wasRecording { meeting.discard() }
            app.show("Could not start the meeting", error.localizedDescription, error: true)
        }
    }

    private var attachCommand: String? {
        guard let s = session, s.backend == "tmux", let t = s.tmux_session else { return nil }
        func q(_ v: String) -> String { v.range(of: #"^[A-Za-z0-9_./:@%+=-]+$"#, options: .regularExpression) != nil ? v : "'" + v.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        return "fleet -H \(q(s.host)) enter \(t.hasPrefix("-") ? "-- " : "")\(q(t))"
    }

    // MARK: Sections

    private var connectionsSection: some View {
        DetailSection("Connections") {
            if connections.isEmpty {
                Text(loading ? "Loading…" : "None").font(.caption).foregroundStyle(Theme.dimmer).padding(.vertical, 8)
            }
            ForEach(connections) { c in
                Button {
                    if let u = c.url.flatMap(URL.init(string:)) { openURL(u) }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: icon(c.kind)).frame(width: 20).foregroundStyle(Theme.primary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(c.title).font(.subheadline).foregroundStyle(Theme.foreground).lineLimit(2)
                            if let d = c.detail, !d.isEmpty { Text(d).font(.caption).foregroundStyle(Theme.mutedForeground) }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(c.url == nil)
            }
        }
    }

    @ViewBuilder private var briefSections: some View {
        if let brief, brief.exists == true {
            if let summary = brief.parsed?.summary, !summary.isEmpty {
                DetailSection("Brief") { MarkdownView(text: summary).font(.callout).padding(.vertical, 8) }
            }
            if let todos = brief.parsed?.todos, !todos.isEmpty {
                DetailSection("To do") {
                    ForEach(todos, id: \.self) { t in
                        Label(t.text, systemImage: t.done ? "checkmark.circle.fill" : "circle")
                            .font(.subheadline)
                            .foregroundStyle(t.done ? Theme.mutedForeground : Theme.foreground)
                            .padding(.vertical, 6)
                    }
                }
            }
            if let res = brief.parsed?.resources, !res.isEmpty {
                DetailSection("Resources") {
                    ForEach(res, id: \.self) { r in
                        Button {
                            if let u = r.url.flatMap(URL.init(string:)) { openURL(u) }
                        } label: {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(r.label ?? r.text).font(.subheadline).foregroundStyle(Theme.foreground).lineLimit(2)
                                Text([r.kind, r.prState].compactMap { $0 }.joined(separator: " · "))
                                    .font(.caption).foregroundStyle(Theme.mutedForeground)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 8)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(r.url == nil)
                    }
                }
            }
        }
    }

    @ViewBuilder private var infoSection: some View {
        if let s = session {
            DetailSection("Session") {
                Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
                    ForEach([("agent", s.harness), ("model", s.model), ("tmux", s.tmux_session), ("backend", s.backend),
                             ("pid", s.pid.map(String.init)), ("session", s.session_id)].filter { ($0.1 ?? "").isEmpty == false }, id: \.0) { k, v in
                        GridRow {
                            Text(k).foregroundStyle(Theme.dimmer)
                            Text(v ?? "").font(.caption.monospaced()).foregroundStyle(Theme.mutedForeground)
                                .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                        }
                    }
                }
                .font(.caption)
                .padding(.vertical, 10)
            }
        }
    }

    // MARK: Behaviour

    private func regenerate() async {
        guard let c = app.client, let s = session, !naming else { return }
        naming = true
        defer { naming = false }
        do {
            let r = try await c.regenerateName(s)
            app.show(r.name.map { "Renamed to \($0)" } ?? "Name unchanged")
            await app.refresh()
        } catch { app.show("Naming failed", error.localizedDescription, error: true) }
    }

    /// Two taps: the first arms (5 s) and offers Pause; the second closes (reason `closed`: "by you").
    private func close() async {
        guard !closing, !sleeping, let c = app.client, let s = session else { return }
        guard armed else {
            withAnimation(.snappy) { armed = true; snoozeOpen = false }
            armTask?.cancel()
            armTask = Task {
                try? await Task.sleep(for: .seconds(5))
                if !Task.isCancelled && !closing { withAnimation(.snappy) { armed = false } }
            }
            return
        }
        armTask?.cancel()
        closing = true
        do {
            let r = try await c.kill(s)
            app.show("Closed \(r.name ?? String(s.session_id.prefix(8)))", (r.terminal ?? "done").replacingOccurrences(of: "-", with: " "))
            await app.refresh()
            await app.loadDormant()
            dismiss()
            onLeave()
        } catch {
            app.show("Close failed", error.localizedDescription, error: true)
            closing = false
            withAnimation(.snappy) { armed = false }
        }
    }

    /// Pause (reason `paused`): ends it like Close, but keeps it under Paused to resume.
    private func pause() async {
        guard !sleeping, !closing, let c = app.client, let s = session else { return }
        armTask?.cancel()
        sleeping = true
        do {
            let r = try await c.sleep(s)
            app.show("Paused \(r.name ?? r.title ?? String(s.session_id.prefix(8)))", "Resume it from Paused")
            await app.refresh()
            await app.loadDormant()
            dismiss()
            onLeave()
        } catch {
            app.show("Pause failed", error.localizedDescription, error: true)
            sleeping = false
            withAnimation(.snappy) { armed = false }
        }
    }

    static func shortCwd(_ cwd: String) -> String {
        let p = cwd.replacingOccurrences(of: #"^/(?:Users|home)/[^/]+"#, with: "~", options: .regularExpression)
        return p.count <= 60 ? p : "…" + p.suffix(59)
    }

    static func ctxSummary(_ c: Session.Context) -> String {
        func tok(_ n: Double) -> String {
            n < 1000 ? "\(Int(n))" : n < 999_500 ? "\(Int((n / 1000).rounded()))k" : String(format: n.truncatingRemainder(dividingBy: 1_000_000) == 0 ? "%.0fM" : "%.1fM", n / 1_000_000)
        }
        guard let u = c.used, let w = c.window else { return "\(Int(c.pct ?? 0))%" }
        return "\(tok(u)) / \(tok(w)) · \(Int((c.pct ?? 0).rounded()))%"
    }

    private func icon(_ kind: String) -> String {
        switch kind {
        case "slack": "number"
        case "github": "arrow.triangle.pull"
        case "productive": "checklist"
        default: "bubble.left.and.bubble.right"
        }
    }

    private func load() async {
        guard let c = app.client, let session else { loading = false; return }
        async let b = try? c.brief(session)
        var found: [Connection] = []
        await withTaskGroup(of: [Connection].self) { group in
            for kind in ["slack", "github", "productive", "veranda"] {
                group.addTask {
                    guard let r = try? await c.bridge(kind), r.enabled != false else { return [] }
                    return (r.links ?? []).filter { ($0.host ?? r.host) == session.host && $0.session == session.session_id }
                        .map { l in
                            switch kind {
                            case "slack":
                                return Connection(id: "slack/\(l.id ?? UUID().uuidString)", kind: kind,
                                                  title: l.dm?.name.map { "DM with \($0)" } ?? "Slack thread",
                                                  url: l.permalink, detail: l.asleep == true ? "asleep" : nil)
                            case "github":
                                return Connection(id: "github/\(l.id ?? "")", kind: kind,
                                                  title: l.title ?? "\(l.repo ?? "")#\(l.number ?? 0)", url: l.url,
                                                  detail: [l.repo, l.number.map { "#\($0)" }].compactMap { $0 }.joined(separator: " "))
                            case "productive":
                                return Connection(id: "productive/\(l.id ?? "")", kind: kind,
                                                  title: l.title ?? "Task \(l.taskId ?? "")", url: l.url, detail: "Productive")
                            default:
                                return Connection(id: "veranda/\(l.id ?? "")", kind: kind,
                                                  title: l.title ?? l.room ?? "Veranda room", url: l.url, detail: "Veranda")
                            }
                        }
                }
            }
            for await list in group { found += list }
        }
        connections = found.sorted { $0.kind < $1.kind }
        brief = await b
        loading = false
    }
}
