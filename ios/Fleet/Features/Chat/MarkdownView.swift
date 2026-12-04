import SwiftUI
import UIKit

/// Renders the Markdown AST (Core/Markdown.swift) like the web UI's components/Markdown.tsx:
/// paragraphs, headings, nested lists, quotes, tables, code blocks. Links are tappable: http(s)
/// URLs open in the browser, paths that exist on the session's host (FileLinks, from the
/// environment) open the in-app preview through `fleet-file:` URLs.
struct MarkdownView: View {
    var text: String
    @Environment(FileLinks.self) private var fileLinks: FileLinks?
    /// Inside a previewed file: every local `[t](rel)` link is tappable (resolved on tap).
    @Environment(\.markdownFiles) private var allLocal

    private var links: LinkPolicy { LinkPolicy(files: fileLinks, allLocal: allLocal) }

    var body: some View {
        let blocks = Markdown.parse(text)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, b in block(b) }
        }
        .textSelection(.enabled)
    }

    @ViewBuilder private func block(_ b: MDBlock) -> some View {
        switch b {
        case .paragraph(let lines):
            Text(Inlines.lines(lines, links: links))
        case .heading(let level, let content):
            Text(Inlines.build(content, links: links))
                .font(level == 1 ? .title3.bold() : level == 2 ? .headline : .subheadline.bold())
                .foregroundStyle(level == 3 ? .secondary : .primary)
                .padding(.top, 4)
        case .rule:
            Divider().padding(.vertical, 4)
        case .quote(let lines):
            Text(Inlines.lines(lines, links: links))
                .foregroundStyle(.secondary)
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(.quaternary).frame(width: 3) }
        case .list(let ordered, let items):
            VStack(alignment: .leading, spacing: 3) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, it in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(ordered ? "\(i + 1)." : "•").foregroundStyle(.secondary).monospacedDigit()
                        VStack(alignment: .leading, spacing: 3) {
                            Text(Inlines.build(it.content, links: links))
                            if let sub = it.sub {
                                ForEach(Array(sub.items.enumerated()), id: \.offset) { j, s in
                                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                                        Text(sub.ordered ? "\(j + 1)." : "◦").foregroundStyle(.secondary).monospacedDigit()
                                        Text(Inlines.build(s, links: links))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        case .table(let head, let rows):
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                    GridRow {
                        ForEach(Array(head.enumerated()), id: \.offset) { _, c in
                            cell(c).font(.footnote.weight(.semibold)).background(Color(.tertiarySystemFill))
                        }
                    }
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, r in
                        GridRow {
                            ForEach(0..<head.count, id: \.self) { j in cell(j < r.count ? r[j] : []).font(.footnote) }
                        }
                    }
                }
                .overlay(RoundedRectangle(cornerRadius: 4).stroke(Color(.separator), lineWidth: 0.5))
            }
        case .code(let lang, let code):
            CodeBlock(lang: lang, code: code)
        }
    }

    private func cell(_ c: [MDInline]) -> some View {
        Text(Inlines.build(c, links: links))
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 8).padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .border(Color(.separator), width: 0.5)
    }
}

struct CodeBlock: View {
    var lang: String
    var code: String
    @State private var copied = false

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(code).font(.system(.footnote, design: .monospaced)).padding(10)
        }
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        .overlay(alignment: .topTrailing) {
            Button {
                UIPasteboard.general.string = code
                copied = true
                Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption2).padding(6)
            }
            .foregroundStyle(.secondary)
        }
        .contextMenu { Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = code } }
    }
}

/// Which file references become links: those the host says exist, or (in a preview) any local one.
@MainActor
struct LinkPolicy {
    var files: FileLinks?
    var allLocal = false
    func isLink(_ raw: String) -> Bool { files?.isLink(raw) == true }
    func isLocalLink(_ href: String) -> Bool { allLocal || isLink(href) }
}

/// Inline nodes → one AttributedString (links included), so a paragraph wraps as text.
@MainActor
enum Inlines {
    static func lines(_ lines: [[MDInline]], links: LinkPolicy?) -> AttributedString {
        var out = AttributedString()
        for (i, l) in lines.enumerated() {
            if i > 0 { out += AttributedString("\n") }
            out += build(l, links: links)
        }
        return out
    }

    static func build(_ nodes: [MDInline], links: LinkPolicy?, inLink: Bool = false) -> AttributedString {
        var out = AttributedString()
        for n in nodes {
            switch n {
            case .text(let v):
                out += text(v, links: inLink ? nil : links)
            case .code(let v):
                var a = AttributedString(v)
                a.font = .system(.callout, design: .monospaced)
                a.backgroundColor = Color.primary.opacity(0.07)
                let raw = v.trimmingCharacters(in: .whitespaces)
                if !inLink, links?.isLink(raw) == true, let url = FileURL.make(raw) {
                    a.link = url
                    a.underlineStyle = Text.LineStyle(pattern: .dot)
                }
                out += a
            case .strong(let c):
                var a = build(c, links: links, inLink: inLink)
                a.inlinePresentationIntent = .stronglyEmphasized
                out += a
            case .em(let c):
                var a = build(c, links: links, inLink: inLink)
                a.inlinePresentationIntent = .emphasized
                out += a
            case .link(let href, let c):
                var a = build(c, links: links, inLink: true)
                a.link = URL(string: href)
                out += a
            case .file(let href, let raw, let c):
                if links?.isLocalLink(href) == true, let url = FileURL.make(href) {
                    var a = build(c, links: links, inLink: true)
                    a.link = url
                    out += a
                } else {
                    out += AttributedString(raw)
                }
            case .img(let src, let alt, let raw):
                if links?.isLocalLink(src) == true, let url = FileURL.make(src) {
                    var a = AttributedString("🖼 " + (alt.isEmpty ? Paths.basename(src) : alt))
                    a.link = url
                    out += a
                } else {
                    out += AttributedString(raw)
                }
            }
        }
        return out
    }

    /// Plain text with the paths that exist on the host as file links.
    static func text(_ v: String, links: LinkPolicy?) -> AttributedString {
        guard let links else { return AttributedString(v) }
        var out = AttributedString()
        for part in Paths.split(v, isLink: { links.isLink($0) }) {
            var a = AttributedString(part.text)
            if part.isPath, let url = FileURL.make(part.text) {
                a.link = url
                a.underlineStyle = Text.LineStyle(pattern: .dot)
            }
            out += a
        }
        return out
    }

    /// User prompts: bare URLs and existing paths linked, nothing else interpreted.
    static func linkified(_ s: String, links: FileLinks?) -> AttributedString {
        let links = links.map { LinkPolicy(files: $0) }
        var out = AttributedString()
        for n in Markdown.linkify(s) {
            switch n {
            case .link(let href, _):
                var a = AttributedString(href)
                a.link = URL(string: href)
                out += a
            case .text(let v):
                out += text(v, links: links)
            default: break
            }
        }
        return out
    }
}
