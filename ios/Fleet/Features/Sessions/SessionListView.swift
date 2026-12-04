import SwiftUI

struct SessionListView: View {
    @Environment(AppModel.self) private var model
    @State private var filter: ListFilter = .all
    @State private var search = ""
    @State private var collapsed: Set<String> = []
    @State private var showServer = false
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let err = model.listError {
                    Label(err, systemImage: "wifi.exclamationmark").foregroundStyle(.red).font(.footnote)
                }
                ForEach(model.unreachableHosts, id: \.name) { h in
                    Label("\(h.name) unreachable", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange).font(.footnote)
                }
                let sections = model.sections(filter: filter, search: search)
                ForEach(sections) { section in
                    Section {
                        if !collapsed.contains(section.id) {
                            ForEach(section.sessions) { s in
                                NavigationLink(value: s.id) { SessionRow(session: s) }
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
                    ContentUnavailableView("No sessions", systemImage: "tray", description: Text(filter == .all ? "Nothing is running." : "None match this filter."))
                }
            }
            .listStyle(.insetGrouped)
            .searchable(text: $search)
            .refreshable { await model.refresh() }
            .navigationTitle("Fleet")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        Picker("Filter", selection: $filter) {
                            ForEach(ListFilter.allCases) { f in Text(f.label).tag(f) }
                        }
                    } label: {
                        Image(systemName: filter == .all ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showServer = true } label: { Image(systemName: "server.rack") }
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
            .overlay {
                if model.lastLoaded == nil && model.listError == nil { ProgressView() }
            }
        }
    }
}

struct SessionRow: View {
    var session: Session

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            StatusDot(state: session.state).padding(.top, 6)
            VStack(alignment: .leading, spacing: 3) {
                Text(session.displayTitle).font(.body.weight(.medium)).lineLimit(2)
                HStack(spacing: 4) {
                    Text(subtitle)
                    if let d = session.lastActivity {
                        Text("·")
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
        var parts = [session.host]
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
