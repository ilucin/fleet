import Foundation

// Markdown → AST for the subset Claude Code emits: a port of the web UI's lib/markdown.ts
// (same blocks, same inline rules). Only http(s) URLs become links; with `files: true` a
// relative `[t](docs/a.md)` becomes a `file` node and `![alt](img.png)` an `img` node, and
// the renderer decides what to do with them.

indirect enum MDInline: Hashable {
    case text(String)
    case link(href: String, children: [MDInline])
    case code(String)
    case strong([MDInline])
    case em([MDInline])
    case file(href: String, raw: String, children: [MDInline])
    case img(src: String, alt: String, raw: String)
}

struct MDListItem: Hashable {
    var content: [MDInline]
    var sub: (ordered: Bool, items: [[MDInline]])?

    static func == (a: MDListItem, b: MDListItem) -> Bool {
        a.content == b.content && a.sub?.ordered == b.sub?.ordered && a.sub?.items == b.sub?.items
    }
    func hash(into h: inout Hasher) { h.combine(content); h.combine(sub?.items) }
}

enum MDBlock: Hashable {
    case paragraph([[MDInline]])
    case heading(Int, [MDInline])
    case rule
    case quote([[MDInline]])
    case list(ordered: Bool, items: [MDListItem])
    case table(head: [[MDInline]], rows: [[[MDInline]]])
    case code(lang: String, text: String)
}

