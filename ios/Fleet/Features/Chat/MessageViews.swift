import SwiftUI

// One message of the conversation, as the web UI's components/session/ChatView.tsx draws it.

struct MessageView: View {
    var message: Message
    var caption: String
    /// The pending AskUserQuestion's actions; nil = the card is a read-only record.
    var actions: QuestionActions?
    var speak: (() -> Void)?

    var body: some View {
        switch message.kind ?? message.role ?? "assistant" {
        case "question" where message.questions != nil:
            VStack(alignment: .leading, spacing: 3) {
                QuestionCard(message: message, actions: actions)
                Caption(text: caption)
            }
        case "command":
            if let name = message.name, let args = message.args?.trimmingCharacters(in: .whitespacesAndNewlines), !args.isEmpty {
                // A command with arguments is a prompt in disguise: a user bubble headed by the command.
                VStack(alignment: .trailing, spacing: 3) {
                    VStack(alignment: .leading, spacing: 6) {
                        CommandChip(name: name)
                        if name == "!" { Text(args).font(.callout.monospaced()) } else { UserText(text: args) }
                    }
                    .bubble(user: true)
                    Caption(text: caption)
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 32)
            } else {
                Text(message.text.isEmpty ? (message.name ?? "") : message.text)
                    .font(.caption.monospaced())
                    .foregroundStyle(Theme.waiting.opacity(0.9))
                    .padding(.horizontal, 10).padding(.vertical, 3)
                    .background(Theme.muted, in: Capsule())
                    .frame(maxWidth: .infinity)
            }
        case "scheduled":
            ScheduledRow(message: message, caption: caption)
        case "system":
            Text(message.text)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 16)
        case "user" where Meetings.parse(message.text) != nil:
            MeetingPromptRow(prompt: Meetings.parse(message.text)!, queued: message.queued == true)
        case "user":
            UserBubble(text: message.text, queued: message.queued == true, caption: caption)
        default:
            if message.final == false {
                // Narration between tool calls: a quiet progress note.
                VStack(alignment: .leading, spacing: 3) {
                    MarkdownView(text: message.text)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .padding(.leading, 10)
                        .overlay(alignment: .leading) { Rectangle().fill(Theme.border).frame(width: 2) }
                    Caption(text: caption)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                VStack(alignment: .leading, spacing: 3) {
                    MarkdownView(text: message.text).bubble(user: false)
                    HStack(spacing: 8) {
                        if !caption.isEmpty { Text(caption) }
                        if let speak {
                            Button(action: speak) { Image(systemName: "speaker.wave.2") }.buttonStyle(.borderless)
                        }
                    }
                    .font(.caption2).foregroundStyle(.secondary).padding(.horizontal, 4)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

/// A scheduled task's prompt (CronCreate, /loop): one collapsed line, the prompt on demand.
private struct ScheduledRow: View {
    var message: Message
    var caption: String
    @State private var open = false

    var body: some View {
        DisclosureGroup(isExpanded: $open) {
            Text(message.text)
                .font(.caption)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 4)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "alarm").foregroundStyle(Theme.waiting.opacity(0.9))
                Text("Scheduled task").fontWeight(.medium)
                if let s = message.schedule { Text("· \(s)").foregroundStyle(.secondary).lineLimit(1) }
                Spacer(minLength: 4)
                Text(message.queued == true ? "Queued" : caption).foregroundStyle(.secondary).monospacedDigit()
            }
            .font(.caption)
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(Theme.muted.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.border, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
    }
}

private struct Caption: View {
    var text: String
    var body: some View {
        if !text.isEmpty { Text(text).font(.caption2.monospacedDigit()).foregroundStyle(.secondary).padding(.horizontal, 4) }
    }
}

extension View {
    func bubble(user: Bool) -> some View {
        self
            .padding(.horizontal, 12).padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(user ? Color.accentColor.opacity(0.13) : Theme.card,
                        in: UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: user ? 16 : 5,
                                                   bottomTrailingRadius: user ? 5 : 16, topTrailingRadius: 16))
    }
}

struct CommandChip: View {
    var name: String
    var body: some View {
        let shell = name == "!"
        Label(shell ? "shell" : name, systemImage: shell ? "terminal" : "command")
            .font(.caption2.monospaced())
            .foregroundStyle(Theme.waiting.opacity(0.9))
            .padding(.horizontal, 8).padding(.vertical, 2)
            .background(Theme.muted, in: Capsule())
    }
}

struct UserBubble: View {
    var text: String
    var queued: Bool
    var caption: String
    var pending = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 3) {
            UserText(text: text)
                .bubble(user: true)
                .opacity(queued || pending ? 0.75 : 1)
                .overlay {
                    if queued || pending {
                        UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: 16, bottomTrailingRadius: 5, topTrailingRadius: 16)
                            .strokeBorder(Color.accentColor.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    }
                }
            if queued {
                Label("Queued · Claude reads it when it finishes the current step", systemImage: "clock")
                    .font(.caption2).foregroundStyle(.secondary).padding(.horizontal, 4)
            } else if pending {
                Text("Sending…").font(.caption2).foregroundStyle(.secondary).padding(.horizontal, 4)
            } else {
                Caption(text: caption)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 32)
    }
}

/// A user prompt: typed text (URLs and existing paths linked), `<pasted_content>` blocks as
/// collapsible quotes, and the review map's brief / focus lines as chips.
struct UserText: View {
    var text: String
    @Environment(FileLinks.self) private var links: FileLinks?

    var body: some View {
        let talk = MapTalk.split(text)
        VStack(alignment: .leading, spacing: 6) {
            if let talk, talk.brief != nil || talk.focus != nil {
                HStack(spacing: 4) {
                    if talk.brief != nil { MiniChip(text: "map brief", icon: nil) }
                    if talk.focus != nil { MiniChip(text: talk.name ?? "map focus", icon: "scope") }
                }
            }
            ForEach(Array(Self.segments(talk.map { $0.tag + $0.body } ?? text).enumerated()), id: \.offset) { _, seg in
                switch seg {
                case .text(let t): Text(Inlines.linkified(t, links: links))
                case .pasted(let t): PastedBlock(text: t)
                }
            }
            let images = Paths.textCandidates(text).compactMap { links?.file($0) }.filter { $0.kind == "image" }
            if !images.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) { ForEach(images) { Thumbnail(stat: $0) } }
                }
            }
        }
        .textSelection(.enabled)
    }

    enum Segment { case text(String), pasted(String) }

    private static let pastedRE = try! NSRegularExpression(pattern: #"<pasted_content(?:\s[^>]*)?>([\s\S]*?)</pasted_content(?:\s[^>]*)?>"#)

    /// Typed text and `<pasted_content>` blocks (tags dropped, blank edges trimmed).
    static func segments(_ text: String) -> [Segment] {
        let ns = text as NSString
        var out: [Segment] = []
        var last = 0
        for m in pastedRE.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let before = ns.substring(with: NSRange(location: last, length: m.range.location - last)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !before.isEmpty { out.append(.text(before)) }
            let body = ns.substring(with: m.range(at: 1))
                .replacingOccurrences(of: #"^\n+"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
            if !body.isEmpty { out.append(.pasted(body)) }
            last = m.range.location + m.range.length
        }
        let rest = ns.substring(from: last).trimmingCharacters(in: .whitespacesAndNewlines)
        if !rest.isEmpty || out.isEmpty { out.append(.text(last > 0 ? rest : text)) }
        return out
    }
}

/// An image a prompt references (an upload): a thumbnail that opens the preview.
struct Thumbnail: View {
    var stat: FileStat
    @Environment(FileLinks.self) private var links
    @Environment(\.openURL) private var openURL
    @State private var image: UIImage?

    var body: some View {
        Button {
            if let url = FileURL.make(stat.input) { openURL(url) }
        } label: {
            ZStack {
                RoundedRectangle(cornerRadius: 10).fill(Theme.muted)
                if let image { Image(uiImage: image).resizable().scaledToFill() } else { ProgressView() }
            }
            .frame(width: 96, height: 96)
            .clipShape(RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .task(id: stat.path) {
            if let d = await links.data(stat) { image = UIImage(data: d)?.preparingThumbnail(of: CGSize(width: 240, height: 240)) }
        }
    }
}

struct MiniChip: View {
    var text: String
    var icon: String?
    var body: some View {
        HStack(spacing: 3) {
            if let icon { Image(systemName: icon) }
            Text(text).lineLimit(1)
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 6).padding(.vertical, 2)
        .background(Theme.background.opacity(0.6), in: RoundedRectangle(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.accentColor.opacity(0.3)))
    }
}

/// The review map's chat prefixes (web: lib/specMap.ts splitMapTalk).
enum MapTalk {
    static let talkMark = "[spec map talk]"
    static let focusMark = "[map focus:"

    static func split(_ text: String) -> (tag: String, brief: String?, focus: String?, name: String?, body: String)? {
        let tag = text.hasPrefix("[voice mode] ") ? "[voice mode] " : ""
        var t = String(text.dropFirst(tag.count))
        guard t.hasPrefix(talkMark) || t.hasPrefix(focusMark) else { return nil }
        var brief: String?, focus: String?
        if t.hasPrefix(talkMark) {
            if let r = t.range(of: "\n\n") { brief = String(t[..<r.lowerBound]); t = String(t[r.upperBound...]) } else { brief = t; t = "" }
        }
        if t.hasPrefix(focusMark) {
            if let r = t.range(of: "\n") { focus = String(t[..<r.lowerBound]); t = String(t[r.upperBound...]) } else { focus = t; t = "" }
        }
        let name = focus.flatMap { f in f.firstMatch(of: /"([^"]*)"/).map { String($0.1) } }
        return (tag, brief, focus, name, t)
    }
}

/// A pasted block: short ones open, longer ones collapsed; tap the header to toggle.
struct PastedBlock: View {
    var text: String
    @State private var expanded: Bool
    @Environment(FileLinks.self) private var links: FileLinks?

    init(text: String) {
        self.text = text
        _expanded = State(initialValue: text.split(separator: "\n", omittingEmptySubsequences: false).count <= 6)
    }

    private var lines: Int { text.split(separator: "\n", omittingEmptySubsequences: false).count }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { expanded.toggle() }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "chevron.right").rotationEffect(.degrees(expanded ? 90 : 0))
                    Image(systemName: "doc.on.clipboard")
                    Text("Pasted · \(lines) \(lines == 1 ? "line" : "lines")")
                    Spacer(minLength: 0)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8).padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                Divider()
                ScrollView {
                    Text(Inlines.linkified(text, links: links))
                        .font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                }
                .frame(maxHeight: 320)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .background(Theme.background.opacity(0.4), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.accentColor.opacity(0.2)))
    }
}

