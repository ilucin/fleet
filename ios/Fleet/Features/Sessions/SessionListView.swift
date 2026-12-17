import SwiftUI

struct SessionListView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("list.scope") private var scope: HostScope = .private
    @AppStorage("list.kind") private var kind: SessionKind = .sessions
    @AppStorage("list.host") private var hostFilter = ""
    @State private var search = ""
    @State private var showServer = false
    @State private var showNew = false
    @State private var newMeeting: SpawnPrefill?
    @Environment(MeetingRecorder.self) private var meeting
    @Environment(LiveRecorder.self) private var live
    @State private var path = NavigationPath()
    @State private var peek: DormantEntry?

    private var host: String? {
        hostFilter.isEmpty || !model.hostNames(in: scope).contains(hostFilter) ? nil : hostFilter
    }

    var body: some View {
        NavigationStack(path: $path) {
            let entries = model.entries(scope: scope, host: host, kind: kind, search: search)
            let unreadN = entries.flatMap(\.sessions).filter(model.isUnread).count
            let dormantHosts = Set(host.map { [$0] } ?? model.hostNames(in: scope))
            VStack(spacing: 0) {
            kindChips(unread: unreadN)
            ScrollView {
                LazyVStack(spacing: 8) {
                    if live.isRunning { LiveRow(open: { id in var p = NavigationPath(); p.append(id); path = p }) }
                    if meeting.isRecording { MeetingRow(open: { id in var p = NavigationPath(); p.append(id); path = p }) }
                    if let err = model.listError {
                        Label(err, systemImage: "wifi.exclamationmark").foregroundStyle(Theme.destructive).font(.footnote)
                    }
                    ForEach(model.unreachableHosts.filter { scope.contains($0) }, id: \.name) { h in
                        Label("\(h.name) unreachable", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(Theme.waiting).font(.footnote)
                    }
                    ForEach(entries) { entry in
                        switch entry {
                        case .session(let s):
                            card(s, inStack: false)
                        case .stack(let key, let list):
                            StackGroup(key: key, sessions: list) { card($0, inStack: true) }
                        }
                    }
                    if entries.isEmpty && model.lastLoaded != nil {
                        ContentUnavailableView("No sessions", systemImage: "tray",
                                               description: Text(search.isEmpty ? "Nothing here." : "Nothing matches."))
                    }
                    // Web phone layout: Paused, then Closed, under the live list.
                    let searching = !search.trimmingCharacters(in: .whitespaces).isEmpty
                    DormantSection(closed: false, entries: model.dormantEntries(closed: false, hosts: dormantHosts, search: search),
                                   searching: searching, onPeek: { peek = $0 })
                        .padding(.top, 16)
                    DormantSection(closed: true, entries: model.dormantEntries(closed: true, hosts: dormantHosts, search: search),
                                   searching: searching, onPeek: { peek = $0 })
                    Color.clear.frame(height: 64) // clear of the + button
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            }
            .background(Theme.background)
            .overlay(alignment: .bottomTrailing) {
                // Web: the thumb action, bottom right.
                Button { showNew = true } label: {
                    Image(systemName: "plus").font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(Theme.primaryForeground)
                        .frame(width: 52, height: 52)
                        .background(Theme.primary, in: Circle())
                        .shadow(color: .black.opacity(0.3), radius: 8, y: 4)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New session")
                .padding(.trailing, 18).padding(.bottom, 12)
            }
            .searchable(text: $search)
            .refreshable { await model.refresh(); await model.loadDormant() }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { hostMenu }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if model.settings?.memos?.enabled == true && !meeting.isRecording && !live.isRunning {
                        Button { newMeeting = SpawnPrefill(host: "", prompt: "", meeting: true) } label: { Image(systemName: "person.2.wave.2") }
                            .accessibilityLabel("New meeting")
                    }
                    Button { showServer = true } label: { Image(systemName: "gearshape") }
                }
            }
            .navigationDestination(for: String.self) { id in
                // Its own identity per session: a chat replaced by another (a banner or notification
                // tapped in a chat) gets fresh state and its appear / disappear, not the old one's.
                ChatScreen(sessionID: id).id(id)
            }
            .sheet(isPresented: $showServer) { SettingsView() }
            .sheet(item: $peek) { e in
                PeekView(entry: e).presentationBackground(Theme.background).presentationDragIndicator(.visible)
            }
            .sheet(isPresented: $showNew) { NewSessionView(prefill: nil).newSessionSheet() }
            .sheet(item: $newMeeting) { p in NewSessionView(prefill: p).newSessionSheet() }
            .onChange(of: model.openRequest) { _, id in
                guard let id else { return }
                model.openRequest = nil
                var p = NavigationPath()
                p.append(id)
                path = p
            }
            .task {
                // Debug/screenshot hook: launch with `-openSession <host>/<session_id>`.
                if let id = UserDefaults.standard.string(forKey: "openSession"), path.isEmpty { path.append(id) }
                // Asked before the list was there (a notification that launched the app).
                if let id = model.openRequest { model.openRequest = nil; path = NavigationPath([id]) }
                if UserDefaults.standard.bool(forKey: "openSettings") { showServer = true }
                if UserDefaults.standard.bool(forKey: "openNew") { showNew = true }
                // `-peekFirst YES`: Peek the newest Paused (else Closed) entry once the list has it.
                if UserDefaults.standard.bool(forKey: "peekFirst") {
                    for _ in 0..<40 where peek == nil {
                        let names = Set(model.hostNames(in: scope))
                        peek = model.dormantEntries(closed: false, hosts: names, search: "").first
                            ?? model.dormantEntries(closed: true, hosts: names, search: "").first
                        if peek == nil { try? await Task.sleep(for: .milliseconds(500)) }
                    }
                }
            }
            .onChange(of: scope) { _, _ in hostFilter = "" }
            .overlay {
                if model.lastLoaded == nil && model.listError == nil { ProgressView() }
            }
        }
    }

    private func card(_ s: Session, inStack: Bool) -> some View {
        NavigationLink(value: s.id) {
            SessionRow(session: s, hostColor: model.hostColor(s.host), inStack: inStack, unread: model.isUnread(s))
        }
        .buttonStyle(.plain)
    }

    private var hostMenu: some View {
        Menu {
            Picker("Shed", selection: $hostFilter) {
                Text("All sheds").tag("")
                ForEach(model.hostNames(in: scope), id: \.self) { name in
                    Text(name).tag(name)
                }
            }
        } label: {
            Image(systemName: "server.rack")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(host == nil ? Theme.foreground : Theme.primary)
        }
        .accessibilityLabel("Filter by shed")
    }

    private func kindChips(unread: Int) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if scope == .shared {
                    // The scope lives in Settings; this says why others' sessions show, and goes there.
                    Button { showServer = true } label: {
                        Label("Shared", systemImage: "person.2.fill").labelStyle(TrailingIconLabel())
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.sky)
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .overlay(Capsule().stroke(Theme.sky.opacity(0.5), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Showing shared sheds. Change in Settings")
                }
                if unread > 0 {
                    // Web: the list header leads with "<n> unread" (§life.unread-shown).
                    HStack(spacing: 5) {
                        Circle().fill(Theme.primary).frame(width: 8, height: 8)
                        Text("\(unread) unread")
                    }
                    .font(.subheadline.weight(.bold)).monospacedDigit()
                    .foregroundStyle(Theme.primary)
                    .padding(.leading, 2).padding(.trailing, 4)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(unread) with a reply you have not opened")
                }
                if let host {
                    Button { hostFilter = "" } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "server.rack").font(.caption2)
                            Text(host)
                            Image(systemName: "xmark").font(.caption2.weight(.bold))
                        }
                    }
                    .buttonStyle(ChipStyle(selected: true, tint: Theme.mutedForeground))
                }
                ForEach(model.availableKinds(scope, host: host)) { k in
                    let n = model.count(scope, host: host, kind: k)
                    Button { withAnimation(.snappy) { kind = k } } label: {
                        HStack(spacing: 6) {
                            Text(k.label)
                            Text("\(n)").font(.caption.weight(.bold)).monospacedDigit()
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .background(kind == k ? Theme.primaryForeground.opacity(0.22) : Theme.muted, in: Capsule())
                        }
                    }
                    .buttonStyle(ChipStyle(selected: kind == k))
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(Theme.background)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 0.5) }
    }
}

