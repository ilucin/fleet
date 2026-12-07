import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// "New session from here": start on this host, in this directory, with this first prompt; with
/// `sibling`, Sibling (in this session's stack) is offered beside Hand off.
struct SpawnPrefill: Identifiable {
    var id = UUID()
    var host: String
    var dir: String?
    var prompt: String
    var sibling: SiblingTarget?
    /// New meeting: recording starts at once and the new session is linked to it (no first
    /// prompt: the meeting brief is its first).
    var meeting = false
}

/// Where a sibling goes: the stack's home host, from this session (creating the stack) or into the stack.
struct SiblingTarget {
    var host: String
    var sessionId: String?
    var stackId: String?
    var cwd: String?
    /// The source session's host (where the user is looking).
    var cwdHost: String
    var label: String?
    var creates: Bool
}

/// The web UI's New session form (components/NewSessionDrawer.tsx) without the Slack link and the
/// When (later) rows: host, directory (the host's spawnDirs, hidden ones on request), agent, model,
/// first prompt with attachments and voice → spawn, then watch the fleet and open the session.
/// Choices are remembered like on the web; a plain New session keeps its unsent prompt as a draft.
struct NewSessionView: View {
    var prefill: SpawnPrefill?
    @Environment(AppModel.self) private var app
    @Environment(VoiceRecorder.self) private var recorder
    @Environment(MeetingRecorder.self) private var meetingRecorder
    @Environment(\.dismiss) private var dismiss

    @State private var fromMode: String = UserDefaults.standard.string(forKey: "fleet.spawnFromMode") == "sibling" ? "sibling" : "handoff"
    @State private var host = ""
    @State private var dirLabels: [String: String] = [:]
    @State private var showHidden = false
    @State private var harnessChoice: String? = UserDefaults.standard.string(forKey: "fleet.spawnHarness")
    @State private var modelChoices: [String: String] = [:]
    @State private var prompt = ""
    @State private var error: String?
    @State private var busy = false
    @State private var uploading = 0
    @State private var usage: UsageCheck?
    @State private var keepPrimary = false
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var photoItems: [PhotosPickerItem] = []
    @FocusState private var promptFocused: Bool

    private static let prefillDirLabel = "Same as the session"
    private static let modelChipsMax = 8

    // MARK: Derived

    private var hosts: [FleetHost] { app.spawnTargets }
    private var offersSibling: Bool { prefill?.sibling != nil }
    private var isMeeting: Bool { prefill?.meeting == true }
    private var sibling: SiblingTarget? { offersSibling && fromMode == "sibling" ? prefill?.sibling : nil }
    private var siblingSameHost: Bool { sibling.map { host == $0.cwdHost } ?? false }
    private var hostInfo: FleetHost? { hosts.first { $0.name == host } }
    private var hostDirs: [SpawnDir] { hostInfo?.spawnDirs ?? [] }
    private var hostHidden: [SpawnDir] { hostInfo?.hiddenSpawnDirs ?? [] }
    private var prefillDir: String? { prefill?.host == host ? prefill?.dir : nil }

    private var dirs: [SpawnDir] {
        if let p = prefillDir, !hostDirs.contains(where: { Self.samePath($0.path, p) }) {
            return [SpawnDir(label: Self.prefillDirLabel, path: p)] + hostDirs
        }
        return hostDirs
    }

    private var rememberedLabel: String? {
        if let l = dirLabels[host] { return l }
        if let p = prefillDir, let d = dirs.first(where: { Self.samePath($0.path, p) }) { return d.label }
        if let sib = sibling, !siblingSameHost, let cwd = sib.cwd,
           let d = hostDirs.first(where: { Self.folder($0.path) == Self.folder(cwd) }) { return d.label }
        return UserDefaults.standard.string(forKey: "fleet.spawnDirLabel.\(host)")
    }
    private var pickedHidden: SpawnDir? {
        hostHidden.first { $0.label == rememberedLabel && !dirs.map(\.label).contains($0.label) }
    }
    private var dir: SpawnDir? { dirs.first { $0.label == rememberedLabel } ?? pickedHidden ?? dirs.first }
    private var hiddenShown: Bool { !hostHidden.isEmpty && (showHidden || pickedHidden != nil) }
    private var shownDirs: [SpawnDir] {
        hiddenShown ? dirs + hostHidden.filter { h in !dirs.contains { $0.label == h.label } } : dirs
    }

