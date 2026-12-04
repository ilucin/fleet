import SwiftUI

/// A small block-level Markdown renderer: headings, lists, quotes, code fences and tables
/// (shown as monospace); inline styles and links through AttributedString.
struct MarkdownView: View {
    var text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(Self.blocks(text).enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .textSelection(.enabled)
    }

    enum Block {
        case paragraph(String)
        case heading(Int, String)
        case list([(marker: String, text: String, indent: Int)])
        case quote(String)
        case code(String)
        case table(String)
        case rule
    }

    @ViewBuilder private func view(for block: Block) -> some View {
        switch block {
        case .paragraph(let s):
            Text(Self.inline(s))
        case .heading(let level, let s):
            Text(Self.inline(s)).font(level <= 1 ? .title3.bold() : level == 2 ? .headline : .subheadline.bold())
        case .list(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(item.marker).foregroundStyle(.secondary).monospacedDigit()
                        Text(Self.inline(item.text))
                    }
                    .padding(.leading, CGFloat(item.indent) * 14)
                }
            }
        case .quote(let s):
            Text(Self.inline(s))
                .foregroundStyle(.secondary)
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(.quaternary).frame(width: 3) }
        case .code(let s), .table(let s):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(s).font(.system(.footnote, design: .monospaced)).padding(10)
            }
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        case .rule:
            Divider()
        }
    }

    static func inline(_ s: String) -> AttributedString {
        (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(s)
    }

    static func blocks(_ text: String) -> [Block] {
        var blocks: [Block] = []
        var para: [String] = []
        var list: [(String, String, Int)] = []
        var table: [String] = []
        var quote: [String] = []
        var code: [String]? = nil

        func flush() {
            if !para.isEmpty { blocks.append(.paragraph(para.joined(separator: "\n"))); para = [] }
            if !list.isEmpty { blocks.append(.list(list.map { (marker: $0.0, text: $0.1, indent: $0.2) })); list = [] }
            if !table.isEmpty { blocks.append(.table(table.joined(separator: "\n"))); table = [] }
            if !quote.isEmpty { blocks.append(.quote(quote.joined(separator: "\n"))); quote = [] }
        }

        for raw in text.components(separatedBy: "\n") {
            let line = raw
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if code != nil {
                if trimmed.hasPrefix("```") { blocks.append(.code(code!.joined(separator: "\n"))); code = nil }
                else { code!.append(line) }
                continue
            }
            if trimmed.hasPrefix("```") { flush(); code = []; continue }
            if trimmed.isEmpty { flush(); continue }
            if trimmed.hasPrefix("|") { if table.isEmpty { flush() }; table.append(trimmed); continue }
            if trimmed == "---" || trimmed == "***" { flush(); blocks.append(.rule); continue }
            if let m = trimmed.firstMatch(of: /^(#{1,6})\s+(.*)$/) {
                flush(); blocks.append(.heading(m.1.count, String(m.2))); continue
            }
            if trimmed.hasPrefix(">") {
                if quote.isEmpty { flush() }
                quote.append(String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces)); continue
            }
            let indent = (line.prefix { $0 == " " }.count) / 2
            if let m = trimmed.firstMatch(of: /^([-*+])\s+(.*)$/) {
                if list.isEmpty { flush() }
                var t = String(m.2)
                var marker = "•"
                if t.hasPrefix("[ ] ") { marker = "☐"; t.removeFirst(4) } else if t.lowercased().hasPrefix("[x] ") { marker = "☑"; t.removeFirst(4) }
                list.append((marker, t, indent)); continue
            }
            if let m = trimmed.firstMatch(of: /^(\d+)[.)]\s+(.*)$/) {
                if list.isEmpty { flush() }
                list.append(("\(m.1).", String(m.2), indent)); continue
            }
            if !list.isEmpty, indent > 0, let last = list.popLast() {
                list.append((last.0, last.1 + " " + trimmed, last.2)); continue
            }
            if !list.isEmpty || !table.isEmpty || !quote.isEmpty { flush() }
            para.append(line)
        }
        if let code { blocks.append(.code(code.joined(separator: "\n"))) }
        flush()
        return blocks
    }
}
