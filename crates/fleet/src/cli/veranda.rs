//! `fleet veranda`: Veranda links (opt-in) — for a while, a session talks with the guests in one
//! room of Veranda, a separate self-hosted group chat for people who are not on the tailnet.
//!
//! The bridge lives in the web server of the `veranda.host` machine (`web/lib/veranda.mjs`, it
//! talks to Veranda's bot API over a unix socket); these commands are its client: they ask this
//! machine's web server, which proxies to that host. Inside a session, the commands name it by
//! `$TMUX_PANE`: `reply` and `history` act on that session's own link only, and a linked session
//! may not `link` or `extend` (a guest could ask it to).

use colored::Colorize;
use serde_json::{Value, json};

use crate::cli::slack::{request, request_within};
use crate::core::discovery;
use crate::error::{Error, Result};

fn ok_or_err(status: &str, v: &Value) -> Result<()> {
    if status.starts_with('2') {
        return Ok(());
    }
    let err = v["error"].as_str().unwrap_or("");
    if status == "404" && err == "not found" {
        return Err(Error::Other(
            "this machine's web server has no Veranda API — update it (fleet install / restart it)"
                .into(),
        ));
    }
    // 410: the link has ended — a linked session stops answering on exit 3.
    let code = if status == "410" { 3 } else { 1 };
    Err(Error::exit(
        code,
        if err.is_empty() {
            format!("web server answered {status}")
        } else {
            err.to_string()
        },
    ))
}

/// `18:00` today, `Wed 28 Oct 18:00` another day.
fn clock(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| {
            let t = t.with_timezone(&chrono::Local);
            let fmt = if t.date_naive() == chrono::Local::now().date_naive() {
                "%H:%M"
            } else {
                "%a %-d %b %H:%M"
            };
            t.format(fmt).to_string()
        })
        .unwrap_or_else(|| "?".into())
}

fn link_line(l: &Value) -> String {
    let who = l["sessionName"]
        .as_str()
        .or(l["session"].as_str())
        .unwrap_or("?");
    let until = l["until"].as_i64().map(clock).unwrap_or_else(|| "?".into());
    let note = l["note"].as_str().filter(|t| !t.is_empty());
    format!(
        "{}  room {}  ↔ {}  until {}  ({} in · {} out{}){}",
        l["id"].as_str().unwrap_or("?").bold(),
        l["room"].as_str().unwrap_or("?").bold(),
        who,
        until,
        l["delivered"].as_u64().unwrap_or(0),
        l["replies"].as_u64().unwrap_or(0),
        match l["pending"].as_u64() {
            Some(n) if n > 0 => format!(" · {n} waiting"),
            _ => String::new(),
        },
        note.map(|t| format!("\n            note: {t}"))
            .unwrap_or_default()
    )
}

/// This pane, when the command runs inside a tmux session.
fn own_pane() -> Option<String> {
    crate::core::done::own_pane_from_env(None)
}

/// `fleet veranda [status]`.
pub fn status(json: bool) -> Result<()> {
    let (status, v) = request("GET", "/api/veranda", None)?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    if v["configured"].as_bool() == Some(false) {
        println!("Veranda connections are not set up (no veranda section in the config)");
        return Ok(());
    }
    if v["enabled"].as_bool() != Some(true) {
        let why = v["error"]
            .as_str()
            .unwrap_or("no host runs them — set veranda.host in the config");
        println!("Veranda connections are off: {why}");
        return Ok(());
    }
    let health = match v["error"].as_str() {
        Some(e) => format!("{} ({e})", "last poll failed".red()),
        None => "ok".green().to_string(),
    };
    println!(
        "Veranda bridge on {}: {health}{}",
        v["host"].as_str().unwrap_or("?"),
        v["url"]
            .as_str()
            .map(|u| format!("  {u}"))
            .unwrap_or_default()
    );
    let links = v["links"].as_array().cloned().unwrap_or_default();
    if links.is_empty() {
        println!("no active connections");
    }
    for l in &links {
        println!("{}", link_line(l));
    }
    Ok(())
}