struct ChipStyle: ButtonStyle {
    var selected: Bool
    var tint: Color = Theme.primary
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.leading, 12).padding(.trailing, 8).padding(.vertical, 7)
            .background {
                Capsule().fill(selected ? tint : Theme.card)
                    .overlay { Capsule().stroke(selected ? Color.clear : Theme.border, lineWidth: 1) }
            }
            .foregroundStyle(selected ? Theme.primaryForeground : Theme.foreground)
            .scaleEffect(configuration.isPressed ? 0.95 : 1)
            .animation(.snappy, value: configuration.isPressed)
    }
}

struct TrailingIconLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 4) { configuration.title; configuration.icon.font(.caption2) }
    }
}

/// One session as the web list draws it (components/SessionRow.tsx): status dot (or Done check) and
/// bold title; the first prompt (or the done note); a footer of chips (Back, Snoozed, Done, Lead,
/// stack, background work, harness, backend), the cwd, then context meter, age and host badge.
struct SessionRow: View {
    var session: Session
    var hostColor: Color = Theme.mutedForeground
    /// Inside its stack's card: no stack chip of its own.
    var inStack = false
    /// The model replied since it was last opened: a heavier title and an accent dot at the end of its line.
    var unread = false

    private var s: Session { session }
    private var done: Session.Done? { s.state == .idle ? s.done : nil }
    private var back: Bool { (s.snooze?.until).map { $0 <= Date().timeIntervalSince1970 * 1000 } ?? false }
    private var subtitle: String {
        let line = (s.title ?? "").split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
        func slug(_ t: String) -> String {
            t.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression).trimmingCharacters(in: ["-"])
        }
        let t = slug(s.displayTitle)
        return !t.isEmpty && slug(line) == t ? "" : String(line.prefix(240))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if done != nil {
                    Image(systemName: "checkmark.circle").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.emerald)
                } else {
                    StatusDot(state: s.state)
                }
                Text(s.displayTitle).font(.system(size: 15, weight: unread ? .heavy : .semibold)).foregroundStyle(Theme.foreground).lineLimit(1)
                if unread {
                    Spacer(minLength: 4)
                    UnreadDot()
                }
            }
            if let note = done?.note, !note.isEmpty {
                Text(note).font(.system(size: 13)).foregroundStyle(Theme.foreground.opacity(0.8)).lineLimit(2).padding(.top, 4)
            } else if !subtitle.isEmpty {
                Text(subtitle).font(.system(size: 13)).foregroundStyle(Theme.mutedForeground).lineLimit(2).padding(.top, 4)
            }
            footer.padding(.top, 6)
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
        .background(done != nil ? Theme.card.opacity(0.6) : Theme.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(borderColor, lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 12))
    }

    private var borderColor: Color {
        if s.state == .waiting { return Theme.waiting.opacity(0.35) }
        if back { return Theme.sky.opacity(0.5) }
        if done != nil { return Theme.emerald.opacity(0.3) }
        return Theme.border.opacity(0.7)
    }

    private var footer: some View {
        HStack(spacing: 6) {
            if back { SignalChip(icon: "alarm.waves.left.and.right", tint: Theme.sky) }
            if s.isSnoozed, let until = s.snooze?.until {
                MiniTag(text: SnoozePicker.time(Date(timeIntervalSince1970: until / 1000), now: Date()), icon: "alarm")
            }
            if done != nil { SignalChip(icon: "checkmark.circle", tint: Theme.emerald) }
            if s.isStackLead { SignalChip(icon: "crown.fill", tint: Theme.gold) }
            if !inStack, let st = s.stack {
                MiniTag(text: st.label ?? st.id, icon: "square.3.layers.3d", tint: Theme.primary)
            }
            if let bg = s.background, (bg.agents?.count ?? 0) + (bg.shells ?? 0) > 0 {
                let a = bg.agents?.count ?? 0
                MiniTag(text: a > 0 ? "\(a)" : "\(bg.shells ?? 0)", icon: a > 0 ? "cpu" : "terminal", tint: Theme.busy)
            }
            if let cwd = s.cwd {
                Text(SessionDetailsView.shortCwd(cwd)).font(.system(size: 11).monospaced()).lineLimit(1).truncationMode(.head)
                    .layoutPriority(-1)
            }
            if let h = s.harness, h != "claude" {
                MiniTag(text: NewSessionView.harnessLabel(h), tint: Theme.primary)
            }
            if let b = s.backend, b != "tmux", b != "unknown" { MiniTag(text: b) }
            Spacer(minLength: 4)
            HStack(spacing: 8) {
                ContextMeter(context: s.context)
                Text(Self.relTime(s.updated_at)).monospacedDigit()
                HostBadge(host: s.host, color: hostColor)
            }
            .fixedSize()
        }
        .font(.system(size: 11))
        .foregroundStyle(Theme.dimmer)
    }

    /// "42s", "5m", "8h", "3d" (web: relTime).
    static func relTime(_ ms: Double?) -> String {
        guard let ms, ms > 0 else { return "" }
        let s = max(0, Int(((Date().timeIntervalSince1970 * 1000 - ms) / 1000).rounded()))
        if s < 60 { return "\(s)s" }
        let m = Int((Double(s) / 60).rounded())
        if m < 60 { return "\(m)m" }
        let h = Int((Double(m) / 60).rounded())
        if h < 48 { return "\(h)h" }
        return "\(Int((Double(h) / 24).rounded()))d"
    }
}

