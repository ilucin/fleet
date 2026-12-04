import SwiftUI

/// Read-only: what the session is, what it is connected to, and its brief.
struct SessionDetailsView: View {
    var session: Session
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var brief: Brief?
    @State private var connections: [Connection] = []
    @State private var loading = true

    var body: some View {
        NavigationStack {
            List {
                Section {
                    LabeledContent("Status", value: session.state.label)
                    LabeledContent("Host", value: session.host)
                    if let cwd = session.cwd { LabeledContent("Directory") { Text(cwd).font(.caption.monospaced()).multilineTextAlignment(.trailing) } }
                    if let b = session.git?.branch { LabeledContent("Branch", value: b) }
                    if let pct = session.context?.pct { LabeledContent("Context", value: "\(Int(pct))%") }
                }

                Section("Connections") {
                    if connections.isEmpty {
                        Text(loading ? "Loading…" : "None").foregroundStyle(.secondary)
                    }
                    ForEach(connections) { c in
                        Button {
                            if let u = c.url.flatMap(URL.init(string:)) { openURL(u) }
                        } label: {
                            HStack {
                                Image(systemName: icon(c.kind)).frame(width: 22)
                                VStack(alignment: .leading) {
                                    Text(c.title).lineLimit(2)
                                    if let d = c.detail { Text(d).font(.caption).foregroundStyle(.secondary) }
                                }
                            }
                        }
                        .disabled(c.url == nil)
                    }
                }

                if let brief, brief.exists == true {
                    if let summary = brief.parsed?.summary, !summary.isEmpty {
                        Section("Brief") { MarkdownView(text: summary).font(.callout) }
                    }
                    if let todos = brief.parsed?.todos, !todos.isEmpty {
                        Section("To do") {
                            ForEach(todos, id: \.self) { t in
                                Label(t.text, systemImage: t.done ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(t.done ? .secondary : .primary)
                            }
                        }
                    }
                    if let res = brief.parsed?.resources, !res.isEmpty {
                        Section("Resources") {
                            ForEach(res, id: \.self) { r in
                                Button {
                                    if let u = r.url.flatMap(URL.init(string:)) { openURL(u) }
                                } label: {
                                    VStack(alignment: .leading) {
                                        Text(r.label ?? r.text).lineLimit(2)
                                        Text([r.kind, r.prState].compactMap { $0 }.joined(separator: " · "))
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                                .disabled(r.url == nil)
                            }
                        }
                    }
                }

                Section("Session") {
                    if let h = session.harness { LabeledContent("Agent", value: h) }
                    if let m = session.model { LabeledContent("Model", value: m) }
                    if let t = session.tmux_session { LabeledContent("tmux", value: t) }
                    LabeledContent("ID") { Text(session.session_id).font(.caption.monospaced()).textSelection(.enabled) }
                }
            }
            .navigationTitle(session.displayTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { await load() }
        }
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
        guard let c = app.client else { return }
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
