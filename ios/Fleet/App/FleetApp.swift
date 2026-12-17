import SwiftUI

@main
struct FleetApp: App {
    @State private var model = AppModel()
    @State private var recorder = VoiceRecorder()
    @State private var speaker = Speaker()
    @State private var meeting = MeetingRecorder()
    @State private var live = LiveRecorder()
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("appearance") private var appearance: Appearance = .dark

    init() {
        // Before launch ends, so a tap on a notification that launched the app is delivered.
        VoiceNotifier.shared.install()
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if model.isConfigured {
                    SessionListView()
                } else {
                    SetupView()
                }
            }
            .overlay(alignment: .bottom) {
                if let t = model.toast {
                    ToastView(toast: t).padding(.bottom, 90)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                        .onTapGesture { model.toast = nil }
                }
            }
            .animation(.snappy, value: model.toast)
            .overlay(alignment: .top) {
                if model.isConfigured { VoiceBanner() }
            }
            .tint(Theme.primary)
            .preferredColorScheme(appearance.scheme)
            .environment(model)
            .environment(recorder)
            .environment(speaker)
            .environment(meeting)
            .environment(live)
            .onChange(of: scenePhase, initial: true) { _, phase in
                switch phase {
                case .active: model.becameActive()
                case .background: model.enteredBackground()
                default: break // inactive (app switcher, a system sheet): keep going
                }
            }
            .task {
                meeting.clientSource = { [model] in model.client }
                live.clientSource = { [model] in model.client }
                live.speaker = speaker
                // A tapped voice notification: open the session, which reads what came since.
                VoiceNotifier.shared.open = { [model] key, seen in
                    if model.voice.seenAt(key) == nil { model.voice.setSeen(key, seen) }
                    model.openRequest = key
                }
            }
            .onChange(of: model.isConfigured) { _, ok in if ok { model.startPolling() } }
        }
    }
}