/// The unread mark, Messages-style (with the title in a heavier weight): a small filled dot in the
/// accent colour, no text. Also a collapsed stack's member dot.
struct UnreadDot: View {
    var body: some View {
        Circle().fill(Theme.primary).frame(width: 10, height: 10)
            .accessibilityLabel("Unread: the model replied since you last opened it")
    }
}

/// Web: the icon-only Back / Done / Lead chips, each its own hue.
struct SignalChip: View {
    var icon: String
    var tint: Color
    var body: some View {
        Image(systemName: icon).font(.system(size: 9, weight: .bold))
            .foregroundStyle(tint)
            .frame(width: 20, height: 18)
            .background(tint.opacity(0.15), in: RoundedRectangle(cornerRadius: 5))
            .overlay(RoundedRectangle(cornerRadius: 5).stroke(tint.opacity(0.5), lineWidth: 1))
    }
}

/// Web: the small bordered footer chips (snoozed until, stack, harness, backend).
struct MiniTag: View {
    var text: String
    var icon: String?
    var tint: Color?
    var body: some View {
        HStack(spacing: 3) {
            if let icon { Image(systemName: icon).font(.system(size: 9, weight: .semibold)) }
            Text(text).lineLimit(1)
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(tint ?? Theme.mutedForeground)
        .padding(.horizontal, 4).frame(height: 18)
        .overlay(RoundedRectangle(cornerRadius: 5).stroke((tint ?? Theme.border).opacity(tint == nil ? 1 : 0.4), lineWidth: 1))
    }
}

/// Web: ContextMeter, a tiny bar plus the percentage, coloured by band.
struct ContextMeter: View {
    var context: Session.Context?
    var body: some View {
        if let pct = context?.pct, pct.isFinite {
            let p = max(0, Int(pct.rounded()))
            let c = p > 85 ? Theme.destructive : p >= 60 ? Theme.waiting : Theme.dimmer
            HStack(spacing: 4) {
                ZStack(alignment: .leading) {
                    Capsule().fill(Theme.muted)
                    Capsule().fill(c).frame(width: 20 * CGFloat(min(100, p)) / 100)
                }
                .frame(width: 20, height: 6)
                Text("\(p)%").monospacedDigit()
            }
            .foregroundStyle(c)
        }
    }
}

struct StatusDot: View {
    var state: SessionState
    @State private var pulse = false
    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 10, height: 10)
            .background(Circle().fill(state == .waiting ? Theme.waiting.opacity(0.2) : .clear).padding(-3))
            .opacity(state == .busy && pulse ? 0.35 : 1)
            .onAppear {
                guard state == .busy else { return }
                withAnimation(.easeInOut(duration: 0.9).repeatForever()) { pulse = true }
            }
            .accessibilityLabel(state.label)
    }
    private var color: Color {
        switch state {
        case .waiting: Theme.waiting
        case .busy: Theme.busy
        case .idle: Theme.idle
        case .unknown: Theme.unknown.opacity(0.4)
        }
    }
}

