import SwiftUI

/// The Live voice dock that replaces the composer (web: components/session/LiveDock.tsx): the last
/// exchanges, what is being heard, the mic switch with its level, a status line, Answer now, the
/// Speak replies switch and Leave.
struct LiveDock: View {
    @Bindable var live: LiveSession
    var leave: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            exchanges
            if !live.partial.isEmpty {
                Text(live.partial).font(.callout).italic().foregroundStyle(Theme.mutedForeground).lineLimit(3)
            }
            HStack(spacing: 12) {
                micButton
                VStack(alignment: .leading, spacing: 2) {
                    Text(status).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if let e = live.error {
                        Text(e).font(.caption).foregroundStyle(Theme.destructive).lineLimit(2)
                    }
                }
                Spacer(minLength: 0)
                Button { live.speakOn.toggle() } label: {
                    Image(systemName: live.speakOn ? "speaker.wave.2.fill" : "speaker.slash")
                        .font(.footnote).frame(width: 34, height: 34)
                        .foregroundStyle(live.speakOn ? Theme.primary : Theme.mutedForeground)
                        .background(Theme.muted, in: RoundedRectangle(cornerRadius: 9))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Speak replies")
                .accessibilityValue(live.speakOn ? "on" : "off")
            }
            HStack(spacing: 10) {
                Button { live.answerNow() } label: {
                    Text("Answer now").font(.subheadline.weight(.medium)).frame(maxWidth: .infinity).frame(height: 38)
                        .foregroundStyle(Theme.primaryForeground)
                        .background(Theme.primary.opacity(live.isOn ? 1 : 0.4), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .disabled(!live.isOn)
                Button(action: leave) {
                    Text("Leave Live voice").font(.subheadline.weight(.medium)).padding(.horizontal, 12).frame(height: 38)
                        .foregroundStyle(Theme.foreground)
                        .background(Theme.muted, in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(.bar)
        .overlay(alignment: .top) { Rectangle().fill(Theme.border).frame(height: 0.5) }
    }

    private var exchanges: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(live.entries.suffix(16)) { e in
                        entry(e).id(e.id)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: live.entries.isEmpty ? 0 : 180)
            .onChange(of: live.entries) { _, list in
                if let last = list.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
            }
        }
    }

    private func entry(_ e: LiveEntry) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if !e.text.isEmpty {
                (Text(e.role == .you ? "You  " : "Live  ").font(.caption.weight(.semibold))
                    .foregroundStyle(e.role == .you ? Theme.mutedForeground : Theme.primary)
                 + Text(e.text).font(.callout)
                 + Text(e.notRead ? "  (not read)" : "").font(.caption).foregroundStyle(Theme.mutedForeground))
            }
            if let task = e.task {
                Text("→ to the session: \(task)").font(.caption).foregroundStyle(Theme.busy)
            }
        }
    }

    private var micButton: some View {
        Button {
            if live.isOn { live.stop() } else { Task { await live.start() } }
        } label: {
            ZStack {
                Circle().fill(live.isOn ? Theme.destructive.opacity(0.15 + Double(live.level) * 0.5) : Theme.muted)
                Image(systemName: live.isOn ? "mic.fill" : "mic.slash")
                    .font(.title3)
                    .foregroundStyle(live.isOn ? Theme.destructive : Theme.mutedForeground)
            }
            .frame(width: 48, height: 48)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Microphone")
        .accessibilityValue(live.isOn ? "on" : "off")
    }

    private var status: String {
        switch live.state {
        case .off, .error: "Mic off — tap the mic to talk hands-free"
        case .connecting: "Connecting…"
        case .listening: "Listening"
        case .hearing: "Hearing you…"
        case .thinking: "Thinking…"
        case .speaking: "Speaking — talk to interrupt"
        }
    }
}
