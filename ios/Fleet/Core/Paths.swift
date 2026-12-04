import Foundation

// File paths in chat messages (port of the web UI's lib/paths.ts): which tokens look like a
// path, so the app asks the host which exist and links only those.

struct PathRef { var path: String; var line: Int?; var col: Int? }

enum Paths {
    private static func re(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p) }
    private static let pathChars = re(#"^[\p{L}\p{N}_.~/@+%-]+$"#)
    private static let posSuffix = re(#"(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?\d+)?)$"#)
    private static let ext = re(#"\.([A-Za-z][A-Za-z0-9_+-]{0,9}|[0-9][A-Za-z][A-Za-z0-9]{0,8})$"#)
    private static let domain = try! NSRegularExpression(
        pattern: #"^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|co|sh|me|gov|edu|so|xyz|info)(?:/|$)"#,
        options: .caseInsensitive)
    private static let leading = re(#"^[(\[{<"'“‘«@]+"#)
    private static let trailing = re(#"[.,;:!?)\]}>"'”’»…]+$"#)
    private static let token = re(#"\S+"#)

    private static func has(_ r: NSRegularExpression, _ s: String) -> Bool {
        r.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil
    }

    static func parseRef(_ raw: String) -> PathRef {
        let s = raw.trimmingCharacters(in: .whitespaces)
        let ns = s as NSString
        guard let m = posSuffix.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)), m.range.location > 0 else {
            return PathRef(path: s)
        }
        func g(_ i: Int) -> Int? { let r = m.range(at: i); return r.location == NSNotFound ? nil : Int(ns.substring(with: r)) }
        return PathRef(path: ns.substring(to: m.range.location), line: g(1) ?? g(3), col: g(2))
    }

    /// Needs a `/` or a file extension; URLs, domains, flags, versions and `e.g.` are out.
    static func isPathLike(_ t: String) -> Bool {
        if t.count < 3 || t.count > 1024 { return false }
        if t.contains("://") || t.range(of: #"^[a-z][a-z0-9+.-]*:[^0-9]"#, options: [.regularExpression, .caseInsensitive]) != nil { return false }
        if t.range(of: #"^[A-Za-z]:[\\/]"#, options: .regularExpression) != nil || t.contains("\\") { return false }
        let path = parseRef(t).path
        if !has(pathChars, path) { return false }
        if path.hasPrefix("-") || path.hasPrefix("//") || path.contains("//") { return false }
        if path.range(of: #"^[~./]+$"#, options: .regularExpression) != nil { return false }
        if has(domain, path) { return false }
        let base = path.split(separator: "/").last.map(String.init) ?? ""
        if path.contains("/") { return path.range(of: #"[\p{L}_]"#, options: .regularExpression) != nil }
        if base.range(of: #"^\.[\p{L}][\p{L}\p{N}_.-]*$"#, options: .regularExpression) != nil { return true }
        guard let e = ext.firstMatch(in: base, range: NSRange(location: 0, length: (base as NSString).length)) else { return false }
        let stem = (base as NSString).substring(to: e.range.location)
        if stem.isEmpty || stem.range(of: #"^[\d.]+$"#, options: .regularExpression) != nil
            || base.range(of: #"^v?\d+(\.\d+)*$"#, options: [.regularExpression, .caseInsensitive]) != nil { return false }
        if base.range(of: #"^(?:e\.g|i\.e|etc|vs|a\.m|p\.m)\.?$"#, options: [.regularExpression, .caseInsensitive]) != nil { return false }
        return true
    }

    /// Path-looking tokens: (NSRange in the text, token as written).
    static func tokens(_ text: String) -> [(range: NSRange, raw: String)] {
        let ns = text as NSString
        var out: [(NSRange, String)] = []
        for m in token.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            var tok = ns.substring(with: m.range)
            var start = m.range.location
            if let l = leading.firstMatch(in: tok, range: NSRange(location: 0, length: (tok as NSString).length)) {
                tok = (tok as NSString).substring(from: l.range.length)
                start += l.range.length
            }
            if let t = trailing.firstMatch(in: tok, range: NSRange(location: 0, length: (tok as NSString).length)) {
                tok = (tok as NSString).substring(to: t.range.location)
            }
            if tok.isEmpty || !isPathLike(tok) { continue }
            out.append((NSRange(location: start, length: (tok as NSString).length), tok))
        }
        return out
    }

    /// Text split into plain runs and the path tokens `isLink` accepts.
    static func split(_ text: String, isLink: (String) -> Bool) -> [(isPath: Bool, text: String)] {
        let ns = text as NSString
        var out: [(Bool, String)] = []
        var last = 0
        for t in tokens(text) where isLink(t.raw) {
            if t.range.location > last { out.append((false, ns.substring(with: NSRange(location: last, length: t.range.location - last)))) }
            out.append((true, t.raw))
            last = t.range.location + t.range.length
        }
        if last < ns.length || out.isEmpty { out.append((false, ns.substring(from: last))) }
        return out
    }

    static func textCandidates(_ text: String) -> [String] { tokens(text).map(\.raw) }

    /// Every candidate in a markdown message: code spans, text, `[t](rel)` links (not fenced code).
    static func markdownCandidates(_ md: String) -> [String] {
        var out: [String] = []
        func inl(_ nodes: [MDInline]) {
            for n in nodes {
                switch n {
                case .code(let v):
                    let t = v.trimmingCharacters(in: .whitespaces)
                    if isPathLike(t) { out.append(t) }
                case .text(let v): out += tokens(v).map(\.raw)
                case .file(let href, _, _): out.append(href)
                case .strong(let c), .em(let c), .link(_, let c): inl(c)
                case .img(let src, _, _): out.append(src)
                }
            }
        }
        for b in Markdown.parse(md) {
            switch b {
            case .paragraph(let lines), .quote(let lines): lines.forEach(inl)
            case .heading(_, let c): inl(c)
            case .list(_, let items): for it in items { inl(it.content); it.sub?.items.forEach(inl) }
            case .table(let head, let rows): head.forEach(inl); rows.forEach { $0.forEach(inl) }
            default: break
            }
        }
        return out
    }

    // MARK: POSIX helpers (links inside a previewed file)

    static func normalize(_ p: String) -> String {
        let abs = p.hasPrefix("/")
        var parts: [String] = []
        for seg in p.split(separator: "/", omittingEmptySubsequences: true).map(String.init) {
            if seg == "." { continue }
            if seg == ".." {
                if let last = parts.last, last != "..", last != "~" { parts.removeLast() } else if !abs { parts.append("..") }
            } else { parts.append(seg) }
        }
        let joined = parts.joined(separator: "/")
        return abs ? "/" + joined : (joined.isEmpty ? "." : joined)
    }

    static func dirname(_ p: String) -> String {
        let s = p.hasSuffix("/") ? String(p.dropLast()) : p
        guard let i = s.lastIndex(of: "/") else { return "." }
        return i == s.startIndex ? "/" : String(s[..<i])
    }

    static func basename(_ p: String) -> String {
        (p.hasSuffix("/") ? String(p.dropLast()) : p).split(separator: "/").last.map(String.init) ?? p
    }

    /// A link target inside a previewed file → the path to ask for (relative to that file).
    static func resolve(from file: String, href: String) -> String? {
        var h = href.trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: #"[?#](?!L\d).*$"#, with: "", options: .regularExpression)
        h = h.removingPercentEncoding ?? h
        guard !h.isEmpty else { return nil }
        let ref = parseRef(h)
        let p = ref.path.hasPrefix("/") || ref.path.hasPrefix("~") ? ref.path : dirname(file) + "/" + ref.path
        return normalize(p) + (ref.line.map { ":\($0)" } ?? "")
    }
}