// MARK: AskUserQuestion

struct QuestionActions {
    var answer: (_ toolUseId: String, _ answers: [[String: Any]]) async throws -> Void
    var dismiss: () async throws -> Void
}

/// Claude's AskUserQuestion prompt: answerable while it is the one Claude waits on, a record after.
struct QuestionCard: View {
    var message: Message
    var actions: QuestionActions?

    private var open: Bool { message.answers == nil && message.declined != true }

    var body: some View {
        let live = open && actions != nil
        VStack(alignment: .leading, spacing: 14) {
            if live, let actions {
                AnswerForm(id: message.id ?? "", questions: message.questions ?? [], actions: actions)
                    .id(message.id)
            } else {
                record
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 16))
        .overlay {
            RoundedRectangle(cornerRadius: 16)
                .stroke(live ? Theme.waiting.opacity(0.6) : Theme.border, lineWidth: live ? 1.5 : 0.5)
        }
    }

    @ViewBuilder private var record: some View {
        ForEach(Array((message.questions ?? []).enumerated()), id: \.offset) { i, q in
            VStack(alignment: .leading, spacing: 6) {
                QuestionHeading(q: q)
                if let answers = message.answers {
                    Label {
                        Text((i < answers.count ? answers[i] : nil) ?? "—")
                    } icon: {
                        Image(systemName: "checkmark").foregroundStyle(Color.accentColor)
                    }
                    .font(.callout).foregroundStyle(.secondary)
                } else {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(q.options.enumerated()), id: \.offset) { j, o in
                            Text("\(j + 1). \(o.label)").font(.callout).foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        if message.declined == true {
            Text("Dismissed: answered in the chat").font(.caption).foregroundStyle(.secondary)
        } else if message.answers == nil {
            Text("Waiting for an answer").font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct QuestionHeading: View {
    var q: Message.Question
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let h = q.header, !h.isEmpty {
                Label(h, systemImage: "questionmark.circle")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Theme.waiting)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Theme.waiting.opacity(0.15), in: Capsule())
            }
            Text(q.question).font(.body.weight(.medium))
        }
    }
}

private struct AnswerForm: View {
    var id: String
    var questions: [Message.Question]
    var actions: QuestionActions

    struct Draft { var options: [Int] = []; var text = "" }
    @State private var drafts: [Draft]
    @State private var busy: String?
    @State private var error: String?

    init(id: String, questions: [Message.Question], actions: QuestionActions) {
        self.id = id
        self.questions = questions
        self.actions = actions
        _drafts = State(initialValue: questions.map { _ in Draft() })
    }

    private var ready: Bool { drafts.allSatisfy { !$0.options.isEmpty || !$0.text.trimmingCharacters(in: .whitespaces).isEmpty } }

    var body: some View {
        ForEach(Array(questions.enumerated()), id: \.offset) { i, q in
            VStack(alignment: .leading, spacing: 8) {
                QuestionHeading(q: q)
                if q.multiSelect == true { Text("Pick any").font(.caption).foregroundStyle(.secondary) }
                ForEach(Array(q.options.enumerated()), id: \.offset) { j, o in
                    option(q: q, i: i, j: j, o: o)
                }
                if q.noOther != true {
                    TextField("Something else…", text: Binding(
                        get: { drafts[i].text },
                        set: { v in
                            let line = v.replacingOccurrences(of: "\n", with: " ")
                            drafts[i].text = line
                            if q.multiSelect != true && !line.trimmingCharacters(in: .whitespaces).isEmpty { drafts[i].options = [] }
                        }))
                        .padding(.horizontal, 12).padding(.vertical, 10)
                        .background(Theme.background.opacity(0.5), in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(drafts[i].text.isEmpty ? Theme.border : Color.accentColor))
                        .submitLabel(.send)
                        .onSubmit { if ready { run("answer") } }
                }
            }
            .disabled(busy != nil)
        }
        if let error { Text(error).font(.caption).foregroundStyle(Theme.destructive) }
        HStack {
            Spacer()
            Button { run("dismiss") } label: {
                HStack(spacing: 4) {
                    if busy == "dismiss" { ProgressView().controlSize(.small) } else { Image(systemName: "xmark") }
                    Text("Dismiss")
                }
            }
            .buttonStyle(.bordered)
            .tint(.secondary)
            Button { run("answer") } label: {
                HStack(spacing: 4) {
                    if busy == "answer" { ProgressView().controlSize(.small).tint(.white) } else { Image(systemName: "paperplane.fill") }
                    Text(questions.count > 1 ? "Submit answers" : "Answer")
                }
            }
            .buttonStyle(.borderedProminent)
            .disabled(!ready || busy != nil)
        }
        .disabled(busy != nil)
    }

    private func option(q: Message.Question, i: Int, j: Int, o: Message.Question.Option) -> some View {
        let on = drafts[i].options.contains(j)
        let multi = q.multiSelect == true
        let rec = Self.splitRecommended(o.label)
        return Button {
            if multi {
                if on { drafts[i].options.removeAll { $0 == j } } else { drafts[i].options = (drafts[i].options + [j]).sorted() }
            } else {
                drafts[i] = Draft(options: [j], text: "")
            }
            UISelectionFeedbackGenerator().selectionChanged()
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: on ? (multi ? "checkmark.square.fill" : "largecircle.fill.circle") : (multi ? "square" : "circle"))
                    .foregroundStyle(on ? Color.accentColor : .secondary)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(rec.label).font(.callout.weight(.medium)).foregroundStyle(.primary)
                        if rec.recommended { Text("Recommended").font(.caption2).foregroundStyle(Theme.waiting) }
                    }
                    if let d = o.description, !d.isEmpty { Text(d).font(.caption).foregroundStyle(.secondary) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .frame(minHeight: 44)
            .background(on ? Color.accentColor.opacity(0.12) : Theme.background.opacity(0.5), in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(on ? Color.accentColor : Theme.border))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
    }

    private func run(_ kind: String) {
        guard busy == nil else { return }
        busy = kind
        error = nil
        let answers: [[String: Any]] = drafts.map { d in
            let t = d.text.trimmingCharacters(in: .whitespaces)
            return t.isEmpty ? ["options": d.options] : ["options": d.options, "text": t]
        }
        Task {
            do {
                if kind == "answer" { try await actions.answer(id, answers) } else { try await actions.dismiss() }
                // Stays busy: the card turns into the record once the transcript has the answer.
            } catch {
                self.error = error.localizedDescription
                busy = nil
            }
        }
    }

    /// "Merge (Recommended)" → ("Merge", true).
    static func splitRecommended(_ label: String) -> (label: String, recommended: Bool) {
        if let r = label.range(of: #"\s*\(recommended\)\s*$"#, options: [.regularExpression, .caseInsensitive]) {
            return (String(label[..<r.lowerBound]), true)
        }
        return (label, false)
    }
}

// MARK: Status lines

struct TypingLine: View {
    var status: SessionState
    var waitingFor: String?
    var asking: Bool
    var activity: String?
    @State private var phase = false

    var body: some View {
        switch status {
        case .busy:
            HStack(spacing: 8) {
                HStack(spacing: 3) {
                    ForEach(0..<3, id: \.self) { i in
                        Circle().fill(Theme.busy).frame(width: 5, height: 5)
                            .opacity(phase ? 1 : 0.3)
                            .animation(.easeInOut(duration: 0.6).repeatForever().delay(Double(i) * 0.18), value: phase)
                    }
                }
                Text(activity ?? "Agent is working…").lineLimit(1)
            }
            .font(.caption).foregroundStyle(.secondary)
            .onAppear { phase = true }
        case .waiting:
            Label(waitingText, systemImage: "hand.raised")
                .font(.caption.weight(.medium)).foregroundStyle(Theme.waiting)
        default:
            EmptyView()
        }
    }

    private var waitingText: String {
        if asking { return "Needs you · answer the question above" }
        if let w = waitingFor?.trimmingCharacters(in: .whitespaces), !w.isEmpty { return "Needs you · \(w)" }
        return "Needs you: Claude is waiting for an answer"
    }
}

/// The session reported its work finished (`fleet done`).
struct DoneCard: View {
    var done: Session.Done
    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "checkmark.seal.fill").foregroundStyle(Theme.busy).font(.title3)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text("Done").font(.subheadline.weight(.semibold))
                    if let at = done.at {
                        Text(Date(timeIntervalSince1970: at / 1000), format: .relative(presentation: .named))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                if let note = done.note, !note.isEmpty { Text(note).font(.callout).foregroundStyle(.secondary) }
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(Theme.busy.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.busy.opacity(0.3)))
    }
}

