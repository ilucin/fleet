import SwiftUI

/// The meeting's bar above the composer of its session's chat (web: components/MeetingBar.tsx).
/// Recording: elapsed time, level, Ask and End. Ask pauses the meeting, takes the question by voice
/// (or typed), sends it with the transcript so far, waits for the session's answer, reads it aloud
/// when the switch is on, then the meeting records again. Back to meeting ends the Ask at any step.
/// Answer asks the session to answer what was just said, without a question: the meeting goes on
/// and pauses only while the answer is read. Pause holds the recording until Resume.
struct MeetingBar: View {
    var messages: [Message]
    var status: SessionState
    @Environment(AppModel.self) private var app
    @Environment(MeetingRecorder.self) private var meeting
    @Environment(VoiceRecorder.self) private var voice
    @Environment(Speaker.self) private var speaker
    @AppStorage("fleet.meeting.speak") private var speak = true

    enum Step: Equatable { case none, question, typing, sending, waiting, reading }
    @State private var step: Step = .none
    @State private var segment = 0
    @State private var asksBefore = 0
    @State private var typed = ""
    /// Answer (the meeting goes on) rather than Ask.
    @State private var answering = false
    /// The meeting was paused (Pause) before the Ask, so it stays paused afterwards.
    @State private var held = false
    @State private var error: String?
    @FocusState private var typingFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if step == .none { askButtons } else { askPanel }
            if let error { Text(error).font(.caption).foregroundStyle(Theme.destructive) }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(.bar)
        .overlay(alignment: .top) { Rectangle().fill(Theme.border).frame(height: 0.5) }
        .onChange(of: answerKey) { _, _ in checkAnswer() }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 10) {
            Circle().fill(meeting.paused ? Theme.waiting : Theme.destructive).frame(width: 9, height: 9)
                .opacity(meeting.paused ? 1 : 0.5 + Double(min(meeting.level * 4, 1)) * 0.5)
            VStack(alignment: .leading, spacing: 1) {
                Text(meeting.paused ? "Meeting paused" : "Meeting").font(.subheadline.weight(.semibold))
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    Text(subtitle(ctx.date)).font(.caption2).foregroundStyle(Theme.mutedForeground).monospacedDigit().lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            Button { speak.toggle() } label: {
                Image(systemName: speak ? "speaker.wave.2.fill" : "speaker.slash")
                    .font(.footnote).frame(width: 32, height: 32)
                    .foregroundStyle(speak ? Theme.primary : Theme.mutedForeground)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(speak ? "Answers are read aloud" : "Answers are not read aloud")
            if step == .none {
                Button { if meeting.paused { meeting.resume() } else { _ = meeting.pause() } } label: {
                    Image(systemName: meeting.paused ? "play.fill" : "pause.fill")
                        .font(.footnote).frame(width: 34, height: 34)
                        .foregroundStyle(Theme.foreground)
                        .background(Theme.muted, in: RoundedRectangle(cornerRadius: 9))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(meeting.paused ? "Resume recording" : "Pause recording")
            }
            Button { Task { await end() } } label: {
                Text("End").font(.subheadline.weight(.medium))
                    .padding(.horizontal, 12).frame(height: 34)
                    .foregroundStyle(Theme.destructive)
                    .background(Theme.destructive.opacity(0.12), in: RoundedRectangle(cornerRadius: 9))
            }
            .buttonStyle(.plain)
        }
    }

    private func subtitle(_ now: Date) -> String {
        let t = meeting.startedAt.map { Duration.seconds(now.timeIntervalSince($0)).formatted(.time(pattern: .hourMinuteSecond)) } ?? ""
        let up = meeting.pending > 1 ? " · uploading \(meeting.pending)" : ""
        let err = meeting.uploadError.map { " · upload failed: \($0)" } ?? ""
        return t + up + err
    }

    // MARK: Ask

    private var askButtons: some View {
        HStack(spacing: 8) {
            Button { Task { await startAsk() } } label: {
                Label("Ask", systemImage: "questionmark.bubble").font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 36)
                    .foregroundStyle(Theme.primaryForeground)
                    .background(Theme.primary, in: RoundedRectangle(cornerRadius: 9))
            }
            .buttonStyle(.plain)
            Button { Task { await answerNow() } } label: {
                Label("Answer", systemImage: "hand.raised").font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 36)
                    .foregroundStyle(Theme.foreground)
                    .background(Theme.muted, in: RoundedRectangle(cornerRadius: 9))
            }
            .buttonStyle(.plain)
            .accessibilityHint("Fleet answers what was just said; the meeting goes on")
        }
    }

    @ViewBuilder private var askPanel: some View {
        switch step {
        case .question:
            HStack(spacing: 10) {
                Image(systemName: "mic.fill").foregroundStyle(Theme.destructive)
                Text(voice.phase == .transcribing ? "Transcribing…" : "Ask your question…").font(.callout)
                Spacer(minLength: 0)
                Button("Type") { Task { await typeInstead() } }.font(.subheadline)
                Button("Send") { Task { await sendVoice() } }
                    .buttonStyle(.borderedProminent).font(.subheadline.weight(.semibold))
                    .disabled(voice.phase != .recording)
            }
            backButton
        case .typing:
            HStack(spacing: 8) {
                TextField("Your question", text: $typed, axis: .vertical)
                    .lineLimit(1...4).textFieldStyle(.roundedBorder).focused($typingFocused)
                    .onSubmit { Task { await send(typed) } }
                Button("Send") { Task { await send(typed) } }
                    .buttonStyle(.borderedProminent).font(.subheadline.weight(.semibold))
                    .disabled(typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            backButton
        case .sending, .waiting:
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(answering ? "Fleet is answering…" : step == .sending ? "Sending…" : "Waiting for the answer…").font(.callout).foregroundStyle(Theme.mutedForeground)
            }
            backButton
        case .reading:
            HStack(spacing: 8) {
                Image(systemName: "speaker.wave.2.fill").foregroundStyle(Theme.primary)
                Text("Reading the answer…").font(.callout).foregroundStyle(Theme.mutedForeground)
            }
            backButton
        case .none:
            EmptyView()
        }
    }

    private var backButton: some View {
        Button { backToMeeting() } label: {
            Label(answering && step != .reading ? "Never mind" : "Back to meeting", systemImage: "arrow.uturn.backward").font(.subheadline)
        }
    }

    private func startAsk() async {
        error = nil
        held = meeting.paused
        answering = false
        guard let seg = held ? meeting.cut() : meeting.pause() else { return }
        segment = seg
        speaker.stop()
        step = .question
        await voice.start()
        if case .failed(let m) = voice.phase { error = m; voice.finish(); step = .typing; typingFocused = true }
    }

    private func typeInstead() async {
        voice.cancel()
        step = .typing
        typingFocused = true
    }

    private func sendVoice() async {
        guard let take = await voice.stop() else { voice.finish(); error = "Nothing heard — say it again or type it."; step = .typing; return }
        guard let c = app.client else { voice.finish(error: "No server"); return }
        do {
            let r = try await c.transcribe(audio: take.data, mime: VoiceRecorder.mime, hint: "", ms: take.ms)
            voice.finish()
            await send(r.text)
        } catch {
            voice.finish()
            self.error = error.localizedDescription
            step = .typing
        }
    }

    /// Answer: the session answers what was just said; the meeting goes on.
    private func answerNow() async {
        error = nil
        held = meeting.paused
        guard let seg = meeting.cut() else { return }
        segment = seg
        answering = true
        speaker.stop()
        step = .typing
        await send("")
    }

    private func send(_ text: String) async {
        let q = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard answering || !q.isEmpty, step == .question || step == .typing else { return }
        typingFocused = false
        step = .sending
        asksBefore = meeting.recId.map { Meetings.askCount($0, messages) } ?? 0
        do {
            try await meeting.ask(segment: segment, question: q)
            typed = ""
            step = .waiting
            checkAnswer()
        } catch {
            self.error = error.localizedDescription
            if answering { return backToMeeting() }
            typed = q
            step = .typing
        }
    }

    /// Changes whenever the chat or its status does, so the answer is looked for again.
    private var answerKey: String { "\(messages.count)|\(messages.last?.text.count ?? 0)|\(status.rawValue)" }

    private func checkAnswer() {
        guard step == .waiting, let rec = meeting.recId,
              let answer = Meetings.askAnswer(rec, messages, idle: status == .idle, before: asksBefore) else { return }
        guard speak, let c = app.client else { return backToMeeting() }
        // Answer: the meeting went on; it pauses while the answer is read, so the speaker is not transcribed.
        if answering && !held { _ = meeting.pause() }
        step = .reading
        Task {
            _ = await speaker.read(answer, client: c)
            if step == .reading { backToMeeting() }
        }
    }

    /// Back to the meeting: recording again unless Pause held it before.
    private func backToMeeting() {
        if voice.phase == .recording { voice.cancel() }
        speaker.stop()
        typingFocused = false
        step = .none
        answering = false
        if !held { meeting.resume() }
        held = false
    }

    private func end() async {
        if voice.phase == .recording { voice.cancel() }
        speaker.stop()
        step = .none
        await meeting.stop()
        app.show("Meeting ended", "The session writes the summary; the memo is saved under Meetings on the web.")
    }
}

