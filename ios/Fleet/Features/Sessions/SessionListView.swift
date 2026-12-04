import SwiftUI

struct SessionListView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("list.scope") private var scope: HostScope = .private
    @AppStorage("list.kind") private var kind: SessionKind = .sessions
    @AppStorage("list.host") private var hostFilter = ""
    @State private var search = ""
    @State private var collapsed: Set<String> = []
    @State private var showServer = false
    @State private var path = NavigationPath()

    private var host: String? {
        hostFilter.isEmpty || !model.hostNames(in: scope).contains(hostFilter) ? nil : hostFilter
    }

    var body: some View {
        NavigationStack(path: $path) {
            let sections = model.sections(scope: scope, host: host, kind: kind, search: search)
            List {
                if !sections.isEmpty && search.isEmpty {
                    StatsStrip(sessions: sections.flatMap(\.sessions))
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
                if let err = model.listError {
                    Label(err, systemImage: "wifi.exclamationmark").foregroundStyle(.red).font(.footnote)
                }
                ForEach(model.unreachableHosts.filter { scope.contains($0) }, id: \.name) { h in
                    Label("\(h.name) unreachable", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange).font(.footnote)
                }
                ForEach(sections) { section in
                    Section {
                        if !collapsed.contains(section.id) {
                            ForEach(section.sessions) { s in
                                NavigationLink(value: s.id) {
                                SessionRow(session: s, showHost: host == nil, kind: model.kinds(of: s).sorted { $0.rawValue < $1.rawValue }.first ?? .sessions)
                            }
                            }
                        }
                    } header: {
                        Button {
                            withAnimation { collapsed.formSymmetricDifference([section.id]) }
                        } label: {
                            HStack(spacing: 6) {
                                Text(section.label).font(.footnote.weight(.semibold)).textCase(nil).foregroundStyle(.primary)
                                Text("\(section.sessions.count)").font(.caption2.weight(.semibold)).monospacedDigit()
                                    .padding(.horizontal, 6).padding(.vertical, 1)
                                    .background(Color(.tertiarySystemFill), in: Capsule())
                                if section.waiting > 0 {
                                    Text("\(section.waiting) need\(section.waiting == 1 ? "s" : "") you").font(.caption2.weight(.semibold))
                                        .foregroundStyle(.orange)
                                }
                                Spacer()
                                Image(systemName: "chevron.down")
                                    .font(.caption2.weight(.bold))
                                    .rotationEffect(.degrees(collapsed.contains(section.id) ? -90 : 0))
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                if sections.isEmpty && model.lastLoaded != nil {
                    ContentUnavailableView("No sessions", systemImage: "tray",
                                           description: Text(search.isEmpty ? "Nothing here." : "Nothing matches."))
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .contentMargins(.top, 4, for: .scrollContent)
            .safeAreaInset(edge: .top, spacing: 0) { kindChips }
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
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showServer = true } label: { Image(systemName: "gearshape") }
                }
            }
            .navigationDestination(for: String.self) { id in
                ChatScreen(sessionID: id)
            }
            .sheet(isPresented: $showServer) { SetupView(isSheet: true) }
            .task {
                // Debug/screenshot hook: launch with `-openSession <host>/<session_id>`.
                if let id = UserDefaults.standard.string(forKey: "openSession"), path.isEmpty { path.append(id) }
            }
            .onChange(of: scope) { _, _ in hostFilter = "" }
            .overlay {
                if model.lastLoaded == nil && model.listError == nil { ProgressView() }
            }
        }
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
                    .buttonStyle(ChipStyle(selected: true, tint: .gray))
                }
                ForEach(model.availableKinds(scope, host: host)) { k in
                    let n = model.count(scope, host: host, kind: k)
                    Button { withAnimation(.snappy) { kind = k } } label: {
                        HStack(spacing: 6) {
                            Image(systemName: k.icon).font(.caption.weight(.semibold))
                            Text(k.label)
                            Text("\(n)").font(.caption.weight(.bold)).monospacedDigit()
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .background(kind == k ? Color.white.opacity(0.25) : Color(.tertiarySystemFill), in: Capsule())
                        }
                    }
                    .buttonStyle(ChipStyle(selected: kind == k, tint: k.tint))
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .scrollClipDisabled()
        .background(.bar)
    }
}

struct ChipStyle: ButtonStyle {
    var selected: Bool
    var tint: Color = .accentColor
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.leading, 12).padding(.trailing, 8).padding(.vertical, 7)
            .background {
                Capsule().fill(selected ? AnyShapeStyle(tint.gradient) : AnyShapeStyle(Color(.secondarySystemGroupedBackground)))
                    .shadow(color: selected ? tint.opacity(0.35) : .black.opacity(0.06), radius: selected ? 6 : 2, y: 2)
            }
            .foregroundStyle(selected ? Color.white : Color.primary)
            .scaleEffect(configuration.isPressed ? 0.95 : 1)
            .animation(.snappy, value: configuration.isPressed)
    }
}

/// Needs you / working / idle at a glance, for what the filters show.
struct StatsStrip: View {
    var sessions: [Session]
    var body: some View {
        HStack(spacing: 10) {
            tile(.waiting, "Needs you", "hand.raised.fill", .orange)
            tile(.busy, "Working", "bolt.fill", .green)
            tile(.idle, "Idle", "moon.zzz.fill", .gray)
        }
        .padding(.horizontal, 16).padding(.vertical, 6)
    }
    private func tile(_ st: SessionState, _ label: String, _ icon: String, _ c: Color) -> some View {
        let n = sessions.filter { $0.state == st }.count
        return HStack(spacing: 8) {
            Image(systemName: icon).font(.subheadline.weight(.semibold)).foregroundStyle(n > 0 ? c : .secondary)
            VStack(alignment: .leading, spacing: 0) {
                Text("\(n)").font(.headline.weight(.bold)).monospacedDigit().contentTransition(.numericText())
                Text(label).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(n > 0 && st != .idle ? AnyShapeStyle(c.opacity(0.12)) : AnyShapeStyle(Color(.secondarySystemGroupedBackground)))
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

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(kind.tint.gradient)
                .frame(width: 38, height: 38)
                .overlay { Image(systemName: kind.icon).font(.system(size: 16, weight: .semibold)).foregroundStyle(.white) }
                .overlay(alignment: .bottomTrailing) {
                    StatusDot(state: session.state)
                        .padding(2.5)
                        .background(Circle().fill(Color(.secondarySystemGroupedBackground)))
                        .offset(x: 4, y: 4)
                }
                .opacity(session.state == .idle || session.state == .unknown ? 0.75 : 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(session.displayTitle).font(.body.weight(.semibold)).lineLimit(2)
                HStack(spacing: 4) {
                    if !subtitle.isEmpty { Text(subtitle) }
                    if let d = session.lastActivity {
                        if !subtitle.isEmpty { Text("·") }
                        Text(d, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    }
                }
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if session.state == .waiting {
                    Label((session.waiting_for?.isEmpty == false ? session.waiting_for! : "needs you"), systemImage: "hand.raised.fill")
                        .font(.caption.weight(.semibold)).foregroundStyle(.orange).lineLimit(1)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(Color.orange.opacity(0.14), in: Capsule())
                }
            }
        }
        .padding(.vertical, 4)
    }

    private var subtitle: String {
        var parts = showHost ? [session.host] : []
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
        case .waiting: .orange
        case .busy: .green
        case .idle: .secondary.opacity(0.5)
        case .unknown: .gray.opacity(0.3)
        }
    }
}
