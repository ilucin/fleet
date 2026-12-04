import SwiftUI

/// Which Fleet web server to talk to. Over the tailnet that is usually
/// `http://<host>:7777` or the host's `https://….ts.net` name; the token only when the
/// server has `web.auth` on.
struct SetupView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var isSheet = false

    @State private var urlText = ""
    @State private var token = ""
    @State private var checking = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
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
                    Section { Text(error).foregroundStyle(.red).font(.footnote) }
                }
                Section {
                    Button {
                        Task { await connect() }
                    } label: {
                        HStack {
                            Text("Connect")
                            if checking { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(urlText.isEmpty || checking)
                }
                if isSheet {
                    Section {
                        Button("Sign out", role: .destructive) { model.signOut(); dismiss() }
                    }
                }
            }
            .navigationTitle(isSheet ? "Server" : "Fleet")
            .toolbar {
                if isSheet { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            }
            .onAppear {
                if urlText.isEmpty { urlText = model.serverURL?.absoluteString ?? "" }
                if token.isEmpty { token = model.token ?? "" }
            }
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
            if isSheet { dismiss() }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