/// The meeting being recorded, atop the session list: its session opens on a tap; End stops it.
struct MeetingRow: View {
    var open: (String) -> Void
    @Environment(AppModel.self) private var app
    @Environment(MeetingRecorder.self) private var meeting

    private var session: Session? {
        guard let m = meeting.meeting else { return nil }
        return app.allSessions.first { $0.host == m.host && $0.session_id == m.id }
    }

    var body: some View {
        HStack(spacing: 10) {
            Circle().fill(meeting.paused ? Theme.waiting : Theme.destructive).frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 1) {
                Text(meeting.meeting == nil ? "Recording — no session yet" : "Meeting · \(session?.displayTitle ?? meeting.meeting!.host)")
                    .font(.subheadline.weight(.semibold)).lineLimit(1)
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    Text(meeting.startedAt.map { Duration.seconds(ctx.date.timeIntervalSince($0)).formatted(.time(pattern: .hourMinuteSecond)) } ?? "")
                        .font(.caption2).foregroundStyle(Theme.mutedForeground).monospacedDigit()
                }
            }
            Spacer(minLength: 0)
            Button("End") { Task { await meeting.stop() } }
                .font(.subheadline.weight(.medium)).foregroundStyle(Theme.destructive)
        }
        .padding(12)
        .background(Theme.muted, in: RoundedRectangle(cornerRadius: 12))
        .contentShape(Rectangle())
        .onTapGesture { if let s = session { open(s.id) } }
    }
}
