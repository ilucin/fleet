import SwiftUI

/// Voice mode across sessions (web: components/VoiceNotice.tsx): when another session in voice mode
/// replies while the user is elsewhere in the app, nothing is read; this banner offers it instead,
/// at the top of every screen, at most three. Tapping one opens the session, which reads its waiting
/// replies in order. It never marks the session read: opening it does, as any open does.
struct VoiceBanner: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let waiting = app.voice.waiting(app.allSessions)
        VStack(spacing: 6) {
            ForEach(waiting.prefix(3), id: \.id) { s in row(s) }
        }
        .padding(.horizontal, 12)
        .padding(.top, 52)
        .animation(.snappy, value: waiting.map(\.id))
    }

    private func row(_ s: Session) -> some View {
        HStack(spacing: 4) {
            Button { app.openRequest = s.id } label: {
                HStack(spacing: 8) {
                    Image(systemName: "waveform")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.primaryForeground)
                        .frame(width: 28, height: 28)
                        .background(Theme.primary, in: Circle())
                    (Text(s.displayTitle).fontWeight(.semibold) + Text(" replied — tap to listen"))
                        .font(.subheadline)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .padding(.vertical, 4).padding(.leading, 4).padding(.trailing, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(s.displayTitle) replied — tap to listen")
            Button { app.voice.dismiss(s) } label: {
                Image(systemName: "xmark").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss (its replies are not read)")
        }
        .padding(2)
        .background(.regularMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.primary.opacity(0.4)))
        .shadow(color: .black.opacity(0.25), radius: 8, y: 3)
        .transition(.move(edge: .top).combined(with: .opacity))
    }
}
