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
            List {
                kindChips
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                if let err = model.listError {
                    Label(err, systemImage: "wifi.exclamationmark").foregroundStyle(.red).font(.footnote)
                }
                ForEach(model.unreachableHosts.filter { scope.contains($0) }, id: \.name) { h in
                    Label("\(h.name) unreachable", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange).font(.footnote)
                }
                let sections = model.sections(scope: scope, host: host, kind: kind, search: search)
                ForEach(sections) { section in
                    Section {
                        if !collapsed.contains(section.id) {
                            ForEach(section.sessions) { s in
                                NavigationLink(value: s.id) { SessionRow(session: s, showHost: host == nil) }
                            }
                        }
                    } header: {
                        Button {
                            withAnimation { collapsed.formSymmetricDifference([section.id]) }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: collapsed.contains(section.id) ? "chevron.right" : "chevron.down")
                                    .font(.caption2.weight(.semibold))
                                Text(section.label)
                                Spacer()
                                if section.waiting > 0 { StatusDot(state: .waiting) }
                                Text("\(section.sessions.count)").monospacedDigit()
                            }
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
                        Label(host, systemImage: "xmark").labelStyle(TrailingIconLabel())
                    }
                    .buttonStyle(ChipStyle(selected: true))
                }
                ForEach(model.availableKinds(scope, host: host)) { k in
                    Button { kind = k } label: {
                        HStack(spacing: 4) {
                            Text(k.label)
                            Text("\(model.count(scope, host: host, kind: k))").foregroundStyle(.secondary).monospacedDigit()
                        }
                    }
                    .buttonStyle(ChipStyle(selected: kind == k))
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
        }
    }
}

struct ChipStyle: ButtonStyle {
    var selected: Bool
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(selected ? .semibold : .regular))
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(selected ? Color.accentColor.opacity(0.18) : Color(.secondarySystemGroupedBackground), in: Capsule())
            .foregroundStyle(selected ? Color.accentColor : Color.primary)
            .opacity(configuration.isPressed ? 0.6 : 1)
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

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            StatusDot(state: session.state).padding(.top, 6)
            VStack(alignment: .leading, spacing: 3) {
                Text(session.displayTitle).font(.body.weight(.medium)).lineLimit(2)
                HStack(spacing: 4) {
                    if !subtitle.isEmpty { Text(subtitle) }
                    if let d = session.lastActivity {
                        if !subtitle.isEmpty { Text("·") }
                        Text(d, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                    }
                }
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if session.state == .waiting, let why = session.waiting_for, !why.isEmpty {
                    Text("needs you · \(why)").font(.caption).foregroundStyle(.orange).lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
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