enum ChatFormat {
    /// Same speaker within 2 minutes → one caption for the whole burst (web: sameGroup).
    static func sameGroup(_ a: Message, _ b: Message?) -> Bool {
        guard let b else { return false }
        let ka = a.kind ?? a.role ?? "assistant", kb = b.kind ?? b.role ?? "assistant"
        guard ka == kb, ka != "command", ka != "system", ka != "scheduled", let ta = a.ts, let tb = b.ts, ta > 0, tb > 0 else { return false }
        return abs(tb - ta) <= 120_000
    }

    /// "14:05" today, "Mon 14:05" this week, else "3 Dec 14:05".
    static func clock(_ ts: Double?) -> String {
        guard let ts, ts > 0 else { return "" }
        let d = Date(timeIntervalSince1970: ts / 1000)
        let cal = Calendar.current
        if cal.isDateInToday(d) { return d.formatted(date: .omitted, time: .shortened) }
        if let days = cal.dateComponents([.day], from: d, to: Date()).day, days < 6 {
            return d.formatted(.dateTime.weekday(.abbreviated).hour().minute())
        }
        return d.formatted(.dateTime.day().month(.abbreviated).hour().minute())
    }
}

/// A prompt Fleet typed into a meeting's session (brief, transcript, ask, end): one quiet line
/// instead of the whole text (web: ChatView MeetingPromptRow).
struct MeetingPromptRow: View {
    var prompt: Meetings.Prompt
    var queued = false

    var body: some View {
        Label(Meetings.label(prompt) + (queued ? " · queued" : ""), systemImage: icon)
            .font(.caption)
            .foregroundStyle(prompt.kind == .ask ? Theme.primary : Theme.mutedForeground)
            .lineLimit(2)
            .padding(.horizontal, 10).padding(.vertical, 4)
            .background(Theme.muted, in: Capsule())
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 32)
    }

    private var icon: String {
        switch prompt.kind {
        case .start: prompt.live ? "dot.radiowaves.left.and.right" : "person.2.wave.2"
        case .transcript: "text.quote"
        case .ask: prompt.live ? "hand.raised" : "questionmark.bubble"
        case .end: "stop.circle"
        }
    }
}
