import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct ChatScreen: View {
    let sessionID: String
    @Environment(AppModel.self) private var app
    @Environment(VoiceRecorder.self) private var recorder
    @Environment(Speaker.self) private var speaker
    @State private var chat: ChatModel
    @State private var draft = ""
    @State private var sendError: String?
    @State private var showDetails = false
    @State private var newPrefill: SpawnPrefill?
    @State private var countdown: Countdown?
    @State private var fileLinks = FileLinks()
    @State private var preview: FileStat?
    @State private var atBottom = true
    @AppStorage("chat.hideNotes") private var hideNotes = false
    @FocusState private var composerFocused: Bool
    @Environment(\.dismiss) private var dismissChat

    struct Countdown: Equatable { var text: String; var id = UUID() }

    init(sessionID: String) {
        self.sessionID = sessionID
        _chat = State(initialValue: ChatModel(sessionID: sessionID))
    }

    private var session: Session? { app.session(id: sessionID) }

    var body: some View {
        VStack(spacing: 0) {
            messages.background(Theme.background)
            if let countdown { CountdownBar(countdown: countdown, send: { sendVoice(countdown.text) }, cancel: cancelCountdown) }
            Composer(draft: $draft, focused: $composerFocused, session: session,
                     voiceMode: chat.voiceMode, error: $sendError,
                     onSend: { Task { await sendDraft() } },
                     onTranscript: handleTranscript)
        }
        .navigationTitle(session?.displayTitle ?? "Session")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(session?.displayTitle ?? "Session").font(.subheadline.weight(.semibold)).lineLimit(1)
                    HStack(spacing: 4) {
                        StatusDot(state: chat.status)
                        Text(statusLine).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { toggleVoiceMode() } label: {
                    Image(systemName: chat.voiceMode ? "waveform.circle.fill" : "waveform.circle")
                }
                .accessibilityLabel("Voice mode")
                Button { showDetails = true } label: { Image(systemName: "ellipsis.circle") }
                    .accessibilityLabel("Session details")
            }
        }
        .sheet(isPresented: $showDetails) {
            SessionDetailsView(sessionID: sessionID, onLeave: { dismissChat() }, onNewFromHere: { p in
                // After the drawer is gone (one sheet at a time).
                Task { try? await Task.sleep(for: .milliseconds(450)); newPrefill = p }
            })
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .presentationBackground(Theme.background)
                .presentationCornerRadius(24)
        }
        .sheet(item: $newPrefill) { p in NewSessionView(prefill: p).newSessionSheet() }
        .task {
            // Debug/screenshot hook: `-openDetails YES` with `-openSession`.
            if UserDefaults.standard.bool(forKey: "openDetails") { showDetails = true }
        }
        .sheet(item: $preview) { f in
            if let session { FilePreview(root: f, session: session).environment(fileLinks) }
        }
        .environment(fileLinks)
        .environment(\.openURL, OpenURLAction { url in
            guard let raw = FileURL.raw(url) else { return .systemAction }
            if let f = fileLinks.file(raw) { preview = f }
            return .handled
        })
        .onChange(of: chat.messages) { _, list in requestFileStats(list) }
        .onChange(of: chat.queue) { _, q in fileLinks.request(q.flatMap { Paths.textCandidates($0.text) }) }
        .onAppear {
            fileLinks.client = { [app, sessionID] in
                guard let c = app.client, let s = app.session(id: sessionID) else { return nil }
                return (c, s)
            }
            recorder.prewarm()
            chat.start(app: app) { reply in
                guard let c = app.client, recorder.phase != .recording else { return }
                speaker.speak(reply.text, client: c)
            }
        }
        .onDisappear {
            chat.stop()
            speaker.stop()
            UIApplication.shared.isIdleTimerDisabled = false
        }
        // §life.read-on-open: opened while unread, and again whenever a reply lands while it stays open.
        .onChange(of: readKey, initial: true) { _, _ in if let s = session { app.markReadIfUnread(s) } }
        .onChange(of: chat.voiceMode, initial: true) { _, on in UIApplication.shared.isIdleTimerDisabled = on }
    }

    private var readKey: String {
        guard let s = session else { return "" }
        return "\(s.replied_at ?? 0)|\(s.unread == true)|\(s.read_at ?? 0)"
    }

    private var statusLine: String {
        guard let s = session else { return chat.status.label }
        if chat.status == .waiting, let w = s.waiting_for, !w.isEmpty { return "needs you · \(w)" }
        return "\(chat.status.label) · \(s.host)"
    }

    // MARK: Messages

    private var visible: [Message] {
        chat.messages.filter { m in
            if hideNotes && m.kind == "assistant" && m.final == false { return false }
            return !(m.text.isEmpty && m.kind != "question" && m.kind != "command")
        }
    }

    /// Only the prompt Claude waits on right now takes answers (web: pendingQuestion).
    private var pendingQuestion: Message? {
        guard chat.status == .waiting, let q = chat.messages.last(where: { $0.kind == "question" }),
              q.answers == nil, q.declined != true else { return nil }
        return q
    }

    private var questionActions: QuestionActions {
        QuestionActions(
            answer: { id, answers in
                guard let c = app.client, let s = session else { return }
                try await c.answer(s, toolUseId: id, answers: answers)
                try? await Task.sleep(for: .milliseconds(800))
                await chat.load(c, s)
            },
            dismiss: {
                guard let c = app.client, let s = session else { return }
                try await c.key(s, "Escape")
                try? await Task.sleep(for: .milliseconds(500))
                await chat.load(c, s)
            })
    }

    private var messages: some View {
        let list = visible
        let asking = pendingQuestion
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if chat.truncated {
                        Button {
                            chat.limit = chat.limit < 200 ? 200 : 500
                            Task { if let c = app.client, let s = session { await chat.load(c, s) } }
                        } label: { Label("Load older", systemImage: "chevron.up.2") }
                            .buttonStyle(.bordered).font(.footnote).frame(maxWidth: .infinity)
                    }
                    if chat.loaded && list.isEmpty {
                        ContentUnavailableView(chat.messages.isEmpty ? "No messages yet" : "Only progress notes here",
                                               systemImage: "bubble.left.and.bubble.right")
                    }
                    ForEach(Array(list.enumerated()), id: \.offset) { i, m in
                        MessageView(message: m,
                                    caption: ChatFormat.sameGroup(m, i + 1 < list.count ? list[i + 1] : nil) ? "" : ChatFormat.clock(m.ts),
                                    actions: m == asking ? questionActions : nil,
                                    speak: m.isFinalAssistant ? { if let c = app.client { speaker.speak(m.text, client: c) } } : nil)
                    }
                    ForEach(chat.queue, id: \.self) { q in UserBubble(text: q.text, queued: true, caption: "") }
                    ForEach(chat.pending) { p in UserBubble(text: p.text, queued: false, caption: "", pending: true) }
                    if chat.loaded {
                        TypingLine(status: chat.status, waitingFor: session?.waiting_for, asking: asking != nil, activity: activity)
                    }
                    if chat.loaded, chat.status == .idle, let done = session?.done { DoneCard(done: done) }
                    if let err = chat.error { Label(err, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Theme.destructive) }
                    if !chat.loaded && chat.error == nil { ProgressView("Loading conversation…").frame(maxWidth: .infinity).padding(.top, 40) }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: Bool.self) { g in
                g.visibleRect.maxY >= g.contentSize.height - 80
            } action: { _, near in atBottom = near }
            .onChange(of: chat.messages.count + chat.pending.count) { _, _ in
                if atBottom { withAnimation { proxy.scrollTo("bottom", anchor: .bottom) } }
            }
            .overlay(alignment: .bottomTrailing) {
                if !atBottom {
                    Button { withAnimation { proxy.scrollTo("bottom", anchor: .bottom) } } label: {
                        Image(systemName: "arrow.down").font(.callout.weight(.semibold))
                            .padding(10).background(.regularMaterial, in: Circle())
                            .shadow(radius: 2)
                    }
                    .padding(14)
                    .accessibilityLabel("Latest")
                }
            }
        }
    }

    /// Ask the host which paths in the chat exist (batched, cached): Claude's markdown, and the
    /// plain text of prompts and command arguments.
    private func requestFileStats(_ list: [Message]) {
        var out: [String] = []
        for m in list {
            switch m.kind {
            case "assistant": out += Paths.markdownCandidates(m.text)
            case "user": out += Paths.textCandidates(m.text)
            case "command" where m.name != "!": out += Paths.textCandidates(m.args ?? "")
            default: break
            }
        }
        if !out.isEmpty { fileLinks.request(Array(Set(out))) }
    }

    private var activity: String? {
        session?.background?.agents?.compactMap(\.activity).first
    }

    // MARK: Actions

    private func sendDraft() async {
        let text = chat.voiceMode ? ChatModel.tagVoice(draft) : draft
        guard let c = app.client, let s = session, !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let saved = draft
        draft = ""
        do { try await chat.send(text, client: c, session: s) } catch {
            draft = saved
            sendError = error.localizedDescription
        }
    }

    private func handleTranscript(_ text: String) {
        speaker.stop()
        if chat.voiceMode {
            countdown = Countdown(text: text)
        } else {
            draft = draft.isEmpty ? text : draft.trimmingCharacters(in: .whitespaces) + " " + text
            composerFocused = true
        }
    }

    private func sendVoice(_ text: String) {
        countdown = nil
        guard let c = app.client, let s = session else { return }
        Task {
            do {
                try await chat.send(ChatModel.tagVoice(text), client: c, session: s)
                c.voiceLog("delivered", ["chars": text.count])
            } catch {
                draft = text
                sendError = error.localizedDescription
                c.voiceLog("deliver-failed", ["reason": error.localizedDescription])
            }
        }
    }

    private func cancelCountdown() {
        if let t = countdown?.text { draft = t; composerFocused = true }
        countdown = nil
    }

    private func toggleVoiceMode() {
        chat.voiceMode.toggle()
        if chat.voiceMode {
            chat.markSpokenUpToNow()
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            if let c = app.client, let s = session {
                Task { try? await chat.send(ChatModel.voiceBrief, client: c, session: s) }
            }
        } else {
            speaker.stop()
        }
    }

}

/// Voice mode: the transcript goes out after a short countdown unless cancelled (then it is
/// left in the composer to edit).
struct CountdownBar: View {
    var countdown: ChatScreen.Countdown
    var send: () -> Void
    var cancel: () -> Void
    @State private var progress: CGFloat = 0
    private let seconds = 3.0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(countdown.text).font(.callout).lineLimit(4)
            HStack {
                Button("Edit", action: cancel)
                Spacer()
                Button("Send now", action: send).buttonStyle(.borderedProminent)
            }
            GeometryReader { g in
                Capsule().fill(Color.accentColor).frame(width: g.size.width * progress, height: 3)
            }
            .frame(height: 3)
        }
        .padding(12)
        .background(.bar)
        .task(id: countdown.id) {
            progress = 0
            withAnimation(.linear(duration: seconds)) { progress = 1 }
            try? await Task.sleep(for: .seconds(seconds))
            if !Task.isCancelled { send() }
        }
    }
}