    private var harnessesLoading: Bool { app.harnessCache[host] == nil }
    private var offered: [HarnessInfo] {
        let claudeModels = app.settings?.models ?? [ModelOption(id: "", label: "Default")]
        func withDefault(_ models: [ModelOption], _ h: HarnessInfo) -> [ModelOption] {
            let model = h.defaultModel.map { id in models.first { $0.id == id }?.label ?? id }
            let parts = [model, h.defaultEffort].compactMap { $0 }
            guard !parts.isEmpty else { return models }
            return models.map { $0.id == "" ? ModelOption(id: "", label: "Default · " + parts.joined(separator: " · ")) : $0 }
        }
        var out = ((app.harnessCache[host] ?? nil) ?? []).filter { $0.installed == true }.map { h -> HarnessInfo in
            var h = h
            let models = h.id == "claude" ? claudeModels : (h.models?.isEmpty == false ? h.models! : [ModelOption(id: "", label: "Default")])
            h.models = withDefault(models, h)
            return h
        }
        if !out.contains(where: { $0.id == "claude" }) {
            out.insert(HarnessInfo(id: "claude", label: "Claude Code", command: "claude", installed: true, models: claudeModels), at: 0)
        }
        return out.sorted { ($0.id == "claude" ? 0 : 1) < ($1.id == "claude" ? 0 : 1) }
    }
    private var harness: String {
        if let c = harnessChoice, offered.contains(where: { $0.id == c }) { return c }
        return offered.first?.id ?? "claude"
    }
    private var who: String { Self.harnessLabel(harness) }
    private var models: [ModelOption] { offered.first { $0.id == harness }?.models ?? [] }
    private var model: String {
        let remembered = modelChoices[harness] ?? UserDefaults.standard.string(forKey: Self.modelKey(harness))
        if let r = remembered, models.contains(where: { $0.id == r }) { return r }
        return models.first?.id ?? ""
    }
    private var exhausted: UsageCheck? { usage?.primaryState?.exhausted == true ? usage : nil }

    private var canStart: Bool {
        !busy && !harnessesLoading && (sibling != nil ? (siblingSameHost || dir != nil) : dir != nil)
            && uploading == 0 && recorder.phase != .recording && recorder.phase != .transcribing
    }

    private var title: String {
        isMeeting ? "New meeting" : offersSibling ? "New session from here" : prefill != nil ? "Continue in new session" : "New session"
    }

