import PDFKit
import SwiftUI

/// The in-app file preview for a path mentioned in the chat (web: components/session/FilePreview.tsx):
/// markdown rendered (links to other local files open here), text with line numbers (the
/// mention's `:line` highlighted and scrolled to), images, PDFs, else an info panel.
struct FilePreview: View {
    var root: FileStat
    var session: Session
    @Environment(AppModel.self) private var app
    @Environment(FileLinks.self) private var links
    @Environment(\.dismiss) private var dismiss
    @State private var stack: [FileStat] = []

    var body: some View {
        NavigationStack(path: $stack) {
            FilePage(file: root, session: session, push: { stack.append($0) })
                .navigationDestination(for: FileStat.self) { f in
                    FilePage(file: f, session: session, push: { stack.append($0) })
                }
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }
    }
}

private struct FilePage: View {
    var file: FileStat
    var session: Session
    var push: (FileStat) -> Void
    @Environment(AppModel.self) private var app
    @Environment(FileLinks.self) private var links
    @State private var data: Data?
    @State private var error: String?
    @State private var showSource = false
    @State private var shareURL: URL?

    private static let maxBytes = 5 * 1024 * 1024

    var body: some View {
        Group {
            if let error {
                ContentUnavailableView("Could not load", systemImage: "exclamationmark.triangle", description: Text(error))
            } else if file.kind == "markdown" || file.kind == "text" || file.kind == "image" || file.kind == "pdf" {
                if (file.size ?? 0) > Self.maxBytes && file.kind != "image" && file.kind != "pdf" {
                    info(note: "Too big to preview")
                } else if let data {
                    content(data)
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                info(note: nil)
            }
        }
        .navigationTitle(Paths.basename(file.path))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(Paths.basename(file.path)).font(.subheadline.weight(.semibold)).lineLimit(1)
                    Text(subtitle).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    if file.kind == "markdown" {
                        Toggle("Show source", systemImage: "chevron.left.forwardslash.chevron.right", isOn: $showSource)
                    }
                    Button("Copy path", systemImage: "doc.on.doc") { UIPasteboard.general.string = file.path }
                    if let shareURL { ShareLink(item: shareURL) { Label("Share file", systemImage: "square.and.arrow.up") } }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .task(id: file.path) { await load() }
        .environment(\.openURL, OpenURLAction { url in
            guard let raw = FileURL.raw(url) else { return .systemAction }
            Task {
                // Links inside the file are relative to it.
                let target = raw.hasPrefix("/") || raw.hasPrefix("~") ? raw : (Paths.resolve(from: file.path, href: raw) ?? raw)
                if let f = await links.stat(target) { push(f) }
            }
            return .handled
        })
    }

    private var subtitle: String {
        var parts = [session.host]
        if let s = file.size { parts.append(ByteCountFormatter.string(fromByteCount: Int64(s), countStyle: .file)) }
        if let m = file.mtime { parts.append(Date(timeIntervalSince1970: m / 1000).formatted(.relative(presentation: .named))) }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder private func content(_ data: Data) -> some View {
        switch file.kind {
        case "image":
            if let img = UIImage(data: data) {
                ScrollView([.horizontal, .vertical]) {
                    Image(uiImage: img).resizable().scaledToFit().frame(maxWidth: UIScreen.main.bounds.width - 24).padding(12)
                }
            } else { info(note: "Not an image this device can show") }
        case "pdf":
            PDFViewer(data: data)
        case "markdown" where !showSource:
            ScrollView {
                MarkdownView(text: String(decoding: data, as: UTF8.self))
                    .environment(\.markdownFiles, true)
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        default:
            NumberedText(text: String(decoding: data, as: UTF8.self), highlight: file.line)
        }
    }

    private func info(note: String?) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "doc").font(.system(size: 44)).foregroundStyle(.secondary)
            Text(file.rel ?? file.path).font(.callout.monospaced()).multilineTextAlignment(.center)
            if let note { Text(note).font(.footnote).foregroundStyle(.secondary) }
            if let shareURL {
                ShareLink(item: shareURL) { Label("Share / save", systemImage: "square.and.arrow.up") }
                    .buttonStyle(.bordered)
            } else if (file.size ?? 0) <= 50 * 1024 * 1024 {
                Button("Download") { Task { await load(force: true) } }.buttonStyle(.bordered)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func load(force: Bool = false) async {
        let previewable = ["markdown", "text", "image", "pdf"].contains(file.kind ?? "")
        guard force || previewable, data == nil, let client = app.client else { return }
        if !force && (file.size ?? 0) > Self.maxBytes && file.kind != "image" && file.kind != "pdf" { return }
        do {
            let d = try await client.fileRaw(session, path: file.path)
            data = d
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(Paths.basename(file.path))
            try? d.write(to: url)
            shareURL = url
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Text with line numbers; the mentioned line highlighted and scrolled to.
private struct NumberedText: View {
    var text: String
    var highlight: Int?

    var body: some View {
        let lines = Array(text.components(separatedBy: "\n").prefix(20_000))
        let width = CGFloat(String(lines.count).count) * 8 + 8
        ScrollViewReader { proxy in
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { i, line in
                        HStack(alignment: .top, spacing: 8) {
                            Text("\(i + 1)").foregroundStyle(.tertiary).frame(width: width, alignment: .trailing)
                            Text(line.isEmpty ? " " : line).fixedSize()
                        }
                        .font(.system(size: 12, design: .monospaced))
                        .padding(.vertical, 1)
                        .background(highlight == i + 1 ? Color.yellow.opacity(0.25) : .clear)
                        .id(i + 1)
                    }
                }
                .padding(.vertical, 8)
                .textSelection(.enabled)
            }
            .onAppear {
                if let highlight { DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { proxy.scrollTo(highlight, anchor: .center) } }
            }
        }
    }
}

private struct PDFViewer: UIViewRepresentable {
    var data: Data
    func makeUIView(context: Context) -> PDFView {
        let v = PDFView()
        v.autoScales = true
        v.document = PDFDocument(data: data)
        return v
    }
    func updateUIView(_ v: PDFView, context: Context) {}
}

extension EnvironmentValues {
    /// Set inside a previewed markdown file (links resolve relative to it).
    @Entry var markdownFiles = false
}
