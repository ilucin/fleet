//! `fleet spec-map`: read a reviewed session's spec map and write its agent layer, through this
//! machine's web server (the graph is built there: `web/lib/spec-map.mjs`, the layer is
//! `web/lib/spec-map-annotations.mjs`). The routes are `GET …/sessions/:id/spec-map` and
//! `POST …/sessions/:id/spec-map/annotations` (plain/internal/core/spec-map.plain). This module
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

/// What a filtered read keeps: `changed` — items the change touched (and the modules of those
/// concepts, and the agent layer hung on them); `node` — that item (an id, or a name / path that
/// names one node) and its neighbours `depth` steps out over every edge, `defines` included.
/// Both: the node's neighbourhood, of it only what changed (the node itself always). Edges are
/// kept when both ends are, groups with the members kept. The map gains `filtered`.
pub fn filter(
    map: &Value,
    changed: bool,
    node: Option<&str>,
    depth: usize,
) -> Result<Value, String> {
    use std::collections::{BTreeSet, HashSet};
    if !changed && node.is_none() {
        return Ok(map.clone());
    }
    let nodes = map["nodes"].as_array().cloned().unwrap_or_default();
    let edges = map["edges"].as_array().cloned().unwrap_or_default();
    let id_of = |n: &Value| s(n, "id").to_string();
    let mut keep: Option<HashSet<String>> = None;
    let mut focus: Option<String> = None;
    if let Some(want) = node {
        let exact = nodes.iter().find(|n| s(n, "id") == want).map(id_of);
        let found = match exact {
            Some(id) => id,
            None => {
                let tail = format!(":{want}");
                let base = format!("/{want}");
                let hits: BTreeSet<String> = nodes
                    .iter()
                    .filter(|n| {
                        s(n, "name") == want
                            || s(n, "id").ends_with(&tail)
                            || (s(n, "kind") == "module" && s(n, "name").ends_with(&base))
                    })
                    .map(id_of)
                    .collect();
                match hits.len() {
                    1 => hits.into_iter().next().unwrap_or_default(),
                    0 => {
                        return Err(format!(
                            "no node {want} in the map (give an id from `fleet spec-map <session>`)"
                        ));
                    }
                    _ => {
                        let list: Vec<String> = hits.into_iter().take(10).collect();
                        return Err(format!(
                            "{want} names several nodes — use an id: {}",
                            list.join(", ")
                        ));
                    }
                }
            }
        };
        let mut seen: HashSet<String> = HashSet::from([found.clone()]);
        let mut ring = vec![found.clone()];
        for _ in 0..depth {
            let mut next = Vec::new();
            for e in &edges {
                let (f, t) = (s(e, "from"), s(e, "to"));
                for (a, b) in [(f, t), (t, f)] {
                    if ring.iter().any(|r| r == a) && seen.insert(b.to_string()) {
                        next.push(b.to_string());
                    }
                }
            }
            ring = next;
        }
        keep = Some(seen);
        focus = Some(found);
    }
    if changed {
        let mut ch: HashSet<String> = nodes
            .iter()
            .filter(|n| s(n, "status") != "same")
            .map(id_of)
            .collect();
        for e in &edges {
            if s(e, "status") != "same" && s(e, "kind") != "defines" {
                ch.insert(s(e, "from").to_string());
                ch.insert(s(e, "to").to_string());
            }
        }
        // The agent's items hung on what is kept, and the modules of kept concepts.
        for e in &edges {
            if s(e, "source") == "agent" {
                let (f, t) = (s(e, "from").to_string(), s(e, "to").to_string());
                if ch.contains(&f) || ch.contains(&t) {
                    ch.insert(f);
                    ch.insert(t);
                }
            }
        }
        for n in &nodes {
            if let Some(m) = n["module"].as_str().filter(|_| ch.contains(s(n, "id"))) {
                ch.insert(m.to_string());
            }
        }
        keep = Some(match keep {
            Some(k) => k
                .into_iter()
                .filter(|id| ch.contains(id) || Some(id) == focus.as_ref())
                .collect(),
            None => ch,
        });
    }
    let keep = keep.unwrap_or_default();
    let mut out = map.clone();
    let kept_nodes: Vec<Value> = nodes
        .into_iter()
        .filter(|n| keep.contains(s(n, "id")))
        .collect();
    let total = map["nodes"].as_array().map_or(0, Vec::len);
    let shown = kept_nodes.len();
    out["nodes"] = Value::Array(kept_nodes);
    out["edges"] = Value::Array(
        edges
            .into_iter()
            .filter(|e| keep.contains(s(e, "from")) && keep.contains(s(e, "to")))
            .collect(),
    );
    if let Some(gs) = map["groups"].as_array() {
        let mut kept = Vec::new();
        for g in gs {
            let members: Vec<Value> = g["members"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| m.as_str().is_some_and(|m| keep.contains(m)))
                .cloned()
                .collect();
            if !members.is_empty() {
                let mut g = g.clone();
                g["members"] = Value::Array(members);
                kept.push(g);
            }
        }
        out["groups"] = Value::Array(kept);
    }
    out["filtered"] = serde_json::json!({ "changed": changed, "node": focus, "depth": if node.is_some() { Some(depth) } else { None }, "nodes": shown, "of": total });
    Ok(out)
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
    if let Some(f) = map.get("filtered").filter(|f| f.is_object()) {
        let mut what = Vec::new();
        if f["changed"].as_bool() == Some(true) {
            what.push("what changed".to_string());
        }
        if let Some(n) = f["node"].as_str() {
            what.push(format!(
                "{} and {} step(s) around it",
                n,
                f["depth"].as_u64().unwrap_or(1)
            ));
        }
        o.push_str(&format!(
            "showing {} of {} nodes: {}\n",
            f["nodes"].as_u64().unwrap_or(0),
            f["of"].as_u64().unwrap_or(0),
            what.join(", ")
        ));
    }
    if let Some(e) = ann["corrupt"]["error"].as_str() {
        o.push_str(&format!("warning: the agent layer's file is broken ({e}); shown empty — the next --annotate starts it anew (the broken file is kept)\n"));
    }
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
        let skipped = r["skipped"].as_array().map_or(0, Vec::len);
        if skipped > 0 {
            line.push_str(&format!(
                "  ({skipped} .plain files left out: too big or too many)"
            ));
        } else if r["truncated"].as_bool() == Some(true) {
            line.push_str("  (some .plain files left out)");
        }
        o.push_str(&line);
        o.push('\n');
    }
    o.push_str("\nnodes  (id · kind · status — text)\n");
    for n in map["nodes"].as_array().into_iter().flatten() {
        let prov = n["provider"]["repo"]
            .as_str()
            .map(|r| {
                format!(
                    "  [provider {}: {r}, not in this review]",
                    s(&n["provider"], "name")
                )
            })
            .unwrap_or_default();
        o.push_str(&format!(
            "  {} · {} · {}{}{} — {}\n",
            s(n, "id"),
            s(n, "kind"),
            s(n, "status"),
            prov,
            by(n),
            cut(s(n, "text"), 200)
        ));
        if let Some(w) = n["why"].as_str() {
            o.push_str(&format!("      why: {}\n", cut(w, 200)));
        }
        for b in n["broken"].as_array().into_iter().flatten() {
            o.push_str(&format!(
                "      BROKEN {} {} (line {}): {}\n",
                s(b, "kind"),
                s(b, "name"),
                b["line"].as_u64().unwrap_or(0),
                b["target"]
                    .as_str()
                    .map_or("no such module".to_string(), |t| format!(
                        "{t} was removed by the change"
                    ))
            ));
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
            if e["broken"].as_bool() == Some(true) {
                " · BROKEN (target removed, still named)"
            } else if e["crossRepo"].as_bool() == Some(true) {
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
    fn filters_by_change_and_by_node() {
        let map = json!({
            "id": "x",
            "nodes": [
                { "id": "m:r:a", "kind": "module", "name": "a", "status": "same" },
                { "id": "c:r:A", "kind": "concept", "name": "A", "status": "changed", "module": "m:r:a" },
                { "id": "c:r:B", "kind": "concept", "name": "B", "status": "same", "module": "m:r:a" },
                { "id": "c:r:C", "kind": "concept", "name": "C", "status": "same", "module": "m:r:a" },
                { "id": "c:q:B", "kind": "concept", "name": "B", "status": "same" },
                { "id": "a:t", "kind": "table", "name": "t", "status": "same", "source": "agent" }
            ],
            "edges": [
                { "id": "refers:c:r:A>c:r:B", "kind": "refers", "from": "c:r:A", "to": "c:r:B", "status": "same" },
                { "id": "refers:c:r:B>c:r:C", "kind": "refers", "from": "c:r:B", "to": "c:r:C", "status": "same" },
                { "id": "ae:s", "kind": "agent", "from": "c:r:A", "to": "a:t", "status": "same", "source": "agent" }
            ],
            "groups": [{ "id": "g:x", "label": "X", "members": ["c:r:C", "a:t"] }]
        });
        let ids = |v: &Value| -> Vec<String> {
            v["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| n["id"].as_str().unwrap().to_string())
                .collect()
        };
        let c = filter(&map, true, None, 1).unwrap();
        assert_eq!(ids(&c), ["m:r:a", "c:r:A", "a:t"]);
        assert_eq!(c["groups"][0]["members"], json!(["a:t"]));
        assert_eq!(c["filtered"]["of"], 6);
        let n = filter(&map, false, Some("c:r:B"), 1).unwrap();
        assert_eq!(ids(&n), ["c:r:A", "c:r:B", "c:r:C"]);
        assert_eq!(n["edges"].as_array().unwrap().len(), 2);
        assert!(
            filter(&map, false, Some("B"), 1)
                .unwrap_err()
                .contains("several")
        );
        assert_eq!(ids(&filter(&map, false, Some("C"), 0).unwrap()), ["c:r:C"]);
        assert!(filter(&map, false, Some("Nope"), 1).is_err());
        // A module by the end of its path.
        let m = json!({ "nodes": [{ "id": "m:r:plain/billing/ledger", "kind": "module", "name": "plain/billing/ledger", "status": "same" }], "edges": [] });
        assert_eq!(
            filter(&m, false, Some("billing/ledger"), 1).unwrap()["nodes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        // Both: the neighbourhood, of it what changed, the node itself always.
        assert_eq!(
            ids(&filter(&map, true, Some("c:r:B"), 1).unwrap()),
            ["c:r:A", "c:r:B"]
        );
        assert!(render(&c).contains("showing 3 of 6 nodes: what changed"));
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
        let p = render(
            &json!({ "nodes": [{ "id": "p:acme/mail:plain/external/send", "kind": "module", "status": "same", "text": "", "provider": { "name": "mail", "repo": "acme/mail" } }] }),
        );
        assert!(p.contains("p:acme/mail:plain/external/send · module · same  [provider mail: acme/mail, not in this review]"));
    }
}
