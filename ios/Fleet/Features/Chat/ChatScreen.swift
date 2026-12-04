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
    @State private var countdown: Countdown?
    @FocusState private var composerFocused: Bool

    struct Countdown: Equatable { var text: String; var id = UUID() }

    init(sessionID: String) {
        self.sessionID = sessionID
        _chat = State(initialValue: ChatModel(sessionID: sessionID))
    }

    private var session: Session? { app.session(id: sessionID) }

    var body: some View {
        VStack(spacing: 0) {
            messages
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
                Button { showDetails = true } label: { Image(systemName: "info.circle") }
            }
        }
        .sheet(isPresented: $showDetails) {
            if let session { SessionDetailsView(session: session) }
        }
        .onAppear {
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
        .onChange(of: chat.voiceMode, initial: true) { _, on in UIApplication.shared.isIdleTimerDisabled = on }
    }

    private var statusLine: String {
        guard let s = session else { return chat.status.label }
        if chat.status == .waiting, let w = s.waiting_for, !w.isEmpty { return "needs you · \(w)" }
        return "\(chat.status.label) · \(s.host)"
    }

    // MARK: Messages

    private var messages: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if chat.truncated {
                    Button("Load older") {
                        chat.limit = chat.limit < 200 ? 200 : 500
                        Task { if let c = app.client, let s = session { await chat.load(c, s) } }
                    }
                    .font(.footnote).frame(maxWidth: .infinity)
                }
                let list = chat.messages.filter { !(($0.text.isEmpty) && $0.kind != "question") }
                ForEach(Array(list.enumerated()), id: \.offset) { i, m in
                    if m.kind == "question" {
                        QuestionCard(message: m, answerable: isPendingQuestion(m, in: list),
                                     submit: { await answer(m, $0) },
                                     dismiss: { await pressEscape() })
                    } else {
                        MessageView(message: m, showTime: showsTime(list, i),
                                    speak: m.isFinalAssistant ? { if let c = app.client { speaker.speak(m.text, client: c) } } : nil)
                    }
                }
                ForEach(chat.queue, id: \.self) { q in UserBubble(text: q.text, queued: true, date: nil) }
                ForEach(chat.pending) { p in UserBubble(text: p.text, queued: false, date: nil, pending: true) }
                if chat.status == .busy { TypingLine(text: activity ?? "Working…") }
                if let err = chat.error { Label(err, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red) }
                if !chat.loaded && chat.error == nil { ProgressView().frame(maxWidth: .infinity) }
                Color.clear.frame(height: 1).id("bottom")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
    }

    private var activity: String? {
        session?.background?.agents?.compactMap(\.activity).first
    }

    private func showsTime(_ list: [Message], _ i: Int) -> Bool {
        guard i + 1 < list.count else { return true }
        let a = list[i], b = list[i + 1]
        guard a.kind == b.kind, let t1 = a.ts, let t2 = b.ts else { return true }
        return t2 - t1 > 120_000
    }

    private func isPendingQuestion(_ m: Message, in list: [Message]) -> Bool {
        chat.status == .waiting && m.answers == nil && m.declined != true
            && list.last(where: { $0.kind == "question" }) == m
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

    private func answer(_ m: Message, _ answers: [[String: Any]]) async {
        guard let c = app.client, let s = session, let id = m.id else { return }
        do {
            try await c.answer(s, toolUseId: id, answers: answers)
            try? await Task.sleep(for: .milliseconds(800))
            await chat.load(c, s)
        } catch { sendError = error.localizedDescription }
    }

    private func pressEscape() async {
        guard let c = app.client, let s = session else { return }
        try? await c.key(s, "Escape")
        await chat.load(c, s)
    }
}

struct TypingLine: View {
    var text: String
    var body: some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text(text).font(.caption).foregroundStyle(.secondary).lineLimit(1)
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
