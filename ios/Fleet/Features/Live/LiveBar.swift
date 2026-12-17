import SwiftUI

/// Live voice's bar above the composer of its session's chat (§iosliv.bar, web: LiveBar.tsx):
/// `Live`, the elapsed time, the status line (tap it while a reply is read to stop the reading), the
/// mic switch, the chunk slider, the read-aloud switch, Hold/Answer and X.
struct LiveBar: View {
    @Environment(LiveRecorder.self) private var live

    var body: some View {
        @Bindable var live = live
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Circle().fill(live.micOn ? Theme.destructive : Theme.mutedForeground).frame(width: 9, height: 9)
                    .opacity(live.micOn ? 0.5 + Double(min(live.level * 4, 1)) * 0.5 : 1)
                Text("Live").font(.subheadline.weight(.semibold))
                LiveElapsed(startedAt: live.startedAt)
                Button { if live.reading { live.stopReading() } } label: {
                    HStack(spacing: 5) {
                        if live.answering || live.phase != .running { ProgressView().controlSize(.mini) }
                        Text(live.status).lineLimit(1)
                    }
                    .font(.caption).foregroundStyle(Theme.mutedForeground)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)
                .accessibilityHint(live.reading ? "Stops reading the reply" : "")
                Button { if live.micOn { live.pauseMic() } else { live.resumeMic() } } label: {
                    Image(systemName: live.micOn ? "mic.fill" : "mic.slash")
                        .font(.footnote).frame(width: 32, height: 32)
                        .foregroundStyle(live.micOn ? Theme.foreground : Theme.mutedForeground)
                }
                .buttonStyle(.plain)
                .disabled(live.phase != .running)
                .accessibilityLabel(live.micOn ? "Pause the mic" : "Turn the mic on")
                Button { live.speakOn.toggle() } label: {
                    Image(systemName: live.speakOn ? "speaker.wave.2.fill" : "speaker.slash")
                        .font(.footnote).frame(width: 32, height: 32)
                        .foregroundStyle(live.speakOn ? Theme.primary : Theme.mutedForeground)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(live.speakOn ? "Replies are read aloud" : "Replies are not read aloud")
            }
            HStack(spacing: 10) {
                Slider(value: Binding(get: { Double(live.chunkSec) }, set: { live.chunkSec = Int($0) }),
                       in: Double(Live.chunkMin)...Double(Live.chunkMax), step: Double(Live.chunkStep))
                    .accessibilityLabel("Chunk length")
                Text("Chunk: \(live.chunkSec) s").font(.caption).foregroundStyle(Theme.mutedForeground).monospacedDigit()
                LiveHoldAnswer()
                LiveEndButton()
            }
            if let error = live.error {
                Text(error).font(.caption).foregroundStyle(Theme.destructive).lineLimit(2)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(live.held ? Theme.muted : Theme.destructive.opacity(0.06))
        .background(.bar)
        .overlay(alignment: .top) { Rectangle().fill(Theme.border).frame(height: 0.5) }
    }
}

/// The running Live atop the session list (§iosliv.list-row): `Live · <title>`, the elapsed time,
/// Hold/Answer and X; a tap opens its session.
struct LiveRow: View {
    var open: (String) -> Void
    @Environment(AppModel.self) private var app
    @Environment(LiveRecorder.self) private var live

    private var session: Session? {
        guard let m = live.session else { return nil }
        return app.allSessions.first { $0.host == m.host && $0.session_id == m.id }
    }

    var body: some View {
        HStack(spacing: 10) {
            Circle().fill(live.micOn ? Theme.destructive : Theme.mutedForeground).frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 1) {
                Text("Live · \(session?.displayTitle ?? live.title ?? "")").font(.subheadline.weight(.semibold)).lineLimit(1)
                HStack(spacing: 6) {
                    LiveElapsed(startedAt: live.startedAt)
                    Text(live.status).font(.caption2).foregroundStyle(Theme.mutedForeground).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            LiveHoldAnswer()
            LiveEndButton()
        }
        .padding(12)
        .background(Theme.muted, in: RoundedRectangle(cornerRadius: 12))
        .contentShape(Rectangle())
        .onTapGesture { if let s = session { open(s.id) } }
    }
}

private struct LiveElapsed: View {
    var startedAt: Date?
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            Text(startedAt.map { Duration.seconds(max(0, ctx.date.timeIntervalSince($0))).formatted(.time(pattern: .minuteSecond)) } ?? "")
                .font(.caption2).foregroundStyle(Theme.mutedForeground).monospacedDigit()
        }
    }
}

/// Hold while not held and the mic is on; Answer while held or the mic is paused (§live.hold-answer).
private struct LiveHoldAnswer: View {
    @Environment(LiveRecorder.self) private var live

    var body: some View {
        let answer = live.showsAnswer
        Button { Task { if answer { await live.answer() } else { await live.hold() } } } label: {
            Label(answer ? "Answer" : "Hold", systemImage: answer ? "hand.raised" : "pause.circle")
                .font(.subheadline.weight(.semibold))
                .padding(.horizontal, 10).frame(height: 32)
                .foregroundStyle(answer ? Theme.primaryForeground : Theme.foreground)
                .background(answer ? Theme.primary : Theme.muted, in: RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .disabled(live.phase != .running)
        .accessibilityHint(answer ? "Send what you said and get the answer now" : "Keep talking; nothing is sent until Answer")
    }
}

private struct LiveEndButton: View {
    @Environment(LiveRecorder.self) private var live

    var body: some View {
        Button { Task { await live.end() } } label: {
            Image(systemName: "xmark").font(.footnote.weight(.semibold))
                .frame(width: 32, height: 32)
                .foregroundStyle(Theme.destructive)
                .background(Theme.destructive.opacity(0.12), in: RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("End Live voice")
    }
}
