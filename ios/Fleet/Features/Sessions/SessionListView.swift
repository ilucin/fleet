import SwiftUI

struct SessionListView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("list.scope") private var scope: HostScope = .private
    @AppStorage("list.kind") private var kind: SessionKind = .sessions
    @AppStorage("list.host") private var hostFilter = ""
    @State private var search = ""
    @State private var showServer = false
    @State private var showNew = false
    @State private var path = NavigationPath()

    private var host: String? {
        hostFilter.isEmpty || !model.hostNames(in: scope).contains(hostFilter) ? nil : hostFilter
    }

    var body: some View {
        NavigationStack(path: $path) {
            let entries = model.entries(scope: scope, host: host, kind: kind, search: search)
            VStack(spacing: 0) {
            kindChips
            ScrollView {
                LazyVStack(spacing: 8) {
                    if !entries.isEmpty && search.isEmpty {
                        StatsStrip(sessions: entries.flatMap(\.sessions)).padding(.horizontal, -16)
                    }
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
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            }
            .background(Theme.background)
            .searchable(text: $search)
            .refreshable { await model.refresh() }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Picker("Scope", selection: $scope) {
                        ForEach(HostScope.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .fixedSize()
                }
                ToolbarItem(placement: .topBarLeading) { hostMenu }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button { showServer = true } label: { Image(systemName: "gearshape") }
                    Button { showNew = true } label: { Image(systemName: "plus") }
                        .accessibilityLabel("New session")
                }
            }
            .navigationDestination(for: String.self) { id in
                ChatScreen(sessionID: id)
            }
            .sheet(isPresented: $showServer) { SettingsView() }
            .sheet(isPresented: $showNew) { NewSessionView(prefill: nil).newSessionSheet() }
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
                if UserDefaults.standard.bool(forKey: "openSettings") { showServer = true }
                if UserDefaults.standard.bool(forKey: "openNew") { showNew = true }
            }
            .onChange(of: scope) { _, _ in hostFilter = "" }
            .overlay {
                if model.lastLoaded == nil && model.listError == nil { ProgressView() }
            }
        }
    }

    private func card(_ s: Session, inStack: Bool) -> some View {
        NavigationLink(value: s.id) {
            SessionRow(session: s, showHost: host == nil,
                       kind: model.kinds(of: s).sorted { $0.rawValue < $1.rawValue }.first ?? .sessions,
                       hostColor: model.hostColor(s.host), showStack: !inStack)
                .padding(.horizontal, 12).padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.border, lineWidth: 1))
                .contentShape(RoundedRectangle(cornerRadius: 14))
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
            Image(systemName: host == nil ? "desktopcomputer" : "desktopcomputer.and.arrow.down")
                .symbolVariant(host == nil ? .none : .fill)
        }
        .accessibilityLabel("Filter by shed")
    }

    private var kindChips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if let host {
                    Button { hostFilter = "" } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "desktopcomputer").font(.caption)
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
                            Image(systemName: k.icon).font(.caption.weight(.semibold))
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

/// Needs you / working / idle at a glance, for what the filters show.
struct StatsStrip: View {
    var sessions: [Session]
    var body: some View {
        HStack(spacing: 10) {
            tile(.waiting, "Needs you", "hand.raised.fill", Theme.waiting)
            tile(.busy, "Working", "bolt.fill", Theme.busy)
            tile(.idle, "Idle", "moon.zzz.fill", Theme.idle)
        }
        .padding(.horizontal, 16).padding(.vertical, 6)
    }
    private func tile(_ st: SessionState, _ label: String, _ icon: String, _ c: Color) -> some View {
        let n = sessions.filter { $0.state == st }.count
        return HStack(spacing: 8) {
            Image(systemName: icon).font(.subheadline.weight(.semibold)).foregroundStyle(n > 0 ? c : .secondary)
            VStack(alignment: .leading, spacing: 0) {
                Text("\(n)").font(.headline.weight(.bold)).monospacedDigit().contentTransition(.numericText())
                Text(label).font(.caption2).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.7)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(n > 0 && st != .idle ? AnyShapeStyle(c.opacity(0.14)) : AnyShapeStyle(Theme.card))
                .stroke(Theme.border, lineWidth: 1)
        }
    }
}

struct TrailingIconLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 4) { configuration.title; configuration.icon.font(.caption2) }
    }
}

struct SessionRow: View {
    var session: Session
    var showHost = true
    var kind: SessionKind = .sessions
    var hostColor: Color = Theme.mutedForeground
    /// A lone member of a stack shows the stack's name (inside a stack card it's in the header).
    var showStack = true

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Theme.accent)
                .frame(width: 38, height: 38)
                .overlay { Image(systemName: kind.icon).font(.system(size: 16, weight: .semibold)).foregroundStyle(Theme.primary) }
                .overlay(alignment: .bottomTrailing) {
                    StatusDot(state: session.state)
                        .padding(2.5)
                        .background(Circle().fill(Theme.card))
                        .offset(x: 4, y: 4)
                }
                .opacity(session.state == .idle || session.state == .unknown ? 0.75 : 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(session.displayTitle).font(.body.weight(.semibold)).lineLimit(2)
                HStack(spacing: 4) {
                    if showHost { Text(session.host).foregroundStyle(hostColor) }
                    if showHost && !subtitle.isEmpty { Text("·") }
                    if !subtitle.isEmpty { Text(subtitle) }
                    if let d = session.lastActivity {
                        if showHost || !subtitle.isEmpty { Text("·") }
                        Text(d, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    }
                }
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if showStack, let st = session.stack {
                    Label(st.label ?? st.id, systemImage: "square.3.layers.3d")
                        .font(.caption2.weight(.medium)).foregroundStyle(Theme.primary).lineLimit(1)
                }
                if session.state == .waiting {
                    Label((session.waiting_for?.isEmpty == false ? session.waiting_for! : "needs you"), systemImage: "hand.raised.fill")
                        .font(.caption.weight(.semibold)).foregroundStyle(Theme.waiting).lineLimit(1)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(Theme.waiting.opacity(0.14), in: Capsule())
                }
            }
        }
        .padding(.vertical, 4)
    }

    private var subtitle: String {
        var parts: [String] = []
        if let bg = session.background {
            let a = bg.agents?.count ?? 0, sh = bg.shells ?? 0
            if a > 0 { parts.append("\(a) agent\(a == 1 ? "" : "s")") }
            if sh > 0 { parts.append("\(sh) shell\(sh == 1 ? "" : "s")") }
        }
        return parts.joined(separator: " · ")
    }
}

struct StatusDot: View {
    var state: SessionState
    @State private var pulse = false
    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 9, height: 9)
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
        case .idle: Theme.idle.opacity(0.6)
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
                                StatusDot(state: s.state).frame(width: 26, height: 26).contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Open \(s.displayTitle) (\(s.state.label))")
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
