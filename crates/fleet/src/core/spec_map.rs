//! `fleet spec-map`: read a reviewed session's spec map and write its agent layer, through this
//! machine's web server (the graph is built there: `web/lib/spec-map.mjs`, the layer is
//! `web/lib/spec-map-annotations.mjs`). The routes are `GET …/sessions/:id/spec-map` and
//! `POST …/sessions/:id/spec-map/annotations` (docs/architecture.md → "Spec map"). This module
//! is pure: the request's pieces and the text rendering; the CLI runs curl.

use serde_json::Value;

/// A session target the server resolves: a full session id or a unique prefix (≥ 8 chars).
pub fn valid_session(s: &str) -> bool {
    (8..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// The route of a session's map (`annotations`: its layer), scoped like the reviewer
/// (`root`: one checkout, `pr`: one PR of the session).
pub fn url(
    base: &str,
    host: &str,
    session: &str,
    annotations: bool,
    root: Option<&str>,
    pr: Option<&str>,
) -> String {
    let mut u = format!(
        "{}/api/hosts/{}/sessions/{}/spec-map{}",
        base.trim_end_matches('/'),
        enc(host),
        enc(session),
        if annotations { "/annotations" } else { "" }
    );
    let q: Vec<String> = [("root", root), ("pr", pr)]
        .into_iter()
        .filter_map(|(k, v)| {
            v.filter(|v| !v.is_empty())
                .map(|v| format!("{k}={}", enc(v)))
        })
        .collect();
    if !q.is_empty() {
        u.push('?');
        u.push_str(&q.join("&"));
    }
    u
}

/// The patch an agent wrote (a JSON object) with `author` set when it has none.
pub fn with_author(patch: &str, author: &str) -> Result<String, String> {
    let mut v: Value =
        serde_json::from_str(patch).map_err(|e| format!("the patch is not valid JSON: {e}"))?;
    let obj = v
        .as_object_mut()
        .ok_or("the patch must be a JSON object: { upsert, remove, replace? }")?;
    if obj.get("author").and_then(Value::as_str).is_none() {
        obj.insert("author".into(), Value::String(author.into()));
    }
    Ok(v.to_string())
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}

fn cut(t: &str, max: usize) -> String {
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() > max {
        format!("{}…", t.chars().take(max - 1).collect::<String>())
    } else {
        t
    }
}

fn by(v: &Value) -> String {
    let a = s(v, "author");
    if a.is_empty() {
        String::new()
    } else {
        format!(
            "  [agent {}]",
            a.get(..8).filter(|_| a.len() > 8).unwrap_or(a)
        )
    }
}

/// The map as text an agent reads: repos, nodes (id, kind, status, text), edges other than
/// `defines`, the agent layer's groups and notes, and what of it no longer resolves.
pub fn render(map: &Value) -> String {
    let mut o = String::new();
    let st = &map["stats"];
    let ann = &map["annotations"];
    o.push_str(&format!(
        "spec map of {} — {} modules, {} concepts, {} changed items, {} across repos\n",
        s(map, "id"),
        st["modules"].as_u64().unwrap_or(0),
        st["concepts"].as_u64().unwrap_or(0),
        st["changed"].as_u64().unwrap_or(0),
        st["crossRepo"].as_u64().unwrap_or(0),
    ));
    let c = &ann["counts"];
    o.push_str(&format!(
        "agent layer: rev {}, {} groups, {} nodes, {} edges, {} notes\n",
        ann["rev"].as_u64().unwrap_or(0),
        c["groups"].as_u64().unwrap_or(0),
        c["nodes"].as_u64().unwrap_or(0),
        c["edges"].as_u64().unwrap_or(0),
        c["notes"].as_u64().unwrap_or(0),
    ));
    o.push_str("\nrepos\n");
    for r in map["repos"].as_array().into_iter().flatten() {
        let mut line = format!("  {}", s(r, "id"));
        if !s(r, "branch").is_empty() {
            line.push_str(&format!("  branch {}", s(r, "branch")));
        }
        if let Some(n) = r["pr"]["number"].as_u64() {
            line.push_str(&format!("  PR #{n}"));
        }
        if let Some(e) = r["error"].as_str() {
            line.push_str(&format!("  error: {e}"));
        } else if r["pending"].as_bool() == Some(true) {
            line.push_str("  (still fetching)");
        }
        o.push_str(&line);
        o.push('\n');
    }
    o.push_str("\nnodes  (id · kind · status — text)\n");
    for n in map["nodes"].as_array().into_iter().flatten() {
        o.push_str(&format!(
            "  {} · {} · {}{} — {}\n",
            s(n, "id"),
            s(n, "kind"),
            s(n, "status"),
            by(n),
            cut(s(n, "text"), 200)
        ));
        if let Some(w) = n["why"].as_str() {
            o.push_str(&format!("      why: {}\n", cut(w, 200)));
        }
        for note in n["notes"].as_array().into_iter().flatten() {
            o.push_str(&format!(
                "      note {}{}: {}\n",
                s(note, "id"),
                by(note),
                cut(s(note, "text"), 200)
            ));
        }
    }
    o.push_str("\nedges  (kind · from -> to · status; `defines` left out: a concept's module)\n");
    for e in map["edges"].as_array().into_iter().flatten() {
        if s(e, "kind") == "defines" {
            continue;
        }
        let kind = if s(e, "kind") == "agent" {
            format!("\"{}\" ({})", s(e, "label"), s(e, "id"))
        } else {
            s(e, "kind").to_string()
        };
        o.push_str(&format!(
            "  {} · {} -> {} · {}{}{}\n",
            kind,
            s(e, "from"),
            s(e, "to"),
            s(e, "status"),
            if e["crossRepo"].as_bool() == Some(true) {
                " · across repos"
            } else {
                ""
            },
            by(e)
        ));
        for note in e["notes"].as_array().into_iter().flatten() {
            o.push_str(&format!(
                "      note {}{}: {}\n",
                s(note, "id"),
                by(note),
                cut(s(note, "text"), 200)
            ));
        }
    }
    let groups = map["groups"].as_array().cloned().unwrap_or_default();
    if !groups.is_empty() {
        o.push_str("\ngroups\n");
        for g in &groups {
            let members: Vec<&str> = g["members"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            o.push_str(&format!(
                "  {} \"{}\"{}{}: {}\n",
                s(g, "id"),
                s(g, "label"),
                g["kind"]
                    .as_str()
                    .map(|k| format!(" ({k})"))
                    .unwrap_or_default(),
                by(g),
                members.join(", ")
            ));
        }
    }
    let dangling = ann["dangling"].as_array().cloned().unwrap_or_default();
    if !dangling.is_empty() {
        o.push_str("\npointing at nodes the map no longer has (kept, not drawn — fix or remove)\n");
        for d in &dangling {
            let missing: Vec<&str> = d["missing"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            o.push_str(&format!(
                "  {} {}{}: missing {}\n",
                s(d, "type"),
                s(d, "id"),
                by(d),
                missing.join(", ")
            ));
        }
    }
    o
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn urls_are_scoped_and_encoded() {
        assert_eq!(
            url(
                "http://127.0.0.1:7777/",
                "laptop",
                "aaaaaaaa",
                false,
                None,
                None
            ),
            "http://127.0.0.1:7777/api/hosts/laptop/sessions/aaaaaaaa/spec-map"
        );
        assert_eq!(
            url(
                "http://h:1",
                "laptop",
                "aaaaaaaa",
                true,
                Some("~/Code/project"),
                Some("acme/shop#12")
            ),
            "http://h:1/api/hosts/laptop/sessions/aaaaaaaa/spec-map/annotations?root=~%2FCode%2Fproject&pr=acme%2Fshop%2312"
        );
    }

    #[test]
    fn session_targets() {
        assert!(valid_session("aaaaaaaa"));
        assert!(valid_session("aaaaaaaa-0000-0000-0000-000000000002"));
        assert!(!valid_session("short"));
        assert!(!valid_session("aaaaaaaa/../x"));
    }

    #[test]
    fn author_is_filled_in_only_when_missing() {
        let p = with_author(r#"{"upsert":{}}"#, "me").unwrap();
        assert_eq!(serde_json::from_str::<Value>(&p).unwrap()["author"], "me");
        let p = with_author(r#"{"author":"them"}"#, "me").unwrap();
        assert_eq!(serde_json::from_str::<Value>(&p).unwrap()["author"], "them");
        assert!(with_author("[1]", "me").is_err());
        assert!(with_author("{", "me").is_err());
    }

    #[test]
    fn renders_spec_and_agent_items() {
        let map = json!({
            "id": "aaaaaaaa-0000",
            "stats": { "modules": 1, "concepts": 1, "changed": 1, "crossRepo": 0 },
            "repos": [{ "id": "acme/shop", "branch": "discounts", "pr": { "number": 12 } }],
            "nodes": [
                { "id": "c:acme/shop:Order", "kind": "concept", "status": "changed", "text": "is a list of lines.",
                  "notes": [{ "id": "n:n1", "text": "Kept a year.", "author": "bbbbbbbb-1111" }] },
                { "id": "a:orders", "kind": "table", "status": "added", "text": "", "author": "bbbbbbbb-1111", "why": "stored" }
            ],
            "edges": [
                { "id": "defines:m>c", "kind": "defines", "from": "m", "to": "c", "status": "same" },
                { "id": "ae:stored", "kind": "agent", "label": "stored in", "from": "c:acme/shop:Order", "to": "a:orders", "status": "same", "author": "bbbbbbbb-1111" }
            ],
            "groups": [{ "id": "g:ordering", "label": "Ordering", "kind": "bounded-context", "members": ["a:orders"], "author": "bbbbbbbb-1111" }],
            "annotations": { "rev": 2, "counts": { "groups": 1, "nodes": 1, "edges": 2, "notes": 1 },
                "dangling": [{ "type": "edge", "id": "ae:gone", "missing": ["c:acme/shop:Basket"] }] }
        });
        let t = render(&map);
        assert!(t.contains("acme/shop  branch discounts  PR #12"));
        assert!(t.contains("c:acme/shop:Order · concept · changed — is a list of lines."));
        assert!(t.contains("note n:n1  [agent bbbbbbbb]: Kept a year."));
        assert!(t.contains("a:orders · table · added  [agent bbbbbbbb] — "));
        assert!(t.contains("why: stored"));
        assert!(!t.contains("defines:m>c"));
        assert!(t.contains("\"stored in\" (ae:stored) · c:acme/shop:Order -> a:orders · same"));
        assert!(
            t.contains("g:ordering \"Ordering\" (bounded-context)  [agent bbbbbbbb]: a:orders")
        );
        assert!(t.contains("edge ae:gone: missing c:acme/shop:Basket"));
        assert!(t.contains("agent layer: rev 2, 1 groups, 1 nodes, 2 edges, 1 notes"));
    }
}