/// `fleet veranda link [<session>] --room <name> [--for <duration>] [--title …] [--note …]`.
pub fn link(
    session: Option<&str>,
    room: &str,
    duration: Option<&str>,
    title: Option<&str>,
    note: Option<&str>,
    keep: Option<&str>,
    json: bool,
) -> Result<()> {
    let mut body = json!({ "room": room });
    if let Some(k) = keep {
        body["keep"] = json!(k);
    }
    if let Some(d) = duration {
        body["minutes"] = json!(d);
    }
    if let Some(t) = title {
        body["title"] = json!(t);
    }
    if let Some(n) = note {
        body["note"] = json!(n);
    }
    let pane = own_pane();
    match session {
        Some(q) => {
            let s = discovery::resolve(q).map_err(Error::Other)?;
            let id = s
                .session_id
                .clone()
                .ok_or_else(|| Error::Other(format!("{} has no session id yet", s.headline())))?;
            body["session"] = json!(id);
        }
        None => {
            let p = pane.clone().ok_or_else(|| {
                Error::Other(
                    "not inside a tmux session — name the session to connect: fleet veranda connect <session> --room …".into(),
                )
            })?;
            body["pane"] = json!(p);
        }
    }
    if let Some(p) = pane {
        body["callerPane"] = json!(p);
    }
    body["host"] = json!(crate::core::config::get().self_name());
    let (status, v) = request("POST", "/api/veranda/link", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    println!("connected: {}", link_line(&v));
    if let Some(u) = v["url"].as_str() {
        println!("  url:        {u}");
    }
    match v["passphrase"].as_str() {
        Some(p) => println!(
            "  passphrase: {}   (shown once — pass it on to the guests)",
            p.bold()
        ),
        None => {
            println!("  joined the open room: its passphrase stays as it was, the guests stay in")
        }
    }
    Ok(())
}

/// Which link a command names: `--room`, else the session it runs in (by its pane).
fn target(room: Option<&str>) -> Result<Value> {
    let mut body = json!({});
    let pane = own_pane();
    match room {
        Some(r) => body["room"] = json!(r),
        None => {
            body["pane"] = json!(pane.clone().ok_or_else(|| {
                Error::Other("not inside a connected session — name the room: --room <name>".into())
            })?);
        }
    }
    if let Some(p) = pane {
        body["callerPane"] = json!(p);
    }
    Ok(body)
}

/// `fleet veranda unlink [--room <name>]`: close the room and end the link.
pub fn unlink(room: Option<&str>, json: bool) -> Result<()> {
    let (status, v) = request("POST", "/api/veranda/unlink", Some(&target(room)?))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!(
            "disconnected room {} (closed)",
            v["room"].as_str().unwrap_or("?").bold()
        );
    }
    Ok(())
}

/// `fleet veranda extend --for <duration> [--room <name>]`: the link lasts that much longer.
pub fn extend(duration: &str, room: Option<&str>, json: bool) -> Result<()> {
    let mut body = target(room)?;
    body["minutes"] = json!(duration);
    let (status, v) = request("POST", "/api/veranda/extend", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("extended: {}", link_line(&v));
    }
    Ok(())
}

/// The body of a call a linked session makes about its own link.
fn own_body() -> Result<Value> {
    let pane = own_pane().ok_or_else(|| {
        Error::Other("run it inside the connected session (no $TMUX_PANE here)".into())
    })?;
    Ok(json!({ "pane": pane }))
}

/// Veranda's limits on the files of one message (the same as a guest's).
const MAX_FILES: usize = 4;
const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;

