import SwiftUI

/// Live voice's bar above the composer of its session's chat (§iosliv.bar, web: LiveBar.tsx): one row
/// of `Live`, the elapsed time and the status line (tap it while a reply is read to stop the reading),
/// then the mic switch, the settings button (chunk slider and read-aloud switch in a popover), Hold,
/// Send now and X. The controls keep their size; the status line truncates.
struct LiveBar: View {
    @Environment(LiveRecorder.self) private var live

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(live.micOn ? Theme.destructive : Theme.mutedForeground).frame(width: 9, height: 9)
                    .opacity(live.micOn ? 0.5 + Double(min(live.level * 4, 1)) * 0.5 : 1)
                Button { if live.reading { live.stopReading() } } label: {
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 6) {
                            Text("Live").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.foreground)
                            LiveElapsed(startedAt: live.startedAt)
                        }
                        HStack(spacing: 4) {
                            if live.answering || live.phase != .running { ProgressView().controlSize(.mini) }
                            Text(live.status).lineLimit(1)
                        }
                        .font(.caption).foregroundStyle(Theme.mutedForeground)
                    }
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(live.reading ? "Stops reading the reply" : "")
                HStack(spacing: 6) {
                    Button { if live.micOn { live.pauseMic() } else { live.resumeMic() } } label: {
                        Image(systemName: live.micOn ? "mic.fill" : "mic.slash")
                            .font(.footnote).frame(width: 30, height: 32)
                            .foregroundStyle(live.micOn ? Theme.foreground : Theme.mutedForeground)
                    }
                    .buttonStyle(.plain)
                    .disabled(live.phase != .running)
                    .accessibilityLabel(live.micOn ? "Pause the mic" : "Turn the mic on")
                    LiveSettingsButton()
                    LiveHold()
                    LiveSendNow()
                    LiveEndButton()
                }
                .fixedSize()
                .layoutPriority(1)
            }
            if let error = live.error {
                Text(error).font(.caption).foregroundStyle(Theme.destructive).lineLimit(2)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(live.held ? Theme.muted : Theme.destructive.opacity(0.06))
        .background(.bar)
        .overlay(alignment: .top) { Rectangle().fill(Theme.border).frame(height: 0.5) }
    }
}

/// The bar's settings (§iosliv.bar): the chunk slider (`Chunk: <n> s`) and the read-aloud switch, in a popover.
private struct LiveSettingsButton: View {
    @Environment(LiveRecorder.self) private var live
    @State private var open = false

    var body: some View {
        Button { open = true } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.footnote).frame(width: 30, height: 32)
                .foregroundStyle(Theme.foreground)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Live settings")
        .popover(isPresented: $open) {
            @Bindable var live = live
            VStack(alignment: .leading, spacing: 12) {
                Text("Chunk: \(live.chunkSec) s").font(.subheadline).monospacedDigit()
                Slider(value: Binding(get: { Double(live.chunkSec) }, set: { live.chunkSec = Int($0) }),
                       in: Double(Live.chunkMin)...Double(Live.chunkMax), step: Double(Live.chunkStep))
                    .accessibilityLabel("Chunk length")
                Text("How much speech is gathered before it is sent: shorter answers sooner, longer interrupts less.")
                    .font(.caption).foregroundStyle(Theme.mutedForeground).fixedSize(horizontal: false, vertical: true)
                Divider()
                Toggle("Read replies aloud", isOn: $live.speakOn).font(.subheadline)
            }
            .padding(16)
            .frame(width: 280)
            .presentationCompactAdaptation(.popover)
        }
    }
}

/// The running Live atop the session list (§iosliv.list-row): `Live · <title>`, the elapsed time,
/// Hold, Send now and X; a tap opens its session.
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
            LiveHold()
            LiveSendNow()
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

/// Hold (§live.hold-answer): the server gathers what is said and sends nothing until Send now.
/// Shown pressed while held; a held Live is let go only by Send now.
private struct LiveHold: View {
    @Environment(LiveRecorder.self) private var live

    var body: some View {
        Button { Task { await live.hold() } } label: {
            Image(systemName: live.held ? "pause.circle.fill" : "pause.circle")
                .font(.footnote.weight(.semibold)).frame(width: 32, height: 32)
                .foregroundStyle(live.held ? Theme.primary : Theme.foreground)
                .background(Theme.muted, in: RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .disabled(live.phase != .running || live.held)
        .accessibilityLabel(live.held ? "Holding" : "Hold")
        .accessibilityHint("Keep talking; nothing is sent until Send now")
    }
}

/// Send now (§live.hold-answer): always there while Live runs; cuts the segment and asks for an answer now.
private struct LiveSendNow: View {
    @Environment(LiveRecorder.self) private var live

    var body: some View {
        Button { Task { await live.answer() } } label: {
            Text("Send now")
                .font(.subheadline.weight(.semibold)).lineLimit(1)
                .padding(.horizontal, 10).frame(height: 32)
                .foregroundStyle(Theme.primaryForeground)
                .background(Theme.primary, in: RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .fixedSize()
        .disabled(live.phase != .running || !live.maySend)
        .accessibilityHint(live.maySend ? "Send what you said and get the answer now" : "Fleet is answering: say more to send again")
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