    // MARK: View

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if offersSibling { description; modeToggle }
                    if hosts.isEmpty && sibling == nil {
                        ErrorBox(text: "No reachable host to start a session on.")
                    } else {
                        if let sib = sibling { siblingCard(sib) }
                        hostField
                        if sibling == nil || !siblingSameHost { dirField }
                        harnessField
                        modelField
                        if isMeeting {
                            Text("Recording starts right away. The new session listens to the transcript and answers when you tap Ask.")
                                .font(.caption).foregroundStyle(Theme.mutedForeground)
                        } else {
                            promptField
                        }
                        if let error { ErrorBox(text: error) }
                        submitButton
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 24)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Theme.background)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .onAppear(perform: setUp)
        .onChange(of: hosts.map(\.name)) { _, _ in if host.isEmpty { pickInitialHost() } }
        .task(id: hosts.map(\.name).joined(separator: " ")) {
            await withTaskGroup(of: Void.self) { g in for h in hosts { g.addTask { await app.loadHarnesses(h.name) } } }
        }
        .task(id: "\(host)|\(harness)|\(model)|\(harnessesLoading)") { await checkUsage() }
        .onChange(of: prompt) { _, p in if prefill == nil { Self.saveDraft(p) } }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 10, matching: .any(of: [.images, .videos, .screenshots]))
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            Task { for item in items { await uploadPhoto(item) } }
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            Task { for url in urls { await uploadFile(url) } }
        }
    }

    private var description: some View {
        Text(sibling != nil ? siblingDescription : "A separate \(who) session that picks up where this one is, on its own.")
            .font(.caption).foregroundStyle(Theme.mutedForeground)
    }

    private var siblingDescription: String {
        guard let sib = sibling else { return "" }
        let whereTo = siblingSameHost ? ", in the same directory" : " on \(host)"
        if sib.creates {
            return "This starts a new stack around this session (one Sonnet call), then a sibling session\(siblingSameHost ? " in the same directory" : " on \(host)") that reads the shared StackBrief first."
        }
        return "A new session in the stack \(sib.label.map { "“\($0)”" } ?? "")\(whereTo). It reads the shared StackBrief first."
    }

    private var modeToggle: some View {
        HStack(spacing: 0) {
            ForEach([("handoff", "Hand off", "arrow.right"), ("sibling", "Sibling", "arrow.triangle.branch")], id: \.0) { v, label, icon in
                Button {
                    fromMode = v
                    UserDefaults.standard.set(v, forKey: "fleet.spawnFromMode")
                    error = nil
                    if v == "sibling", let s = prefill?.sibling { host = s.cwdHost }
                } label: {
                    Label(label, systemImage: icon)
                        .font(.footnote.weight(.medium))
                        .frame(maxWidth: .infinity, minHeight: 36)
                        .foregroundStyle(fromMode == v ? Theme.foreground : Theme.mutedForeground)
                        .background(fromMode == v ? Theme.accent : .clear, in: RoundedRectangle(cornerRadius: 7))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(4)
        .background(Theme.muted, in: RoundedRectangle(cornerRadius: 10))
    }

    private func siblingCard(_ sib: SiblingTarget) -> some View {
        FormField(sib.creates ? "From" : "Stack") {
            HStack(spacing: 12) {
                Image(systemName: sib.creates ? "arrow.triangle.branch" : "square.3.layers.3d")
                    .foregroundStyle(sib.creates ? Theme.dimmer : Theme.primary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(sib.label ?? (sib.creates ? "this session" : "Session stack")).font(.subheadline.weight(.medium)).lineLimit(1)
                    HStack(spacing: 5) {
                        Circle().fill(app.hostColor(sib.cwdHost)).frame(width: 6, height: 6)
                        Text(sib.cwdHost)
                        if let cwd = sib.cwd { Text("· " + SessionDetailsView.shortCwd(cwd)).font(.caption2.monospaced()).lineLimit(1) }
                    }
                    .font(.caption2).foregroundStyle(Theme.dimmer)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.border, lineWidth: 1))
        }
    }

    @ViewBuilder private var hostField: some View {
        if hosts.count > 1 {
            FormField("Host") {
                ChipRow {
                    ForEach(hosts, id: \.name) { h in
                        FormChip(selected: host == h.name, action: { pickHost(h.name) }) {
                            Circle().fill(app.hostColor(h.name)).frame(width: 8, height: 8)
                            Text(h.name)
                            if h.shared == true { Text("shared").font(.caption).foregroundStyle(Theme.dimmer) }
                        }
                    }
                }
            }
        }
    }

    private var dirField: some View {
        FormField("Directory") {
            if shownDirs.isEmpty && hostHidden.isEmpty {
                Text("\(host) advertises no directories.").font(.subheadline).foregroundStyle(Theme.dimmer).frame(height: 40)
            } else {
                ChipRow {
                    ForEach(shownDirs, id: \.label) { d in
                        let hidden = !dirs.contains(d)
                        FormChip(selected: dir?.label == d.label, dashed: hidden, action: { pickDir(d.label) }) {
                            Image(systemName: hidden ? "eye.slash" : "folder")
                                .font(.footnote)
                                .foregroundStyle(dir?.label == d.label ? Theme.primary : Theme.dimmer)
                            Text(d.label)
                        }
                    }
                    if !hostHidden.isEmpty {
                        Button(action: toggleHidden) {
                            Label(hiddenShown ? "Less" : "+\(hostHidden.count) hidden", systemImage: hiddenShown ? "eye.slash" : "eye")
                                .font(.caption).foregroundStyle(Theme.mutedForeground)
                                .padding(.horizontal, 12).frame(height: 40)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private var harnessField: some View {
        FormField("Agent") {
            if harnessesLoading {
                LoadingChips(widths: [80, 80, 56])
            } else {
                ChipRow {
                    ForEach(offered, id: \.id) { h in
                        FormChip(selected: harness == h.id, action: { chooseHarness(h.id) }) {
                            if exhausted != nil && h.id == harness {
                                Image(systemName: "hourglass").font(.footnote).foregroundStyle(Theme.waiting)
                            }
                            Text(h.label)
                        }
                    }
                }
            }
            if let ex = exhausted, sibling == nil {
                usageNotice(ex)
            }
        }
    }

    private func usageNotice(_ ex: UsageCheck) -> some View {
        let reasons = (ex.primaryState?.reasons ?? []).joined(separator: ", ")
        let fb = Self.harnessLabel(ex.harness)
        let text: String
        if ex.fellBack == true && !keepPrimary { text = "\(who) is at its usage limit (\(reasons)) — starts on \(fb) instead" }
        else if ex.fellBack == true { text = "\(who) is at its usage limit (\(reasons)) — starts on \(who) anyway" }
        else { text = "\(who) is at its usage limit (\(reasons)) — no usable fallback\(ex.fallback?.whyNot.map { " (\($0))" } ?? ""), starts on \(who) anyway" }
        return VStack(alignment: .leading, spacing: 4) {
            Text(text)
            if ex.fellBack == true {
                Button(keepPrimary ? "Use \(fb)" : "Keep \(who)") { keepPrimary.toggle() }
                    .underline().buttonStyle(.plain)
            }
        }
        .font(.caption).foregroundStyle(Theme.waiting)
        .padding(.top, 4)
    }

    @ViewBuilder private var modelField: some View {
        FormField("Model") {
            if harnessesLoading {
                LoadingChips(widths: [96, 80, 80, 64])
            } else if models.count > Self.modelChipsMax {
                Menu {
                    Picker("Model", selection: Binding(get: { model }, set: { chooseModel($0) })) {
                        ForEach(models, id: \.id) { Text($0.label).tag($0.id) }
                    }
                } label: {
                    HStack {
                        Text(models.first { $0.id == model }?.label ?? "Default").foregroundStyle(Theme.foreground)
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down").font(.caption).foregroundStyle(Theme.dimmer)
                    }
                    .padding(.horizontal, 12).frame(height: 40)
                    .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.border, lineWidth: 1))
                }
            } else {
                ChipRow {
                    ForEach(models, id: \.id) { m in
                        FormChip(selected: model == m.id, action: { chooseModel(m.id) }) { Text(m.label) }
                    }
                }
            }
        }
    }

    private var promptField: some View {
        FormField("First prompt", hint: "optional") {
            ZStack(alignment: .topLeading) {
                if prompt.isEmpty {
                    Text("What should \(who) work on?").foregroundStyle(Theme.dimmer)
                        .padding(.horizontal, 13).padding(.vertical, 12)
                        .allowsHitTesting(false)
                }
                TextEditor(text: $prompt)
                    .focused($promptFocused)
                    .scrollContentBackground(.hidden)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .frame(minHeight: 88, maxHeight: 200)
            }
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(promptFocused ? Theme.primary.opacity(0.5) : Theme.border, lineWidth: 1))
            HStack(spacing: 4) {
                Menu {
                    Button("Photos", systemImage: "photo.on.rectangle") { showPhotos = true }
                    Button("Files", systemImage: "folder") { showFiles = true }
                    if UIPasteboard.general.hasImages {
                        Button("Paste image", systemImage: "doc.on.clipboard") { Task { await pasteImage() } }
                    }
                } label: {
                    HStack(spacing: 5) {
                        if uploading > 0 { ProgressView().controlSize(.mini) } else { Image(systemName: "paperclip") }
                        Text("Attach files")
                    }
                    .font(.subheadline).foregroundStyle(Theme.mutedForeground)
                    .padding(.horizontal, 6).frame(height: 36)
                }
                .disabled(host.isEmpty || uploading > 0)
                if app.settings?.transcribe?.enabled != false {
                    voiceButton
                }
                Text(statusText).font(.caption).foregroundStyle(Theme.dimmer).lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.leading, -6)
        }
    }

    private var voiceButton: some View {
        let recording = recorder.phase == .recording
        return Button {
            if recording { Task { await finishTake() } }
            else if recorder.phase != .transcribing { Task { await recorder.start() } }
        } label: {
            HStack(spacing: 5) {
                if recorder.phase == .transcribing { ProgressView().controlSize(.mini) }
                else { Image(systemName: recording ? "stop.fill" : "mic") }
                Text(recording ? Duration.seconds(recorder.elapsed).formatted(.time(pattern: .minuteSecond)) : "Voice")
                    .monospacedDigit()
            }
            .font(.subheadline)
            .foregroundStyle(recording ? Color.white : Theme.mutedForeground)
            .padding(.horizontal, 8).frame(height: 36)
            .background(recording ? Theme.destructive : .clear, in: RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .disabled(recorder.phase == .transcribing)
    }

    private var statusText: String {
        switch recorder.phase {
        case .recording: return "Recording…"
        case .transcribing: return "Transcribing…"
        case .failed(let m): return m
        default: return uploading > 0 ? "Uploading…" : "stored on \(host)"
        }
    }

    private var submitButton: some View {
        Button { Task { await start() } } label: {
            HStack(spacing: 8) {
                if busy { ProgressView().tint(Theme.primaryForeground) }
                else { Image(systemName: sibling != nil ? "arrow.triangle.branch" : "play.fill") }
                Text(busy ? (sibling?.creates == true ? "Creating stack…" : "Starting…") : sibling != nil ? "Spawn sibling" : isMeeting ? "Start meeting" : "Start on \(host)")
            }
            .font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 46)
            .foregroundStyle(Theme.primaryForeground)
            .background(Theme.primary.opacity(canStart ? 1 : 0.45), in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .disabled(!canStart)
    }

    // MARK: Behaviour

    private func setUp() {
        guard host.isEmpty else { return }
        pickInitialHost()
        prompt = prefill?.prompt ?? Self.loadDraft()
        if prefill?.prompt.isEmpty == false { promptFocused = true }
    }

    private func pickInitialHost() {
        if let s = prefill?.sibling, fromMode == "sibling" { host = s.cwdHost }
        else if let p = prefill, hosts.contains(where: { $0.name == p.host }) { host = p.host }
        else {
            let remembered = UserDefaults.standard.string(forKey: "fleet.spawnHost")
            host = hosts.first { $0.name == remembered }?.name ?? hosts.first?.name ?? ""
        }
    }

    private func pickHost(_ h: String) {
        host = h
        if sibling == nil { UserDefaults.standard.set(h, forKey: "fleet.spawnHost") }
        error = nil
    }
    private func pickDir(_ label: String) {
        dirLabels[host] = label
        if label != Self.prefillDirLabel { UserDefaults.standard.set(label, forKey: "fleet.spawnDirLabel.\(host)") }
    }
    private func toggleHidden() {
        if hiddenShown && pickedHidden != nil { pickDir(dirs.first?.label ?? "") }
        showHidden = !hiddenShown
    }
    private func chooseHarness(_ id: String) {
        harnessChoice = id
        UserDefaults.standard.set(id, forKey: "fleet.spawnHarness")
    }
    private func chooseModel(_ id: String) {
        modelChoices[harness] = id
        UserDefaults.standard.set(id, forKey: Self.modelKey(harness))
    }

    private func checkUsage() async {
        usage = nil
        keepPrimary = false
        guard !host.isEmpty, !harnessesLoading, let c = app.client else { return }
        if let u = try? await c.usageCheck(host: host, harness: harness, model: model), u.enabled { usage = u }
    }

    private func start() async {
        guard canStart, let client = app.client else { return }
        if let sib = sibling { return await startSibling(sib, client) }
        guard !host.isEmpty else { error = "No reachable host to start a session on."; return }
        guard let dir else { error = "This host advertises no directories."; return }
        busy = true
        error = nil
        if isMeeting { return await startMeeting(client, dir: dir.path) }
        let sent = Self.withContinueTask(prompt)
        var body: [String: Any] = ["dir": dir.path]
        if !sent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["prompt"] = sent }
        if !model.isEmpty { body["model"] = model }
        if harness != "claude" { body["harness"] = harness }
        if keepPrimary { body["noFallback"] = true }
        do {
            let r = try await client.spawn(host: host, body: body)
            dismiss()
            let started = Self.harnessLabel(r.harness ?? harness)
            if r.usage?.fellBack == true {
                app.show("\(Self.harnessLabel(r.usage?.primary)) is at its usage limit — started on \(started)", r.usage?.note)
                try? await Task.sleep(for: .seconds(2))
            }
            await watch(host: host, name: r.name, tmux: r.tmuxSession, who: started, sent: sent, loading: "Starting \(r.name) on \(host)…")
        } catch {
            let e = error as? APIError
            self.error = e?.status == 409 ? "\(e!.message) — try again." : error.localizedDescription
            busy = false
        }
    }

    private func startSibling(_ sib: SiblingTarget, _ client: FleetClient) async {
        busy = true
        error = nil
        let sent = Self.withContinueTask(prompt)
        var body: [String: Any] = [:]
        if !sent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["prompt"] = sent }
        if !model.isEmpty { body["model"] = model }
        if harness != "claude" { body["harness"] = harness }
        if !siblingSameHost { body["host"] = host; if let d = dir?.path { body["dir"] = d } }
        do {
            let r = try await (sib.sessionId != nil
                ? client.spawnSibling(host: sib.host, sessionId: sib.sessionId!, body: body)
                : client.spawnInStack(host: sib.host, stackId: sib.stackId ?? "", body: body))
            dismiss()
            let label = r.stack?.label ?? sib.label ?? "the stack"
            if r.created == true {
                app.show("Stack created: \(label)", r.generated == true ? "StackBrief written from this session." : "StackBrief skeleton — the model call was skipped or failed.")
                try? await Task.sleep(for: .seconds(2))
            }
            let name = r.spawn?.name ?? r.spawn?.tmuxSession ?? "sibling"
            await watch(host: r.spawn?.host ?? r.host ?? sib.host, name: name, tmux: r.spawn?.tmuxSession ?? name,
                        who: who, sent: sent, loading: "Starting \(name) in \(label)…")
        } catch {
            self.error = error.localizedDescription
            busy = false
        }
    }

    /// New meeting: record at once, spawn the session, link the recording once it registers.
    private func startMeeting(_ client: FleetClient, dir: String) async {
        do { try await meetingRecorder.start() } catch {
            self.error = error.localizedDescription
            busy = false
            return
        }
        var body: [String: Any] = ["dir": dir, "name": Meetings.sessionName()]
        if !model.isEmpty { body["model"] = model }
        if harness != "claude" { body["harness"] = harness }
        let r: SpawnResponse
        do { r = try await client.spawn(host: host, body: body) } catch {
            meetingRecorder.discard()
            self.error = error.localizedDescription
            busy = false
            return
        }
        dismiss()
        app.show("Starting \(r.name) on \(host)…", "Recording — the meeting is linked once the session registers", loading: true, sticky: true)
        guard let s = await app.watchForSpawned(host: host, name: r.name, tmux: r.tmuxSession) else {
            app.show("\(r.name) did not show up", "Recording continues: link it from a session's Details → Meeting.", error: true)
            return
        }
        do {
            try await meetingRecorder.linkWhenReady(MeetingSession(host: s.host, id: s.session_id))
            app.show("\(r.name) is in the meeting")
            app.openRequest = s.id
        } catch {
            app.show("Could not link the meeting", "\(error.localizedDescription) — recording continues: link it from a session's Details → Meeting.", error: true)
        }
    }

    /// Like the web's watchForSpawned: a loading toast until it registers, then open it.
    private func watch(host: String, name: String, tmux: String?, who: String, sent: String, loading: String) async {
        app.show(loading, "Waiting for \(who) to register", loading: true, sticky: true)
        if let s = await app.watchForSpawned(host: host, name: name, tmux: tmux) {
            if Self.loadDraft() == sent { Self.saveDraft("") }
            app.show("\(name) is up")
            app.openRequest = s.id
        } else {
            let kept = !sent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            if kept && Self.loadDraft().trimmingCharacters(in: .whitespaces).isEmpty { Self.saveDraft(sent) }
            app.show("\(name) has not shown up yet",
                     kept ? "Check the list in a moment. Your prompt is kept in New session." : "Check the list in a moment", error: true)
        }
    }

    // MARK: Prompt input

    private func finishTake() async {
        guard let take = await recorder.stop() else { return }
        guard let client = app.client else { recorder.finish(error: "No server"); return }
        do {
            let r = try await client.transcribe(audio: take.data, mime: VoiceRecorder.mime, hint: dir.map { Self.folder($0.path) } ?? "", ms: take.ms)
            let t = r.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if t.isEmpty { recorder.finish(error: "Nothing heard"); return }
            recorder.finish()
            let cur = prompt.trimmingCharacters(in: .whitespaces)
            prompt = cur.isEmpty ? t : cur + (cur.hasSuffix("\n") ? "" : " ") + t
        } catch {
            recorder.finish(error: error.localizedDescription)
        }
    }

    private func insertPath(_ path: String) {
        let quoted = path.contains(where: { $0.isWhitespace || $0 == "\"" })
            ? "\"" + path.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
            : path
        prompt = prompt.isEmpty ? quoted + " " : prompt.trimmingCharacters(in: .whitespaces) + " " + quoted + " "
    }

    private func upload(data: Data, name: String, mime: String) async {
        guard let client = app.client, !host.isEmpty else { return }
        if let max = app.settings?.uploads?.maxMB, Double(data.count) > max * 1_048_576 {
            error = "\(name) is over \(Int(max)) MB"
            return
        }
        uploading += 1
        defer { uploading -= 1 }
        do { insertPath(try await client.upload(host: host, name: name, data: data, mime: mime).path) }
        catch { self.error = "\(name): \(error.localizedDescription)" }
    }

    private func uploadPhoto(_ item: PhotosPickerItem) async {
        guard let data = try? await item.loadTransferable(type: Data.self) else { error = "Could not read the photo"; return }
        let type = item.supportedContentTypes.first ?? .jpeg
        await upload(data: data, name: "photo-\(Composer.stamp()).\(type.preferredFilenameExtension ?? "jpg")",
                     mime: type.preferredMIMEType ?? "application/octet-stream")
    }

    private func uploadFile(_ url: URL) async {
        let ok = url.startAccessingSecurityScopedResource()
        defer { if ok { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { error = "Could not read \(url.lastPathComponent)"; return }
        await upload(data: data, name: url.lastPathComponent,
                     mime: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream")
    }

    private func pasteImage() async {
        guard let data = UIPasteboard.general.image?.pngData() else { return }
        await upload(data: data, name: "pasted-\(Composer.stamp()).png", mime: "image/png")
    }

    // MARK: Helpers (web: lib/harness.ts, lib/brief.ts)

    static func harnessLabel(_ id: String?) -> String {
        let h = id ?? "claude"
        return ["claude": "Claude", "codex": "Codex", "pi": "pi"][h] ?? h
    }
    static func modelKey(_ harness: String) -> String { harness == "claude" ? "fleet.spawnModel" : "fleet.spawnModel.\(harness)" }
    static func samePath(_ a: String, _ b: String) -> Bool { a.trimmingCharacters(in: ["/"]) == b.trimmingCharacters(in: ["/"]) }
    static func folder(_ p: String) -> String { (p.hasSuffix("/") ? String(p.dropLast()) : p).split(separator: "/").last.map(String.init) ?? "" }

    static let continueDefaultTask = "Pick up where it left off. Check the current state (git status, the PRs above) before changing anything, and tell me briefly what you found first."
    /// A continue prompt sent with nothing below its separator gets the default task.
    static func withContinueTask(_ prompt: String) -> String {
        guard prompt.range(of: #"\bContinue the work of [^\n]*\. Its brief:"#, options: .regularExpression) != nil else { return prompt }
        let p = prompt.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
        return p.range(of: #"(?:^|\n)---$"#, options: .regularExpression) != nil ? p + "\n\n" + continueDefaultTask : prompt
    }

    private static let draftKey = "fleet.spawnDraft"
    static func loadDraft() -> String {
        guard let d = UserDefaults.standard.dictionary(forKey: draftKey), let p = d["prompt"] as? String, let at = d["at"] as? Double,
              Date().timeIntervalSince1970 - at < 7 * 86_400 else { return "" }
        return p
    }
    static func saveDraft(_ p: String) {
        if p.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { UserDefaults.standard.removeObject(forKey: draftKey) }
        else { UserDefaults.standard.set(["prompt": p, "at": Date().timeIntervalSince1970], forKey: draftKey) }
    }
}

extension View {
    /// The web's bottom drawer: full height, grabber, the app's background.
    func newSessionSheet() -> some View {
        presentationDetents([.large])
            .presentationDragIndicator(.visible)
            .presentationBackground(Theme.background)
            .presentationCornerRadius(24)
    }
}

// MARK: Form parts (web: Field, the ToggleGroup chips)

struct FormField<Content: View>: View {
    var label: String
    var hint: String?
    @ViewBuilder var content: Content
    init(_ label: String, hint: String? = nil, @ViewBuilder content: () -> Content) {
        self.label = label
        self.hint = hint
        self.content = content()
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(label.uppercased()).font(.system(size: 12, weight: .semibold)).tracking(0.5).foregroundStyle(Theme.mutedForeground)
                if let hint { Text(hint).font(.caption).foregroundStyle(Theme.dimmer) }
            }
            content
        }
    }
}

struct ChipRow<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) { content }.padding(.vertical, 1).padding(.horizontal, 1)
        }
        .scrollClipDisabled()
    }
}

struct FormChip<Label: View>: View {
    var selected: Bool
    var dashed = false
    var action: () -> Void
    @ViewBuilder var label: Label
    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) { label }
                .font(.subheadline)
                .foregroundStyle(dashed && !selected ? Theme.mutedForeground : Theme.foreground)
                .padding(.horizontal, 16).frame(height: 40)
                .background(selected ? Theme.accent : Theme.card, in: Capsule())
                .overlay(Capsule().stroke(selected ? Theme.primary.opacity(0.5) : Theme.border,
                                          style: StrokeStyle(lineWidth: 1, dash: dashed ? [4, 3] : [])))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

struct LoadingChips: View {
    var widths: [CGFloat]
    @State private var pulse = false
    var body: some View {
        HStack(spacing: 8) {
            ForEach(Array(widths.enumerated()), id: \.offset) { _, w in
                Capsule().fill(Theme.muted).frame(width: w, height: 40)
            }
        }
        .opacity(pulse ? 0.5 : 1)
        .onAppear { withAnimation(.easeInOut(duration: 0.9).repeatForever()) { pulse = true } }
    }
}

struct ErrorBox: View {
    var text: String
    var body: some View {
        Text(text).font(.footnote).foregroundStyle(Theme.destructive)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Theme.destructive.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.destructive.opacity(0.35), lineWidth: 1))
    }
}