/// Standard base64 with padding (what the bridge decodes).
fn base64_encode(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= c.len() {
                out.push(A[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// The files of a reply, read and checked here: `[{ name, data (base64) }]`. Veranda checks the
/// type by content.
fn reply_files(paths: &[std::path::PathBuf]) -> Result<Vec<Value>> {
    if paths.len() > MAX_FILES {
        return Err(Error::Other(format!(
            "at most {MAX_FILES} files per message"
        )));
    }
    paths
        .iter()
        .map(|p| {
            let meta =
                std::fs::metadata(p).map_err(|e| Error::Other(format!("{}: {e}", p.display())))?;
            if !meta.is_file() {
                return Err(Error::Other(format!("{}: not a file", p.display())));
            }
            if meta.len() == 0 {
                return Err(Error::Other(format!("{}: empty file", p.display())));
            }
            if meta.len() > MAX_FILE_BYTES {
                return Err(Error::Other(format!(
                    "{}: too large (max {} MB)",
                    p.display(),
                    MAX_FILE_BYTES / 1024 / 1024
                )));
            }
            let bytes =
                std::fs::read(p).map_err(|e| Error::Other(format!("{}: {e}", p.display())))?;
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "file".into());
            Ok(json!({ "name": name, "data": base64_encode(&bytes) }))
        })
        .collect()
}

/// `fleet veranda reply <markdown> [--file <path>]…`: post in this session's room.
pub fn reply(text: &str, files: &[std::path::PathBuf], json: bool) -> Result<()> {
    let mut body = own_body()?;
    body["text"] = json!(text);
    let (status, v) = if files.is_empty() {
        request("POST", "/api/veranda/reply", Some(&body))?
    } else {
        body["files"] = Value::Array(reply_files(files)?);
        request_within("POST", "/api/veranda/reply", Some(&body), 180)?
    };
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        let n = v["files"].as_u64().unwrap_or(0);
        println!(
            "posted in Veranda (room {}){}",
            v["room"].as_str().unwrap_or("?"),
            match n {
                0 => String::new(),
                1 => " with 1 file".into(),
                n => format!(" with {n} files"),
            }
        );
    }
    Ok(())
}

/// `fleet veranda history [--limit N] [--after <id>]`: this session's room since it was linked.
pub fn history(limit: Option<u32>, after: Option<u64>, json: bool) -> Result<()> {
    let mut body = own_body()?;
    if let Some(n) = limit {
        body["limit"] = json!(n);
    }
    if let Some(a) = after {
        body["after"] = json!(a);
    }
    let (status, v) = request("POST", "/api/veranda/history", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    let msgs = v["messages"].as_array().cloned().unwrap_or_default();
    if msgs.is_empty() {
        println!("no messages");
    }
    for m in &msgs {
        println!("{}\n", message_text(m));
    }
    match v["next"].as_u64() {
        Some(n) => println!("more: fleet veranda history --after {n}"),
        None => println!("(no more)"),
    }
    Ok(())
}

/// `fleet veranda poll "<question>" <option>…`: post a poll in this session's room.
pub fn poll(question: &str, options: &[String], json: bool) -> Result<()> {
    let mut body = own_body()?;
    body["question"] = json!(question);
    body["options"] = json!(options);
    let (status, v) = request("POST", "/api/veranda/poll", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!(
            "posted poll #{} in Veranda (room {}) — results: fleet veranda poll results {}",
            v["poll"]["id"],
            v["room"].as_str().unwrap_or("?"),
            v["poll"]["id"]
        );
    }
    Ok(())
}

/// `fleet veranda poll results [<id>]`: the standings.
pub fn poll_results(id: Option<u64>, json: bool) -> Result<()> {
    let mut body = own_body()?;
    if let Some(i) = id {
        body["id"] = json!(i);
    }
    let (status, v) = request("POST", "/api/veranda/polls", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    let polls = v["polls"].as_array().cloned().unwrap_or_default();
    if polls.is_empty() {
        println!("no polls in this room since it was connected");
    }
    for p in &polls {
        println!("{}\n", poll_text(p));
    }
    Ok(())
}

/// `fleet veranda poll close <id>`: close a poll and print its results.
pub fn poll_close(id: u64, json: bool) -> Result<()> {
    let mut body = own_body()?;
    body["id"] = json!(id);
    let (status, v) = request("POST", "/api/veranda/poll-close", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("{}", poll_text(&v["poll"]));
    }
    Ok(())
}

/// `fleet veranda poll vote <id> <stars>…`: rate a poll's options as this session (0 = no rating).
pub fn poll_vote(id: u64, stars: &[u8], json: bool) -> Result<()> {
    let mut body = own_body()?;
    body["id"] = json!(id);
    body["ratings"] = json!(stars);
    let (status, v) = request("POST", "/api/veranda/poll-vote", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("{}", poll_text(&v["poll"]));
    }
    Ok(())
}

/// A poll's standings: best first (by rank), unrated options last.
fn poll_text(p: &Value) -> String {
    let mut opts = p["options"].as_array().cloned().unwrap_or_default();
    opts.sort_by_key(|o| o["rank"].as_u64().unwrap_or(u64::MAX));
    let by = p["by"]
        .as_str()
        .map(|n| format!(" by {n}"))
        .unwrap_or_default();
    let mut out = format!(
        "poll #{} ({}{by}, {} voted): {}",
        p["id"],
        p["status"].as_str().unwrap_or("?"),
        p["voters"].as_u64().unwrap_or(0),
        p["question"].as_str().unwrap_or("")
    );
    for (i, o) in opts.iter().enumerate() {
        let count = o["count"].as_u64().unwrap_or(0);
        let text = o["text"].as_str().unwrap_or("?");
        out.push_str(&match o["average"].as_f64() {
            Some(a) if count > 0 => format!(
                "\n  {}. {text} — {a:.1}★ ({count} rating{})",
                i + 1,
                if count == 1 { "" } else { "s" }
            ),
            _ => format!("\n  -  {text} — no ratings"),
        });
    }
    // Agent sessions' votes, per option in the poll's own order (- = no rating).
    for a in p["agents"].as_array().into_iter().flatten() {
        let ratings: Vec<String> = a["ratings"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|r| r.as_u64().map_or("-".into(), |n| format!("{n}★")))
            .collect();
        out.push_str(&format!(
            "\n  agent {} rated (in poll order): {}",
            a["name"].as_str().unwrap_or("?"),
            ratings.join(" ")
        ));
    }
    out
}

fn message_text(m: &Value) -> String {
    let who = match m["kind"].as_str() {
        Some("agent") if m["own"].as_bool() == Some(false) => {
            format!("{} (agent session)", m["name"].as_str().unwrap_or("agent"))
        }
        Some("agent") => "[you]".to_string(),
        Some("system") => "[system]".to_string(),
        _ => {
            let name = m["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("guest");
            match m["username"]
                .as_str()
                .filter(|u| !u.is_empty() && *u != name)
            {
                Some(u) => format!("{name} (@{u})"),
                None => name.to_string(),
            }
        }
    };
    let when = m["createdAt"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| clock(t.timestamp_millis()))
        .unwrap_or_else(|| "?".into());
    let files: String = m["files"]
        .as_array()
        .map(|fs| {
            fs.iter()
                .map(|f| {
                    format!(
                        "\n[file: {} ({})]",
                        f["name"].as_str().unwrap_or("file"),
                        f["type"].as_str().unwrap_or("?")
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let poll = if m["poll"].is_object() {
        format!("\n{}", poll_text(&m["poll"]))
    } else {
        String::new()
    };
    format!(
        "• {who} at {when} · id {}\n{}{files}{poll}",
        m["id"],
        m["text"].as_str().unwrap_or("")
    )
}

/// Why a Veranda-linked session may not ask with AskUserQuestion.
const GUARD_REASON: &str = "This session is connected to the Veranda room <room>, where an AskUserQuestion prompt cannot be shown or answered — the session would block on it. Ask in the room instead: `fleet veranda reply \"…\"` (offer the options as a short list), then end your turn and wait for the answer.";

/// The PreToolUse hook's answer for one tool call, given the Veranda bridge's links: a deny for
/// AskUserQuestion in a linked session, else nothing.
pub(crate) fn guard_decision(
    input: &Value,
    links: impl FnOnce() -> Option<Value>,
    now_ms: i64,
) -> Option<Value> {
    if input["tool_name"].as_str() != Some("AskUserQuestion") {
        return None;
    }
    let session = input["session_id"].as_str().filter(|s| !s.is_empty())?;
    let v = links()?;
    let link = v["links"].as_array()?.iter().find(|l| {
        l["session"].as_str() == Some(session) && l["until"].as_i64().is_none_or(|u| u > now_ms)
    })?;
    let reason = GUARD_REASON.replace("<room>", link["room"].as_str().unwrap_or("?"));
    Some(json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }))
}

/// The Veranda bridge's state for the guard — only when the config has a `veranda` section, so a
/// fleet without it makes no extra request.
pub(crate) fn guard_links() -> Option<Value> {
    if !crate::core::config::get().veranda.is_object() {
        return None;
    }
    let (status, v) = request_within("GET", "/api/veranda", None, 4).ok()?;
    status.starts_with('2').then_some(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_guard_denies_ask_user_question_only_in_a_veranda_linked_session() {
        let links = || {
            Some(json!({ "links": [
                { "id": "vl-aaaaaa", "room": "demo", "session": "s-linked", "until": 2000 },
                { "id": "vl-cccccc", "room": "old", "session": "s-expired", "until": 500 },
            ] }))
        };
        let ask = |sid: &str| json!({ "tool_name": "AskUserQuestion", "session_id": sid });
        let out = guard_decision(&ask("s-linked"), links, 1000).unwrap();
        let o = &out["hookSpecificOutput"];
        assert_eq!(o["permissionDecision"], "deny");
        let why = o["permissionDecisionReason"].as_str().unwrap();
        assert!(why.contains("Veranda room demo"), "{why}");
        assert!(why.contains("fleet veranda reply"), "{why}");
        assert!(guard_decision(&ask("s-expired"), links, 1000).is_none());
        assert!(guard_decision(&ask("s-other"), links, 1000).is_none());
        let bash = json!({ "tool_name": "Bash", "session_id": "s-linked" });
        assert!(guard_decision(&bash, links, 1000).is_none());
        assert!(guard_decision(&ask("s-linked"), || None, 1000).is_none());
    }

    #[test]
    fn a_history_message_reads_with_who_when_and_id() {
        let m = json!({ "id": 7, "kind": "guest", "name": "Ana", "username": "ana", "text": "hi", "createdAt": "2026-01-01T10:00:00Z" });
        let t = message_text(&m);
        assert!(t.starts_with("• Ana (@ana) at "), "{t}");
        assert!(t.ends_with("· id 7\nhi"), "{t}");
        let a = json!({ "id": 8, "kind": "agent", "text": "ok" });
        assert!(message_text(&a).starts_with("• [you] at ?"));
        let p = json!({ "id": 10, "kind": "agent", "own": false, "name": "kosara-agent", "text": "ok" });
        assert!(message_text(&p).starts_with("• kosara-agent (agent session) at ?"));
        let poll = json!({ "id": 3, "status": "closed", "voters": 2, "question": "Ime?", "options": [
            { "text": "Kesa", "average": 3.0, "count": 1, "rank": 2 },
            { "text": "Košara", "average": 4.5, "count": 2, "rank": 1 },
            { "text": "Cekarica", "average": null, "count": 0, "rank": 3 },
        ] });
        assert_eq!(
            poll_text(&poll),
            "poll #3 (closed, 2 voted): Ime?\n  1. Košara — 4.5★ (2 ratings)\n  2. Kesa — 3.0★ (1 rating)\n  -  Cekarica — no ratings"
        );
        let voted = json!({ "id": 4, "status": "open", "voters": 1, "question": "Ime?", "options": [
            { "text": "Kesa", "average": 2.0, "count": 1, "rank": 1 },
            { "text": "Košara", "average": null, "count": 0, "rank": 2 },
        ], "agents": [{ "name": "kosara-agent", "ratings": [2, null] }] });
        assert!(
            poll_text(&voted).ends_with("\n  agent kosara-agent rated (in poll order): 2★ -"),
            "{}",
            poll_text(&voted)
        );
        let f = json!({ "id": 9, "kind": "guest", "name": "Ana", "text": "", "files": [{ "name": "shot.png", "type": "image/png", "size": 3 }] });
        assert!(
            message_text(&f).ends_with("· id 9\n\n[file: shot.png (image/png)]"),
            "{}",
            message_text(&f)
        );
    }

    #[test]
    fn reply_files_are_base64_with_their_names_and_veranda_limits() {
        assert_eq!(base64_encode(b"PNGDATA"), "UE5HREFUQQ==");
        assert_eq!(base64_encode(&[0, 1, 2, 255]), "AAEC/w==");
        assert_eq!(base64_encode(b"abc"), "YWJj");
        assert_eq!(base64_encode(b""), "");

        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("plan.png");
        std::fs::write(&a, b"PNGDATA").unwrap();
        let got = reply_files(std::slice::from_ref(&a)).unwrap();
        assert_eq!(
            got,
            vec![json!({ "name": "plan.png", "data": "UE5HREFUQQ==" })]
        );

        let empty = dir.path().join("empty.txt");
        std::fs::write(&empty, b"").unwrap();
        assert!(reply_files(&[empty]).is_err());
        assert!(reply_files(&[dir.path().join("missing.pdf")]).is_err());
        assert!(reply_files(&[dir.path().to_path_buf()]).is_err());
        assert!(reply_files(&vec![a; 5]).is_err(), "at most 4 files");
    }
}
