import SwiftUI

/// First run: connect to a Fleet server.
struct SetupView: View {
    var body: some View {
        NavigationStack {
            ServerForm().navigationTitle("Fleet")
        }
    }
}

/// Settings (gear on the list): the list's Private / Shared scope on top, then Appearance and
/// Server, each on its own page.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @AppStorage("appearance") private var appearance: Appearance = .dark
    @AppStorage("list.scope") private var scope: HostScope = .private

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Sessions from", selection: $scope) {
                        ForEach(HostScope.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                } header: {
                    Text("Sessions from")
                } footer: {
                    Text("Private: your own machines. Shared: the shared sheds, with others' sessions too.")
                }
                NavigationLink {
                    AppearanceView()
                } label: {
                    LabeledContent { Text(appearance.label) } label: {
                        Label("Appearance", systemImage: "circle.lefthalf.filled")
                    }
                }
                NavigationLink {
                    ServerForm(isSettings: true, onDone: { dismiss() })
                        .navigationTitle("Server")
                        .navigationBarTitleDisplayMode(.inline)
                } label: {
                    LabeledContent { Text(model.serverURL?.host() ?? "—").lineLimit(1) } label: {
                        Label("Server", systemImage: "server.rack")
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.background)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }
    }
}

struct AppearanceView: View {
    @AppStorage("appearance") private var appearance: Appearance = .dark

    var body: some View {
        Form {
            Section {
                ForEach(Appearance.allCases) { a in
                    Button {
                        appearance = a
                    } label: {
                        HStack {
                            Label(a.label, systemImage: a.icon).foregroundStyle(Theme.foreground)
                            Spacer()
                            if appearance == a { Image(systemName: "checkmark").foregroundStyle(Theme.primary).fontWeight(.semibold) }
                        }
                    }
                }
            } footer: {
                Text("System follows the phone's light / dark setting.")
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Which Fleet web server to talk to. Over the tailnet that is usually
/// `http://<host>:7777` or the host's `https://….ts.net` name; the token only when the
/// server has `web.auth` on.
struct ServerForm: View {
    @Environment(AppModel.self) private var model
    var isSettings = false
    var onDone: () -> Void = {}

    @State private var urlText = ""
    @State private var token = ""
    @State private var checking = false
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                TextField("http://workstation:7777", text: $urlText)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("Token (only with web.auth)", text: $token)
                    .textInputAutocapitalization(.never)
            } header: {
                Text("Fleet server")
            } footer: {
                Text("The web server of any machine in your fleet; it reaches the others for you.")
            }
            if let error {
                Section { Text(error).foregroundStyle(Theme.destructive).font(.footnote) }
            }
            Section {
                Button {
                    Task { await connect() }
                } label: {
                    HStack {
                        Text(isSettings ? "Save and reconnect" : "Connect")
                        if checking { Spacer(); ProgressView() }
                    }
                }
                .disabled(urlText.isEmpty || checking)
            }
            if isSettings {
                Section {
                    Button("Sign out", role: .destructive) { model.signOut(); onDone() }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .onAppear {
            if urlText.isEmpty { urlText = model.serverURL?.absoluteString ?? "" }
            if token.isEmpty { token = model.token ?? "" }
        }
    }

    private func connect() async {
        var s = urlText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.contains("://") { s = "http://" + s }
        guard let url = URL(string: s), url.host() != nil else { error = "Not a URL"; return }
        checking = true
        error = nil
        defer { checking = false }
        let client = FleetClient(baseURL: url, token: token.isEmpty ? nil : token)
        do {
            _ = try await client.health()
            _ = try await client.fleet()   // health is open; this one checks the token
            model.configure(url: url, token: token.isEmpty ? nil : token)
            onDone()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
