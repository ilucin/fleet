import SwiftUI

struct MessageView: View {
    var message: Message
    var showTime: Bool
    var speak: (() -> Void)?

    var body: some View {
        switch message.kind {
        case "user":
            UserBubble(text: message.text, queued: message.queued == true, date: showTime ? message.date : nil)
        case "assistant" where message.final == false:
            // Narration between tool calls: a quiet progress note.
            Text(MarkdownView.inline(message.text))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(.quaternary).frame(width: 2) }
                .frame(maxWidth: .infinity, alignment: .leading)
        case "assistant":
            VStack(alignment: .leading, spacing: 6) {
                MarkdownView(text: message.text)
                HStack(spacing: 12) {
                    if let speak {
                        Button(action: speak) { Image(systemName: "speaker.wave.2") }
                            .buttonStyle(.borderless).font(.caption)
                    }
                    if showTime, let d = message.date { Text(d, style: .time).font(.caption2) }
                }
                .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case "command":
            if let args = message.args, !args.isEmpty {
                UserBubble(text: "\(message.name ?? "") \(args)", queued: false, date: nil, mono: true)
            } else {
                Text(message.name ?? message.text)
                    .font(.caption.monospaced())
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(.quaternary, in: Capsule())
                    .frame(maxWidth: .infinity)
            }
        default: // system
            Text(MarkdownView.inline(message.text))
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        }
    }
}

struct UserBubble: View {
    var text: String
    var queued: Bool
    var date: Date?
    var mono = false
    var pending = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 3) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(Self.segments(text).enumerated()), id: \.offset) { _, seg in
                    switch seg {
                    case .text(let t):
                        Text(t).font(mono ? .callout.monospaced() : .body)
                    case .pasted(let t):
                        PastedBlock(text: t)
                    }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(queued || pending ? Color.clear : Color.accentColor.opacity(0.15),
                        in: RoundedRectangle(cornerRadius: 16))
            .overlay {
                if queued || pending {
                    RoundedRectangle(cornerRadius: 16)
                        .strokeBorder(Color.accentColor.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                }
            }
            .textSelection(.enabled)
            if queued { Text("Queued").font(.caption2).foregroundStyle(.secondary) }
            else if pending { Text("Sending…").font(.caption2).foregroundStyle(.secondary) }
            else if let date { Text(date, style: .time).font(.caption2).foregroundStyle(.secondary) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 40)
    }

    enum Segment { case text(String), pasted(String) }

    /// Splits out `<pasted_content …>…</pasted_content …>` blocks, as the web chat does.
    static func segments(_ text: String) -> [Segment] {
        var out: [Segment] = []
        var rest = Substring(text)
        let pattern = /<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/
        while let m = rest.firstMatch(of: pattern) {
            let before = rest[..<m.range.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
            if !before.isEmpty { out.append(.text(before)) }
            out.append(.pasted(String(m.output.1).trimmingCharacters(in: .whitespacesAndNewlines)))
            rest = rest[m.range.upperBound...]
        }
        let tail = rest.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty || out.isEmpty { out.append(.text(tail)) }
        return out
    }
}

/// A pasted block: collapsed to its first lines, tap to see all of it.
struct PastedBlock: View {
    var text: String
    @State private var expanded = false

    private var lines: Int { text.split(separator: "\n", omittingEmptySubsequences: false).count }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { expanded.toggle() }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2.weight(.semibold))
                    Text("Pasted · \(lines) line\(lines == 1 ? "" : "s")").font(.caption.weight(.medium))
                }
                .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            Text(text)
                .font(.callout)
                .lineLimit(expanded ? nil : 3)
                .foregroundStyle(expanded ? .primary : .secondary)
                .onTapGesture { withAnimation(.easeInOut(duration: 0.2)) { expanded.toggle() } }
        }
        .padding(.leading, 8)
        .overlay(alignment: .leading) { Rectangle().fill(Color.accentColor.opacity(0.4)).frame(width: 2) }
    }
}

/// An AskUserQuestion prompt. Answerable only while it is the pending one and the session waits.
struct QuestionCard: View {
    var message: Message
    var answerable: Bool
    var submit: ([[String: Any]]) async -> Void
    var dismiss: () async -> Void

    @State private var picked: [Int: Set<Int>] = [:]
    @State private var other: [Int: String] = [:]
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array((message.questions ?? []).enumerated()), id: \.offset) { qi, q in
                VStack(alignment: .leading, spacing: 6) {
                    if let h = q.header, !h.isEmpty { Text(h.uppercased()).font(.caption2.bold()).foregroundStyle(.secondary) }
                    Text(q.question).font(.subheadline.weight(.medium))
                    if let answers = message.answers, qi < answers.count, let a = answers[qi] {
                        Label(a, systemImage: "checkmark.circle.fill").font(.footnote).foregroundStyle(.green)
                    } else {
                        ForEach(Array(q.options.enumerated()), id: \.offset) { oi, o in
                            Button {
                                toggle(qi, oi, multi: q.multiSelect == true)
                            } label: {
                                HStack(alignment: .top) {
                                    Image(systemName: (picked[qi] ?? []).contains(oi) ? "largecircle.fill.circle" : "circle")
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(o.label)
                                        if let d = o.description, !d.isEmpty { Text(d).font(.caption).foregroundStyle(.secondary) }
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                            .disabled(!answerable)
                        }
                        if answerable && q.noOther != true {
                            TextField("Other…", text: Binding(get: { other[qi] ?? "" }, set: { other[qi] = $0 }))
                                .textFieldStyle(.roundedBorder).font(.footnote)
                        }
                    }
                }
            }
            if message.declined == true { Text("Declined").font(.caption).foregroundStyle(.secondary) }
            if answerable {
                HStack {
                    Button("Dismiss", role: .cancel) { Task { busy = true; await dismiss(); busy = false } }
                    Spacer()
                    Button("Answer") { Task { busy = true; await submit(answers); busy = false } }
                        .buttonStyle(.borderedProminent)
                        .disabled(!complete || busy)
                }
            }
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
    }

    private func toggle(_ qi: Int, _ oi: Int, multi: Bool) {
        var s = picked[qi] ?? []
        if multi { s.formSymmetricDifference([oi]) } else { s = [oi]; other[qi] = "" }
        picked[qi] = s
    }

    private var complete: Bool {
        (message.questions ?? []).indices.allSatisfy { !(picked[$0] ?? []).isEmpty || !(other[$0] ?? "").trimmingCharacters(in: .whitespaces).isEmpty }
    }

    private var answers: [[String: Any]] {
        (message.questions ?? []).indices.map { qi in
            let text = (other[qi] ?? "").trimmingCharacters(in: .whitespaces)
            let multi = message.questions?[qi].multiSelect == true
            if !text.isEmpty && !multi { return ["options": [Int](), "text": text] }
            var a: [String: Any] = ["options": (picked[qi] ?? []).sorted()]
            if !text.isEmpty { a["text"] = text }
            return a
        }
    }
}
