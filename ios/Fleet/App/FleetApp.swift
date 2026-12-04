import SwiftUI

@main
struct FleetApp: App {
    @State private var model = AppModel()
    @State private var recorder = VoiceRecorder()
    @State private var speaker = Speaker()
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("appearance") private var appearance: Appearance = .dark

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
            .tint(Theme.primary)
            .preferredColorScheme(appearance.scheme)
            .environment(model)
            .environment(recorder)
            .environment(speaker)
            .onChange(of: scenePhase, initial: true) { _, phase in
                if phase == .active, model.isConfigured { model.startPolling() } else if phase != .active { model.stopPolling() }
            }
            .onChange(of: model.isConfigured) { _, ok in if ok { model.startPolling() } }
        }
    }
}