/// One stack's adjacent sessions framed together (web: components/stack/StackGroup.tsx): a header
/// with the stack's name and size, the lead (or the most recent member) on top, the others behind
/// an "N siblings" toggle, collapsed by default and remembered per stack. Collapsed, the hidden
/// members are status dots that open them.
struct StackGroup<Row: View>: View {
    var key: String
    var sessions: [Session]
    @ViewBuilder var row: (Session) -> Row
    @State private var open: Bool
    @Environment(AppModel.self) private var model

    init(key: String, sessions: [Session], @ViewBuilder row: @escaping (Session) -> Row) {
        self.key = key
        self.sessions = sessions
        self.row = row
        _open = State(initialValue: UserDefaults.standard.bool(forKey: "stackOpen." + key))
    }

    var body: some View {
        let first = sessions[0]
        let rest = Array(sessions.dropFirst())
        let led = first.isStackLead
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: "square.3.layers.3d").font(.caption2.weight(.semibold))
                Text(first.stack?.label ?? first.stack?.id ?? "Stack").lineLimit(1)
                Text("· \(sessions.count)").foregroundStyle(Theme.mutedForeground).monospacedDigit()
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.primary)
            .padding(.horizontal, 8).padding(.top, 4)
            row(first)
            if !rest.isEmpty {
                HStack(spacing: 2) {
                    Button {
                        withAnimation(.snappy) { open.toggle() }
                        UserDefaults.standard.set(open, forKey: "stackOpen." + key)
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                                .rotationEffect(.degrees(open ? 90 : 0))
                            Text("\(rest.count) \(led ? (rest.count == 1 ? "sibling" : "siblings") : "more")").monospacedDigit()
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.mutedForeground)
                        .padding(.horizontal, 8).padding(.vertical, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if !open {
                        ForEach(rest) { s in
                            NavigationLink(value: s.id) {
                                Group { if model.isUnread(s) { UnreadDot() } else { StatusDot(state: s.state) } }
                                    .frame(width: 26, height: 26).contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Open \(s.displayTitle) (\(model.isUnread(s) ? "new reply" : s.state.label))")
                        }
                    }
                }
                if open {
                    VStack(spacing: 6) { ForEach(rest) { row($0) } }
                        .padding(.leading, 10)
                        .overlay(alignment: .leading) {
                            RoundedRectangle(cornerRadius: 1).fill(led ? Theme.primary.opacity(0.35) : Theme.border).frame(width: 2)
                        }
                        .padding(.leading, 6)
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
        }
        .padding(4)
        .background(Theme.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Theme.primary.opacity(0.28), lineWidth: 1))
    }
}