enum Markdown {
    private static func re(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p) }

    static let urlRE = re(#"https?://[^\s<>"'`…]+"#)
    static let trailingPunct = re(#"[.,;:!?)\]}'"]+$"#)
    // code | **b** | __b__ | [t](u) | *i* | _i_
    static let inlineRE = re(#"`([^`\n]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\[([^\]\n]*)\]\(([^)\s]*)\)|\*([^*\n]+)\*|_([^_\n]+)_"#)
    static let itemRE = re(#"^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$"#)
    static let headRE = re(#"^(#{1,6})\s+(.*)$"#)
    static let hrRE = re(#"^\s*(?:-{3,}|\*{3,}|_{3,})\s*$"#)
    static let fenceRE = re(#"^\s*```(.*)$"#)
    static let fenceEndRE = re(#"^\s*```\s*$"#)
    static let quoteRE = re(#"^\s*>"#)
    static let tableSepRE = re(#"^[\s|:-]+$"#)

    /// Only http(s) links ever become links.
    static func safeHref(_ raw: String) -> String? {
        let u = raw.trimmingCharacters(in: .whitespaces)
        return u.range(of: #"^https?://\S"#, options: [.regularExpression, .caseInsensitive]) != nil ? u : nil
    }

    /// A link target that names a local file: no scheme, not `//host`, not just `#anchor`.
    static func isLocalHref(_ raw: String) -> Bool {
        let u = raw.trimmingCharacters(in: .whitespaces)
        if u.isEmpty || u.hasPrefix("#") || u.hasPrefix("//") || u.contains("\\") { return false }
        return u.range(of: #"^[a-zA-Z][a-zA-Z0-9+.-]*:"#, options: .regularExpression) == nil
    }

    /// Plain text split into text and bare http(s) URLs.
    static func linkify(_ s: String) -> [MDInline] {
        let ns = s as NSString
        var out: [MDInline] = []
        var last = 0
        for m in urlRE.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            var url = ns.substring(with: m.range)
            if let t = trailingPunct.firstMatch(in: url, range: NSRange(location: 0, length: (url as NSString).length)) {
                url = (url as NSString).substring(to: t.range.location)
            }
            // keep one closing ")" when the URL itself opened a "("
            let whole = ns.substring(with: m.range) as NSString
            if (url as NSString).length < whole.length, whole.substring(with: NSRange(location: (url as NSString).length, length: 1)) == ")",
               url.filter({ $0 == "(" }).count > url.filter({ $0 == ")" }).count { url += ")" }
            if url.isEmpty { continue }
            if m.range.location > last { out.append(.text(ns.substring(with: NSRange(location: last, length: m.range.location - last)))) }
            out.append(.link(href: url, children: [.text(url)]))
            last = m.range.location + (url as NSString).length
        }
        if last < ns.length { out.append(.text(ns.substring(from: last))) }
        return out
    }

    static func parseInline(_ s: String, depth: Int = 0, files: Bool) -> [MDInline] {
        if depth > 3 { return linkify(s) }
        let ns = s as NSString
        var out: [MDInline] = []
        var last = 0
        func group(_ m: NSTextCheckingResult, _ i: Int) -> String? {
            let r = m.range(at: i)
            return r.location == NSNotFound ? nil : ns.substring(with: r)
        }
        for m in inlineRE.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            let index = m.range.location
            if index < last { continue }
            // `_snake_case_` inside a word is not emphasis
            if group(m, 7) != nil, index > 0,
               ns.substring(with: NSRange(location: index - 1, length: 1)).range(of: #"\w"#, options: .regularExpression) != nil { continue }
            var start = index
            let node: MDInline
            if let c = group(m, 1) {
                node = .code(c)
            } else if let b = group(m, 2) ?? group(m, 3) {
                node = .strong(parseInline(b, depth: depth + 1, files: files))
            } else if let target = group(m, 5) {
                let label = group(m, 4) ?? ""
                if let href = safeHref(target) {
                    node = .link(href: href, children: parseInline(label.isEmpty ? href : label, depth: depth + 1, files: files))
                } else if files && isLocalHref(target) {
                    if index > last, ns.substring(with: NSRange(location: index - 1, length: 1)) == "!" {
                        start = index - 1
                        node = .img(src: target, alt: label, raw: "!" + ns.substring(with: m.range))
                    } else {
                        node = .file(href: target, raw: ns.substring(with: m.range),
                                     children: parseInline(label.isEmpty ? target : label, depth: depth + 1, files: files))
                    }
                } else { continue }
            } else if let e = group(m, 6) ?? group(m, 7) {
                node = .em(parseInline(e, depth: depth + 1, files: files))
            } else { continue }
            if start > last { out += linkify(ns.substring(with: NSRange(location: last, length: start - last))) }
            out.append(node)
            last = index + m.range.length
        }
        if last < ns.length { out += linkify(ns.substring(from: last)) }
        return out
    }

    private static func matches(_ r: NSRegularExpression, _ s: String) -> NSTextCheckingResult? {
        r.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length))
    }

    private static func isBlockStart(_ l: String) -> Bool {
        matches(fenceRE, l) != nil || matches(headRE, l) != nil || matches(hrRE, l) != nil
            || matches(quoteRE, l) != nil || matches(itemRE, l) != nil
    }

    private static func isTableSep(_ l: String) -> Bool {
        matches(tableSepRE, l) != nil && l.contains("-") && l.contains("|") && !l.trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func isTableStart(_ lines: [String], _ i: Int) -> Bool {
        lines[i].contains("|") && i + 1 < lines.count && isTableSep(lines[i + 1])
    }

    private static func splitRow(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") { s.removeLast() }
        return s.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static let cache = NSCache<NSString, BlocksBox>()
    private final class BlocksBox { let blocks: [MDBlock]; init(_ b: [MDBlock]) { blocks = b } }

    static func parse(_ src: String, files: Bool = true) -> [MDBlock] {
        let key = "\(files ? 1 : 0)\u{0}\(src)" as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let blocks = parseUncached(src, files: files)
        cache.setObject(BlocksBox(blocks), forKey: key)
        return blocks
    }

    private static func parseUncached(_ src: String, files: Bool) -> [MDBlock] {
        let inl = { (s: String) in parseInline(s, files: files) }
        let lines = src.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [MDBlock] = []
        var i = 0
        while i < lines.count {
            let line = lines[i]
            let ns = line as NSString
            if line.trimmingCharacters(in: .whitespaces).isEmpty { i += 1; continue }
            if let f = matches(fenceRE, line) {
                let lang = ns.substring(with: f.range(at: 1)).trimmingCharacters(in: .whitespaces)
                var buf: [String] = []
                i += 1
                while i < lines.count {
                    if matches(fenceEndRE, lines[i]) != nil { i += 1; break }
                    buf.append(lines[i]); i += 1
                }
                blocks.append(.code(lang: lang, text: buf.joined(separator: "\n")))
                continue
            }
            if let h = matches(headRE, line) {
                let level = min(h.range(at: 1).length, 3)
                blocks.append(.heading(level, inl(ns.substring(with: h.range(at: 2)).trimmingCharacters(in: .whitespaces))))
                i += 1; continue
            }
            if matches(hrRE, line) != nil { blocks.append(.rule); i += 1; continue }
            if matches(quoteRE, line) != nil {
                var q: [[MDInline]] = []
                while i < lines.count, matches(quoteRE, lines[i]) != nil {
                    q.append(inl(lines[i].replacingOccurrences(of: #"^\s*>\s?"#, with: "", options: .regularExpression)))
                    i += 1
                }
                blocks.append(.quote(q)); continue
            }
            if matches(itemRE, line) != nil {
                var raw: [(indent: Int, ordered: Bool, text: String)] = []
                while i < lines.count, let m = matches(itemRE, lines[i]) {
                    let l = lines[i] as NSString
                    raw.append((m.range(at: 1).length, m.range(at: 2).location == NSNotFound, l.substring(with: m.range(at: 4))))
                    i += 1
                }
                var items: [MDListItem] = []
                for it in raw {
                    if it.indent >= 2, !items.isEmpty {
                        var last = items.removeLast()
                        if last.sub == nil { last.sub = (it.ordered, []) }
                        last.sub!.items.append(inl(it.text))
                        items.append(last)
                    } else {
                        items.append(MDListItem(content: inl(it.text)))
                    }
                }
                blocks.append(.list(ordered: raw[0].ordered, items: items)); continue
            }
            if isTableStart(lines, i) {
                let head = splitRow(lines[i]).map(inl)
                var rows: [[[MDInline]]] = []
                i += 2
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).isEmpty, lines[i].contains("|") {
                    rows.append(splitRow(lines[i]).map(inl)); i += 1
                }
                blocks.append(.table(head: head, rows: rows)); continue
            }
            var buf: [String] = []
            while i < lines.count {
                let l = lines[i]
                if l.trimmingCharacters(in: .whitespaces).isEmpty { i += 1; break }
                if !buf.isEmpty && (isBlockStart(l) || isTableStart(lines, i)) { break }
                buf.append(l); i += 1
            }
            blocks.append(.paragraph(buf.map { inl($0.trimmingCharacters(in: .whitespaces)) }))
        }
        return blocks
    }
}
