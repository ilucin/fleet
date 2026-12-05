import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Text field, attachments and the mic. The mic works two ways: tap to start and tap to stop,
/// or hold to talk and let go to stop.
struct Composer: View {
    @Binding var draft: String
    var focused: FocusState<Bool>.Binding
    var session: Session?
    var voiceMode: Bool
    @Binding var error: String?
    /// Voice mode: replies waiting after the one being read, `Read replies aloud`, Skip.
    var queuedMore = 0
    var readAloud = true
    var onReadAloud: (Bool) -> Void = { _ in }
    var onSkip: () -> Void = {}
    /// The mic starts a take: the reading stops and the voice queue empties.
    var onMic: () -> Void = {}
    var onSend: () -> Void
    var onTranscript: (String) -> Void

    @Environment(AppModel.self) private var app
    @Environment(VoiceRecorder.self) private var recorder
    @Environment(Speaker.self) private var speaker
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var uploading = 0
    @State private var pressStart: Date?
    @State private var holdMode = false

    var body: some View {
        VStack(spacing: 6) {
            if let error {
                HStack {
                    Text(error).font(.caption).foregroundStyle(Theme.destructive).lineLimit(3)
                    Spacer()
                    Button { self.error = nil } label: { Image(systemName: "xmark") }.font(.caption)
                }
            }
            if case .failed(let msg) = recorder.phase {
                Text(msg).font(.caption).foregroundStyle(Theme.destructive)
            }
            if voiceMode && draft.isEmpty {
                bigMic
            } else {
                HStack(alignment: .bottom, spacing: 8) {
                    attachMenu
                    if recorder.phase == .recording {
                        RecordingStrip(level: recorder.level, elapsed: recorder.elapsed) { recorder.cancel() }
                    } else if recorder.phase == .transcribing {
                        HStack { ProgressView(); Text("Transcribing…").foregroundStyle(.secondary) }
                            .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                    } else {
                        TextField(placeholder, text: $draft, axis: .vertical)
                            .lineLimit(1...8)
                            .focused(focused)
                            .padding(.horizontal, 12).padding(.vertical, 8)
                            .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
                    }
                    if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && recorder.phase == .idle {
                        Button(action: onSend) {
                            Image(systemName: "arrow.up.circle.fill").font(.system(size: 32))
                        }
                    } else {
                        micButton(size: 32)
                    }
                }
            }
            if uploading > 0 {
                HStack { ProgressView().controlSize(.small); Text("Uploading…").font(.caption).foregroundStyle(.secondary) }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Theme.background)
        .overlay(alignment: .top) { Theme.border.frame(height: 0.5) }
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

    private var placeholder: String {
        guard let s = session else { return "Message" }
        return s.state == .busy ? "Queue a message" : "Message \(s.displayTitle)"
    }

    private var attachMenu: some View {
        Menu {
            Button { showPhotos = true } label: { Label("Photos", systemImage: "photo.on.rectangle") }
            Button { showFiles = true } label: { Label("Files", systemImage: "folder") }
            if let s = UIPasteboard.general.image.map({ _ in "Paste image" }) {
                Button { Task { await pasteImage() } } label: { Label(s, systemImage: "doc.on.clipboard") }
            }
        } label: {
            Image(systemName: "plus.circle").font(.system(size: 28)).foregroundStyle(.secondary)
        }
        .disabled(session == nil)
        .padding(.bottom, 2)
    }

    /// Voice mode: the composer gives way to one big mic, flanked by attach / cancel on the left
    /// and the reading speed / stop reading on the right. It stays this size while recording, so
    /// nothing moves under the finger (and nothing spills off a zoomed display).
    private var bigMic: some View {
        HStack(alignment: .center, spacing: 0) {
            Group {
                if recorder.phase == .recording {
                    Button { recorder.cancel() } label: {
                        Image(systemName: "xmark.circle.fill").font(.system(size: 28)).foregroundStyle(.secondary)
                    }
                    .accessibilityLabel("Cancel recording")
                } else {
                    attachMenu
                }
            }
            .frame(width: 64, alignment: .leading)

            VStack(spacing: 6) {
                micButton(size: 72)
                Text(hint).font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity)

            VStack(spacing: 8) {
                Button { speaker.cycleRate() } label: {
                    Text(Speaker.label(speaker.rate))
                        .font(.footnote.weight(.semibold).monospacedDigit())
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(Theme.card, in: Capsule())
                }
                .accessibilityLabel("Reading speed \(Speaker.label(speaker.rate))")
                HStack(spacing: 10) {
                    Button { onReadAloud(!readAloud) } label: {
                        Image(systemName: readAloud ? "speaker.wave.2.fill" : "speaker.slash.fill").font(.body)
                            .foregroundStyle(readAloud ? Color.accentColor : .secondary)
                    }
                    .accessibilityLabel(readAloud ? "Read replies aloud: on" : "Read replies aloud: off")
                    if speaker.isSpeaking {
                        Button(action: onSkip) { Image(systemName: "forward.end.fill").font(.body) }
                            .accessibilityLabel(queuedMore > 0 ? "Skip to the next reply" : "Skip this reply")
                    }
                }
            }
            .frame(width: 64, alignment: .trailing)
        }
    }

    private var hint: String {
        switch recorder.phase {
        case .transcribing: "Transcribing…"
        case .recording: "Listening · " + Duration.seconds(recorder.elapsed).formatted(.time(pattern: .minuteSecond))
        default:
            speaker.isSpeaking
                ? "Speaking\(queuedMore > 0 ? " (\(queuedMore) more queued)" : "") — tap the mic to stop"
                : "Tap to talk, or hold"
        }
    }

    private func micButton(size: CGFloat) -> some View {
        let recording = recorder.phase == .recording
        return ZStack {
            Circle()
                .fill(recording ? Theme.destructive : Color.accentColor)
                .frame(width: size, height: size)
                .scaleEffect(recording ? 1 + CGFloat(recorder.level) * 0.35 : 1)
                .animation(.easeOut(duration: 0.08), value: recorder.level)
            Image(systemName: recording ? "stop.fill" : "mic.fill")
                .font(.system(size: size * 0.42, weight: .semibold))
                .foregroundStyle(.white)
            if recorder.phase == .transcribing { ProgressView().tint(.white) }
        }
        .contentShape(Circle())
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { _ in
                    guard pressStart == nil else { return }
                    pressStart = Date()
                    if recorder.phase != .recording && recorder.phase != .transcribing {
                        holdMode = true
                        onMic()
                        Task { await recorder.start() }
                    } else {
                        holdMode = false
                    }
                }
                .onEnded { _ in
                    let held = pressStart.map { Date().timeIntervalSince($0) } ?? 0
                    pressStart = nil
                    if holdMode {
                        holdMode = false
                        if held > 0.6 { Task { await finishTake() } }   // hold to talk: let go = stop
                        // a short tap leaves it recording until the next tap
                    } else if recorder.phase == .recording {
                        Task { await finishTake() }
                    }
                }
        )
        .disabled(session == nil || recorder.phase == .transcribing)
        .accessibilityLabel(recording ? "Stop recording" : "Record")
    }

    private func finishTake() async {
        guard let take = await recorder.stop() else { return }
        guard let client = app.client else { recorder.finish(error: "No server"); return }
        client.voiceLog("stop", ["ms": take.ms, "bytes": take.data.count, "peak": Double(take.peak)])
        let hint = [session?.displayTitle, session?.cwd.map { ($0 as NSString).lastPathComponent }]
            .compactMap { $0 }.joined(separator: ", ")
        do {
            let r = try await client.transcribe(audio: take.data, mime: VoiceRecorder.mime, hint: hint, ms: take.ms)
            let text = r.text.trimmingCharacters(in: .whitespacesAndNewlines)
            client.voiceLog(text.isEmpty ? "empty" : "transcribed", ["chars": text.count])
            if text.isEmpty {
                recorder.finish(error: "Nothing heard: nothing sent")
            } else {
                recorder.finish()
                onTranscript(text)
            }
        } catch {
            client.voiceLog("transcribe-failed", ["error": error.localizedDescription])
            recorder.finish(error: error.localizedDescription)
        }
    }

    // MARK: Uploads (raw bytes to the session's host; the path goes into the text)

    private func insertPath(_ path: String) {
        let quoted = path.contains(where: { $0.isWhitespace || $0 == "\"" })
            ? "\"" + path.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
            : path
        draft = draft.isEmpty ? quoted + " " : draft.trimmingCharacters(in: .whitespaces) + " " + quoted + " "
    }

    private func upload(data: Data, name: String, mime: String) async {
        guard let client = app.client, let s = session else { return }
        if let max = app.settings?.uploads?.maxMB, Double(data.count) > max * 1_048_576 {
            error = "\(name) is over \(Int(max)) MB"
            return
        }
        uploading += 1
        defer { uploading -= 1 }
        do {
            let r = try await client.upload(host: s.host, name: name, data: data, mime: mime)
            insertPath(r.path)
        } catch {
            self.error = "\(name): \(error.localizedDescription)"
        }
    }

    private func uploadPhoto(_ item: PhotosPickerItem) async {
        guard let data = try? await item.loadTransferable(type: Data.self) else { error = "Could not read the photo"; return }
        let type = item.supportedContentTypes.first ?? .jpeg
        let ext = type.preferredFilenameExtension ?? "jpg"
        await upload(data: data, name: "photo-\(Self.stamp()).\(ext)", mime: type.preferredMIMEType ?? "application/octet-stream")
    }

    private func uploadFile(_ url: URL) async {
        let ok = url.startAccessingSecurityScopedResource()
        defer { if ok { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { error = "Could not read \(url.lastPathComponent)"; return }
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        await upload(data: data, name: url.lastPathComponent, mime: mime)
    }

    private func pasteImage() async {
        guard let img = UIPasteboard.general.image, let data = img.pngData() else { return }
        await upload(data: data, name: "pasted-\(Self.stamp()).png", mime: "image/png")
    }

    static func stamp() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd-HHmmss"
        return f.string(from: Date())
    }
}

struct RecordingStrip: View {
    var level: Float
    var elapsed: TimeInterval
    var cancel: () -> Void
    @State private var history: [Float] = Array(repeating: 0, count: 90)

    var body: some View {
        HStack(spacing: 8) {
            Button(action: cancel) { Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary) }
            // As many bars as fit, newest on the right: never wider than what is left (zoomed displays).
            Canvas { ctx, size in
                let step: CGFloat = 5, w: CGFloat = 3
                let n = min(history.count, Int(size.width / step))
                for (i, v) in history.suffix(n).enumerated() {
                    let h = max(3, CGFloat(v) * (size.height - 2))
                    let x = size.width - CGFloat(n - i) * step
                    ctx.fill(Path(roundedRect: CGRect(x: x, y: (size.height - h) / 2, width: w, height: h), cornerRadius: w / 2),
                             with: .color(Theme.destructive.opacity(0.8)))
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 30, maxHeight: 30)
            Text(Duration.seconds(elapsed).formatted(.time(pattern: .minuteSecond)))
                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                .fixedSize()
        }
        .padding(.horizontal, 10).padding(.vertical, 4)
        .frame(minWidth: 0, maxWidth: .infinity)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
        .onChange(of: level) { _, v in history.removeFirst(); history.append(min(1, v * 2.5)) }
    }
}
