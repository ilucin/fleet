//! `fleet slack`: Slack links — for a while, a session talks with the people in one Slack thread.
//!
//! The bridge lives in the web server of the `slack.host` machine (`web/lib/slack.mjs`, it holds
//! the Slack tokens); these commands are its client: they ask this machine's web server, which
//! proxies to that host. Inside a linked session, `reply` names the session by `$TMUX_PANE`, so
//! the bridge can refuse a reply on a link that belongs to another session.

use std::time::Duration;

use colored::Colorize;
use serde_json::{Value, json};

use crate::cli::brief::{WebAuthHeader, local_web_base};
use crate::core::{discovery, hosts};
use crate::error::{Error, Result};

/// `curl` to this machine's web server: `(status, body)`. No HTTP client in the crate (see
/// `brief::regenerate_command`).
pub(crate) fn request(method: &str, path: &str, body: Option<&Value>) -> Result<(String, Value)> {
    request_within(method, path, body, 40)
}

/// `request` with its own time limit (a file comes back whole).
pub(crate) fn request_within(
    method: &str,
    path: &str,
    body: Option<&Value>,
    secs: u64,
) -> Result<(String, Value)> {
    let base = local_web_base();
    let url = format!("{base}{path}");
    let mut c = std::process::Command::new("curl");
    c.args([
        "-sS",
        "--max-time",
        &secs.to_string(),
        "-X",
        method,
        "-w",
        "\n%{http_code}",
    ]);
    if body.is_some() {
        c.args([
            "-H",
            "Content-Type: application/json",
            "--data-binary",
            "@-",
        ]);
    }
    let auth = WebAuthHeader::new();
    if let Some(a) = &auth {
        a.apply(&mut c);
    }
    c.arg(&url);
    if hosts::dry_run() {
        println!("{}", hosts::display_command(&c));
        return Ok(("200".into(), Value::Null));
    }
    let input = body.map(|b| b.to_string());
    let got = hosts::capture_input(
        c,
        input.as_deref().map(str::as_bytes),
        Duration::from_secs(secs + 5),
    )
    .map_err(|e| {
        Error::Other(format!(
            "{e} — curl is needed for `fleet slack`, `fleet github` and `fleet productive`"
        ))
    })?;
    let unreachable = || {
        Error::Other(format!(
            "cannot reach the web server at {base} — Slack, GitHub and Productive connections run in it (start it: fleet web serve)"
        ))
    };
    if got.code != Some(0) {
        return Err(unreachable());
    }
    let (text, status) = got
        .stdout
        .trim_end()
        .rsplit_once('\n')
        .map(|(b, s)| (b.to_string(), s.trim().to_string()))
        .unwrap_or_else(|| (String::new(), got.stdout.trim().to_string()));
    if status == "000" {
        return Err(unreachable());
    }
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok((status, v))
}

pub(crate) fn ok_or_err(status: &str, v: &Value) -> Result<()> {
    if status.starts_with('2') {
        return Ok(());
    }
    let err = v["error"].as_str().unwrap_or("");
    if status == "404" && err == "not found" {
        return Err(Error::Other(
            "this machine's web server has no Slack API — update it (fleet install / restart it)"
                .into(),
        ));
    }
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

/// `18:00` today, `Wed 28 Oct 18:00` another day (a link lasts up to a week, or has no end).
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
    let until = l["until"]
        .as_i64()
        .map(clock)
        .unwrap_or_else(|| "disconnected".into());
    let task = l["task"].as_str().filter(|t| !t.is_empty());
    let place = match l["dm"]["name"].as_str() {
        Some(name) => format!("DM with {name}"),
        None => l["permalink"].as_str().unwrap_or("").to_string(),
    };
    // Asleep (its session is closed; the next message wakes it), else when it will sleep.
    let sleep = if l["asleep"].as_bool() == Some(true) {
        "  asleep".to_string()
    } else {
        match l["sleepsAfter"].as_i64() {
            Some(m) if m % 1440 == 0 => format!("  sleeps after {}d idle", m / 1440),
            Some(m) if m % 60 == 0 => format!("  sleeps after {}h idle", m / 60),
            Some(m) => format!("  sleeps after {m}m idle"),
            None => String::new(),
        }
    };
    format!(
        "{}  {}  until {}  {}{}  {}{}",
        l["id"].as_str().unwrap_or("?").bold(),
        who,
        until,
        l["mode"].as_str().unwrap_or("mention"),
        sleep,
        place,
        task.map(|t| format!("\n            task: {t}"))
            .unwrap_or_default()
    )
}

/// `fleet slack [list]`.
pub fn list(json: bool) -> Result<()> {
    let (status, v) = request("GET", "/api/slack", None)?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    if v["enabled"].as_bool() != Some(true) {
        let why = v["error"]
            .as_str()
            .unwrap_or("no host runs them — set slack.host in the config");
        println!("Slack connections are off: {why}");
        return Ok(());
    }
    let socket = if v["socket"]["connected"].as_bool() == Some(true) {
        "connected".green().to_string()
    } else {
        format!(
            "{} ({})",
            "not connected".red(),
            v["socket"]["error"].as_str().unwrap_or("starting")
        )
    };
    println!(
        "Slack bridge on {}: {socket}",
        v["host"].as_str().unwrap_or("?")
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

/// `fleet slack link <url | @person> --for <duration> [--session <target>] [--task <text>]` — a
/// person is resolved by the bridge (the app's DM with them).
pub fn link(
    url: &str,
    duration: &str,
    session: Option<&str>,
    task: Option<&str>,
    proactive: bool,
    keep: Option<&str>,
    json: bool,
) -> Result<()> {
    let mode = if proactive { "proactive" } else { "mention" };
    let mut body = json!({ "url": url, "minutes": duration, "mode": mode });
    if let Some(t) = task {
        body["task"] = json!(t);
    }
    if let Some(k) = keep {
        body["keep"] = json!(k);
    }
    match session {
        Some(q) => {
            let s = discovery::resolve(q).map_err(Error::Other)?;
            let id = s
                .session_id
                .clone()
                .ok_or_else(|| Error::Other(format!("{} has no session id yet", s.headline())))?;
            body["session"] = json!(id);
            from_pane(&mut body);
        }
        None => {
            let pane = crate::core::done::own_pane_from_env(None).ok_or_else(|| {
                Error::Other(
                    "not inside a tmux session — name the session to connect: --session <target>"
                        .into(),
                )
            })?;
            body["pane"] = json!(pane);
        }
    }
    body["host"] = json!(crate::core::config::get().self_name());
    let (status, v) = request("POST", "/api/slack/link", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        let verb = if v["renewed"].as_bool() == Some(true) {
            "renewed"
        } else {
            "connected"
        };
        println!("{verb}: {}", link_line(&v));
    }
    Ok(())
}

/// `fleet slack unlink <link>`.
pub fn unlink(id: &str, json: bool) -> Result<()> {
    let (status, v) = request(
        "POST",
        &format!(
            "/api/slack/links/{}/unlink",
            crate::cli::brief::path_segment(id)
        ),
        Some(&unlink_body()),
    )?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("disconnected {}", id.bold());
    }
    Ok(())
}

/// The body of a disconnect: from inside a session, its pane and host (the bridge lets a session a
/// Slack mention started end only its own connections: plain §slack.self-disconnect).
fn unlink_body() -> Value {
    let mut body = json!({});
    from_pane(&mut body);
    if body.get("fromPane").is_some() {
        body["host"] = json!(crate::core::config::get().self_name());
    }
    body
}

/// The blocks of a `--blocks` file: a JSON array of Block Kit blocks, or an object with a
/// `blocks` array (a chat.postMessage payload). The bridge checks each block; Slack the rest.
fn blocks_of(path: &str, raw: &str) -> Result<Value> {
    let v: Value = serde_json::from_str(raw)
        .map_err(|e| Error::Other(format!("--blocks {path}: not JSON ({e})")))?;
    let blocks = match v {
        Value::Array(_) => v,
        Value::Object(mut o) => o.remove("blocks").unwrap_or(Value::Null),
        _ => Value::Null,
    };
    if !blocks.is_array() {
        return Err(Error::Other(format!(
            "--blocks {path}: expected an array of Block Kit blocks, or an object with a `blocks` array"
        )));
    }
    Ok(blocks)
}

/// `fleet slack reply <link> <text> [--thread <ts>] [--blocks <file>]`: post in the linked thread.
pub fn reply(
    id: &str,
    text: &str,
    thread: Option<&str>,
    blocks: Option<&str>,
    anyway: bool,
    json: bool,
) -> Result<()> {
    let mut body = json!({ "link": id, "text": text });
    if anyway {
        body["anyway"] = json!(true);
    }
    if let Some(t) = thread {
        body["thread"] = json!(t);
    }
    if let Some(path) = blocks {
        let raw = std::fs::read_to_string(path)
            .map_err(|e| Error::Other(format!("--blocks {path}: cannot read ({e})")))?;
        body["blocks"] = blocks_of(path, &raw)?;
    }
    if let Some(pane) = crate::core::done::own_pane_from_env(None) {
        body["pane"] = json!(pane);
    }
    let (status, v) = request("POST", "/api/slack/reply", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        // The new message's ts: what a later `--thread` or a reply in its own thread needs.
        let ts = v["ts"].as_str().unwrap_or("?");
        println!("posted in Slack ({id}), ts {ts}");
        if let Some(url) = v["permalink"].as_str() {
            println!("{url}");
        }
    }
    Ok(())
}

/// `fleet slack invite <link> <person>...`: add people to the connected conversation's channel.
pub fn invite(id: &str, people: &[String], json: bool) -> Result<()> {
    let mut body = json!({ "link": id, "people": people });
    if let Some(pane) = crate::core::done::own_pane_from_env(None) {
        body["pane"] = json!(pane);
    }
    let (status, v) = request("POST", "/api/slack/invite", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        for p in v["people"].as_array().into_iter().flatten() {
            let name = p["name"].as_str().unwrap_or("?");
            let user = p["user"].as_str().unwrap_or("?");
            let what = if p["invited"].as_bool() == Some(true) {
                "invited"
            } else {
                "already in the channel"
            };
            println!("{what}: {name} ({user}) ({id})");
        }
    }
    Ok(())
}

/// `fleet slack react <link> <ts> <emoji> [--remove]`: an emoji reaction on a message there.
pub fn react(id: &str, ts: &str, emoji: &str, remove: bool, json: bool) -> Result<()> {
    let mut body = json!({ "link": id, "ts": ts, "emoji": emoji, "remove": remove });
    if let Some(pane) = crate::core::done::own_pane_from_env(None) {
        body["pane"] = json!(pane);
    }
    let (status, v) = request("POST", "/api/slack/react", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        let name = v["emoji"].as_str().unwrap_or(emoji);
        let verb = if remove { "removed" } else { "reacted" };
        println!("{verb} :{name}: on {ts} ({id})");
    }
    Ok(())
}

/// The body of a read: the link, and this session's pane (the bridge refuses another session's link).
fn read_body(id: &str) -> Value {
    let mut body = json!({ "link": id });
    if let Some(pane) = crate::core::done::own_pane_from_env(None) {
        body["pane"] = json!(pane);
    }
    body
}

/// `1792777175.569809` → `Wed 28 Oct 18:00` (or `18:00` today).
fn ts_clock(ts: &str) -> String {
    ts.parse::<f64>()
        .map(|s| clock((s * 1000.0) as i64))
        .unwrap_or_else(|_| "?".into())
}

fn human_size(n: u64) -> String {
    match n {
        n if n >= 1024 * 1024 => format!("{:.1} MB", n as f64 / 1024.0 / 1024.0),
        n if n >= 1024 => format!("{} KB", n / 1024),
        n => format!("{n} B"),
    }
}

/// One message of a read, as the session reads it: who (name, id, owner / you / app), when, its
/// ts, its thread, the text, its files.
fn message_text(m: &Value, in_thread: bool) -> String {
    let ts = m["ts"].as_str().unwrap_or("?");
    let mut who = m["name"].as_str().unwrap_or("someone").to_string();
    if let Some(u) = m["user"].as_str() {
        who.push_str(&format!(" ({u}"));
        if m["owner"].as_bool() == Some(true) {
            who.push_str(", the owner of this session");
        }
        who.push(')');
    }
    if let Some(s) = m["session"].as_str() {
        who.push_str(&format!(" [session \"{s}\", another session on this app]"));
    } else if m["you"].as_bool() == Some(true) {
        who.push_str(" [you]");
    } else if m["bot"].as_bool() == Some(true) {
        who.push_str(" [app]");
    }
    let mut head = format!("• {who} at {} · ts {ts}", ts_clock(ts));
    let replies = m["replies"].as_u64().unwrap_or(0);
    if !in_thread && replies > 0 {
        head.push_str(&format!(
            " · {replies} repl{} (fleet slack thread … {ts})",
            if replies == 1 { "y" } else { "ies" }
        ));
    }
    if !in_thread && let Some(t) = m["threadTs"].as_str().filter(|t| *t != ts) {
        head.push_str(&format!(" · in thread {t}"));
    }
    if let Some(st) = m["subtype"].as_str().filter(|s| *s != "file_share") {
        head.push_str(&format!(" · {st}"));
    }
    let mut out = format!("{head}\n{}", m["text"].as_str().unwrap_or(""));
    for f in m["files"].as_array().into_iter().flatten() {
        out.push_str(&format!(
            "\n  [file {} · {}{}{}]",
            f["id"].as_str().unwrap_or("?"),
            f["name"].as_str().unwrap_or("?"),
            f["mimetype"]
                .as_str()
                .map(|t| format!(" · {t}"))
                .unwrap_or_default(),
            f["size"]
                .as_u64()
                .map(|n| format!(" · {}", human_size(n)))
                .unwrap_or_default()
        ));
    }
    out
}

/// A page of messages, oldest first, and how to get the next one.
fn print_page(v: &Value, next: &str) {
    let in_thread = v["order"].as_str() == Some("oldest first");
    let mut msgs = v["messages"].as_array().cloned().unwrap_or_default();
    if !in_thread {
        msgs.reverse(); // Slack pages a channel newest first; read it top-down
    }
    if msgs.is_empty() {
        println!("no messages");
    }
    for m in &msgs {
        println!("{}\n", message_text(m, in_thread));
    }
    // Both page back in time: a channel to older messages, a thread to earlier replies (Slack
    // starts a thread at its latest replies and repeats its first message on every page).
    match v["nextCursor"].as_str().filter(|c| !c.is_empty()) {
        Some(c) => println!("older: {next} --cursor {c}"),
        None => println!("(no more)"),
    }
}

/// `fleet slack history <link>`: the linked conversation, a page at a time (a thread link: its thread).
pub fn history(
    id: &str,
    limit: Option<u32>,
    cursor: Option<&str>,
    oldest: Option<&str>,
    latest: Option<&str>,
    json: bool,
) -> Result<()> {
    let mut body = read_body(id);
    if let Some(n) = limit {
        body["limit"] = json!(n);
    }
    for (k, v) in [("cursor", cursor), ("oldest", oldest), ("latest", latest)] {
        if let Some(v) = v {
            body[k] = json!(v);
        }
    }
    let (status, v) = request("POST", "/api/slack/history", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        print_page(&v, &format!("fleet slack history {id}"));
    }
    Ok(())
}

/// `fleet slack thread <link> <ts>`: one thread of the linked conversation.
pub fn thread(
    id: &str,
    ts: &str,
    limit: Option<u32>,
    cursor: Option<&str>,
    json: bool,
) -> Result<()> {
    let mut body = read_body(id);
    body["ts"] = json!(ts);
    if let Some(n) = limit {
        body["limit"] = json!(n);
    }
    if let Some(c) = cursor {
        body["cursor"] = json!(c);
    }
    let (status, v) = request("POST", "/api/slack/thread", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        print_page(&v, &format!("fleet slack thread {id} {ts}"));
    }
    Ok(())
}

/// The head of a `read`: which conversation, and for a private one who may see it and who in the
/// connected conversation may not — above the messages, so it is read before them.
fn read_banner(v: &Value) -> String {
    let c = &v["conversation"];
    let name = c["name"]
        .as_str()
        .map(|n| format!("#{n}"))
        .unwrap_or_else(|| c["id"].as_str().unwrap_or("?").to_string());
    let names = |list: &Value, total: u64| {
        let shown: Vec<String> = list
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|p| {
                        format!(
                            "{} ({})",
                            p["name"].as_str().unwrap_or("?"),
                            p["user"].as_str().unwrap_or("?")
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        let more = total.saturating_sub(shown.len() as u64);
        let mut s = shown.join(", ");
        if more > 0 {
            s.push_str(&format!(" (+{more} more)"));
        }
        s
    };
    match c["kind"].as_str().unwrap_or("public") {
        "public" => format!("public channel {name} — anyone in the workspace may read it\n"),
        kind => {
            let what = match kind {
                "dm" => "DM".to_string(),
                "group-dm" => "group DM".to_string(),
                _ => format!("channel {name}"),
            };
            let total = c["memberCount"].as_u64().unwrap_or(0);
            let mut out = format!(
                "PRIVATE {what} — what follows is for its {total} members only: {}\n",
                names(&c["members"], total)
            );
            let a = &v["audience"];
            let missing = a["missing"].as_u64().unwrap_or(0);
            if missing == 0 {
                out.push_str("Everyone in the connected conversation is a member.\n");
            } else {
                out.push_str(&format!(
                    "In the connected conversation but not members ({missing}): {}\n",
                    names(&a["notMembers"], missing)
                ));
                out.push_str(
                    "Its content stays out of the connected conversation: say only that it exists and where, or ask the person who asked.\n",
                );
            }
            format!("{}", out.trim_end().yellow().bold()) + "\n"
        }
    }
}

/// `fleet slack read <link> <target>`: another conversation the app is in, by link, name, id or mention.
pub fn read(
    id: &str,
    url: &str,
    limit: Option<u32>,
    cursor: Option<&str>,
    json: bool,
) -> Result<()> {
    let mut body = read_body(id);
    body["target"] = json!(url);
    if let Some(n) = limit {
        body["limit"] = json!(n);
    }
    if let Some(c) = cursor {
        body["cursor"] = json!(c);
    }
    let (status, v) = request("POST", "/api/slack/read", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("{}", read_banner(&v));
        print_page(&v, &format!("fleet slack read {id} {url}"));
    }
    Ok(())
}

/// A file name safe to write: no path, no control characters.
fn safe_name(name: &str) -> String {
    let n: String = name
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let n = n.trim_start_matches('.').trim();
    if n.is_empty() {
        "file".into()
    } else {
        n.into()
    }
}

/// Standard base64 (what the bridge sends) → bytes.
fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b'\n' | b'\r' => continue,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// `fleet slack file <link> <file-id> [-o <path>]`: a file shared in the linked conversation, saved
/// here (default: a temp dir) — the path is printed.
pub fn file(id: &str, file_id: &str, out: Option<&str>, json: bool) -> Result<()> {
    let mut body = read_body(id);
    body["file"] = json!(file_id);
    let (status, v) = request_within("POST", "/api/slack/file", Some(&body), 120)?;
    ok_or_err(&status, &v)?;
    if hosts::dry_run() {
        return Ok(());
    }
    let bytes = v["data"]
        .as_str()
        .and_then(base64_decode)
        .ok_or_else(|| Error::Other("the web server sent no file".into()))?;
    let name = safe_name(v["name"].as_str().unwrap_or(file_id));
    let path = match out {
        Some(o) if std::path::Path::new(o).is_dir() => std::path::Path::new(o).join(&name),
        Some(o) => std::path::PathBuf::from(o),
        None => {
            let dir = std::env::temp_dir().join("fleet-slack");
            std::fs::create_dir_all(&dir)?;
            dir.join(format!("{file_id}-{name}"))
        }
    };
    std::fs::write(&path, &bytes)?;
    if json {
        let mut meta = v.clone();
        meta.as_object_mut().map(|o| o.remove("data"));
        meta["path"] = json!(path.display().to_string());
        println!("{}", serde_json::to_string_pretty(&meta)?);
    } else {
        println!(
            "{} ({}, {})",
            path.display(),
            v["mimetype"].as_str().unwrap_or("file"),
            human_size(bytes.len() as u64)
        );
    }
    Ok(())
}

/// Why a linked session may not ask with AskUserQuestion: Slack cannot show the prompt, and the
/// session would sit on it while the thread waits.
const GUARD_REASON: &str = "This session is connected to Slack, where an AskUserQuestion prompt cannot be shown or answered — the session would block on it. Ask in the thread instead: `fleet slack reply <connection> \"…\"` (offer the options as a short list; mention the owner if the question is for them), then end your turn and wait for the answer.";

/// The active link of `session_id` in a `GET /api/slack` body, if any.
fn active_link_of<'a>(v: &'a Value, session_id: &str, now_ms: i64) -> Option<&'a Value> {
    v["links"].as_array()?.iter().find(|l| {
        l["session"].as_str() == Some(session_id)
            && l["until"].as_i64().is_none_or(|until| until > now_ms)
    })
}

/// The PreToolUse hook's answer for one tool call (`input`: the hook's stdin), given the bridge's
/// links: a deny for AskUserQuestion in a linked session, else nothing.
fn guard_decision(
    input: &Value,
    links: impl FnOnce() -> Option<Value>,
    now_ms: i64,
) -> Option<Value> {
    if input["tool_name"].as_str() != Some("AskUserQuestion") {
        return None;
    }
    let session = input["session_id"].as_str().filter(|s| !s.is_empty())?;
    let v = links()?;
    let link = active_link_of(&v, session, now_ms)?;
    let reason = GUARD_REASON.replace(
        "<connection>",
        link["id"].as_str().unwrap_or("<connection>"),
    );
    Some(json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }))
}

/// `fleet slack guard` (also `fleet veranda guard`): a Claude Code PreToolUse hook (matcher
/// `AskUserQuestion`). It denies the prompt while the session is linked to Slack and tells it to
/// ask in the thread — or, with a `veranda` section in the config, while it is linked to a
/// Veranda room, and tells it to ask there; with a `productiveChat` section, the same for a
/// session connected to a Productive chat. Fails open: no web server, no bridge or bad input lets
/// the call through — a hook must never wedge a session.
pub fn guard() -> Result<()> {
    use std::io::Read;
    let mut raw = String::new();
    if std::io::stdin().read_to_string(&mut raw).is_err() {
        return Ok(());
    }
    let Ok(input) = serde_json::from_str::<Value>(&raw) else {
        return Ok(());
    };
    let links = || {
        let (status, v) = request_within("GET", "/api/slack", None, 4).ok()?;
        status.starts_with('2').then_some(v)
    };
    let now = chrono::Utc::now().timestamp_millis();
    let out = guard_decision(&input, links, now)
        .or_else(|| {
            crate::cli::veranda::guard_decision(&input, crate::cli::veranda::guard_links, now)
        })
        .or_else(|| {
            crate::cli::productive_chat::guard_decision(
                &input,
                crate::cli::productive_chat::guard_links,
            )
        });
    if let Some(out) = out {
        println!("{out}");
    }
    Ok(())
}

/// `fleet spawn --slack <url> --slack-for <duration>`: the link a new session starts with.
pub struct SpawnLink {
    pub url: String,
    pub duration: String,
    pub task: Option<String>,
    pub proactive: bool,
    /// The connection's `keep` (`0`, i.e. forever, for a resident bot); `None`: the bridge's default.
    pub keep: Option<String>,
    /// The resident bot whose connection this is: a takeover of it starts that bot again.
    pub bot: Option<String>,
}

impl SpawnLink {
    /// The `POST /api/slack/link` body for this link; `target` names the session.
    fn body(&self, target: Value, first: &str) -> Value {
        let mut body = json!({
            "url": self.url,
            "minutes": self.duration,
            "mode": if self.proactive { "proactive" } else { "mention" },
            "first": first,
            "host": crate::core::config::get().self_name(),
        });
        if let (Value::Object(b), Value::Object(t)) = (&mut body, target) {
            b.extend(t);
        }
        if let Some(t) = &self.task {
            body["task"] = json!(t);
        }
        if let Some(k) = &self.keep {
            body["keep"] = json!(k);
        }
        if let Some(b) = &self.bot {
            body["bot"] = json!(b);
        }
        from_pane(&mut body);
        body
    }
}

/// `fromPane` on a connect made from inside a session: the bridge limits a session a Slack mention
/// started to its own channel (plain §slack.self-connect), whichever session it connects.
fn from_pane(body: &mut Value) {
    if let Some(pane) = crate::core::done::own_pane_from_env(None) {
        body["fromPane"] = json!(pane);
    }
}

/// Before a linked spawn opens anything: this machine runs the bridge (only its own sessions
/// can be linked).
pub fn check_linkable() -> Result<()> {
    let (status, v) = request("GET", "/api/slack", None)?;
    ok_or_err(&status, &v)?;
    let me = crate::core::config::get().self_name();
    match v["host"].as_str() {
        _ if v["enabled"].as_bool() != Some(true) => Err(Error::Other(format!(
            "Slack connections are off: {}",
            v["error"]
                .as_str()
                .unwrap_or("set slack.host in the config")
        ))),
        Some(h) if h != me => Err(Error::Other(format!(
            "only sessions on {h} can be connected to Slack — spawn there: fleet -H {h} spawn …"
        ))),
        _ => Ok(()),
    }
}

/// Link the session just started in tmux session `tmux`, retrying until it has registered with a
/// session id; `first` (its prompt) goes in with the link's intro.
pub fn link_spawned(tmux: &str, link: &SpawnLink, first: &str) -> Result<()> {
    let body = link.body(json!({ "tmuxSession": tmux }), first);
    let deadline = std::time::Instant::now() + Duration::from_secs(45);
    loop {
        let (status, v) = request("POST", "/api/slack/link", Some(&body))?;
        // 404: not listed yet, 409: no session id yet — but not a place another session holds.
        let pending = (status == "404" || status == "409")
            && v["error"].as_str() != Some("not found")
            && !held(&v);
        if pending && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_secs(1));
            continue;
        }
        ok_or_err(&status, &v).map_err(|e| {
            Error::Other(format!(
                "{tmux} started, but connecting it to Slack failed: {e} — its prompt was not sent"
            ))
        })?;
        println!("connected: {}", link_line(&v));
        return Ok(());
    }
}

/// The bridge's answer refused a link because another session holds that place (§slack.one-per-place).
pub fn held(v: &Value) -> bool {
    v["error"].as_str().is_some_and(|e| e.contains(HELD_MARK))
}

/// What the bridge says when a place is held (web/lib/slack.mjs `HELD_MARK`).
const HELD_MARK: &str = "is already connected to";

/// The bridge's active links (`GET /api/slack`); `None` when it can't be asked.
pub fn active_links() -> Option<Vec<Value>> {
    let (status, v) = request("GET", "/api/slack", None).ok()?;
    links_of(&status, &v)
}

/// The links of a `GET /api/slack` answer; `None` when it failed or says Slack is off here
/// (`enabled: false`: no bridge runs, or the web's `slack` feature is switched off), so a resident
/// bot neither starts a session nor tries to connect one again.
fn links_of(status: &str, v: &Value) -> Option<Vec<Value>> {
    if !status.starts_with('2') || v["enabled"] == Value::Bool(false) {
        return None;
    }
    Some(v["links"].as_array().cloned().unwrap_or_default())
}

/// Link an already running session (`session_id`) to `link.url` again, `first` going in with the
/// link's intro — a resident bot's session that lost its link.
pub fn relink_session(session_id: &str, link: &SpawnLink, first: &str) -> Result<Value> {
    let body = link.body(json!({ "session": session_id }), first);
    let (status, v) = request("POST", "/api/slack/link", Some(&body))?;
    ok_or_err(&status, &v)?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_of_an_answer_that_says_slack_is_off_is_none() {
        let on = json!({ "enabled": true, "links": [{ "id": "sl-aaaaaa" }] });
        assert_eq!(links_of("200", &on).map(|l| l.len()), Some(1));
        // An older server without `enabled`: its links.
        assert_eq!(links_of("200", &json!({ "links": [] })), Some(vec![]));
        let off = json!({ "enabled": false, "links": [], "error": "Slack is switched off (web.features.slack)" });
        assert_eq!(links_of("200", &off), None);
        assert_eq!(links_of("502", &on), None);
    }

    #[test]
    fn the_guard_denies_ask_user_question_only_in_a_linked_session() {
        let links = || {
            Some(json!({ "links": [
                { "id": "sl-aaaaaa", "session": "s-linked", "until": 2000 },
                { "id": "sl-bbbbbb", "session": "s-forever", "until": null },
                { "id": "sl-cccccc", "session": "s-expired", "until": 500 },
            ] }))
        };
        let ask = |sid: &str| json!({ "tool_name": "AskUserQuestion", "session_id": sid });
        let out = guard_decision(&ask("s-linked"), links, 1000).unwrap();
        let o = &out["hookSpecificOutput"];
        assert_eq!(o["permissionDecision"], "deny");
        assert!(
            o["permissionDecisionReason"]
                .as_str()
                .unwrap()
                .contains("fleet slack reply sl-aaaaaa")
        );
        assert!(guard_decision(&ask("s-forever"), links, 1000).is_some());
        assert!(guard_decision(&ask("s-expired"), links, 1000).is_none());
        assert!(guard_decision(&ask("s-other"), links, 1000).is_none());
        let bash = json!({ "tool_name": "Bash", "session_id": "s-linked" });
        assert!(guard_decision(&bash, links, 1000).is_none());
        // No bridge to ask: the call goes through.
        assert!(guard_decision(&ask("s-linked"), || None, 1000).is_none());
    }

    #[test]
    fn a_spawn_link_body_carries_keep_only_when_set() {
        let mut l = SpawnLink {
            url: "https://x.slack.com/archives/C1".into(),
            duration: "forever".into(),
            task: Some("t".into()),
            proactive: true,
            keep: None,
            bot: None,
        };
        let b = l.body(json!({ "session": "s-1" }), "hi");
        assert_eq!(b["session"], "s-1");
        assert_eq!(b["mode"], "proactive");
        assert_eq!(b["first"], "hi");
        assert_eq!(b["task"], "t");
        assert!(b.get("keep").is_none());
        assert!(b.get("bot").is_none());
        l.keep = Some("0".into());
        l.bot = Some("desk".into());
        let b = l.body(json!({ "tmuxSession": "bot-x" }), "hi");
        assert_eq!(b["tmuxSession"], "bot-x");
        assert_eq!(b["keep"], "0");
        assert_eq!(b["bot"], "desk");
    }

    #[test]
    fn blocks_come_from_an_array_or_a_post_message_payload() {
        let arr = blocks_of("f", r#"[{"type":"divider"}]"#).unwrap();
        assert_eq!(arr, json!([{ "type": "divider" }]));
        let payload = r#"{"channel":"C1","text":"x","blocks":[{"type":"divider"}]}"#;
        assert_eq!(blocks_of("f", payload).unwrap(), arr);
        for bad in [
            r#"{"text":"x"}"#,
            r#""divider""#,
            r#"{"blocks":{"type":"divider"}}"#,
        ] {
            let e = blocks_of("f", bad).unwrap_err().to_string();
            assert!(
                e.contains("expected an array of Block Kit blocks"),
                "{bad}: {e}"
            );
        }
        assert!(
            blocks_of("f", "nope")
                .unwrap_err()
                .to_string()
                .contains("not JSON")
        );
    }

    #[test]
    fn base64_round_trips_what_node_sends() {
        assert_eq!(base64_decode("UE5HREFUQQ==").unwrap(), b"PNGDATA");
        assert_eq!(base64_decode("AAEC/w==").unwrap(), vec![0, 1, 2, 255]);
        assert_eq!(base64_decode("").unwrap(), Vec::<u8>::new());
        assert!(base64_decode("no*pe").is_none());
    }

    #[test]
    fn file_names_cannot_leave_the_directory() {
        assert_eq!(safe_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_name("plan.png"), "plan.png");
        assert_eq!(safe_name("..."), "file");
    }

    #[test]
    fn a_private_read_is_headed_by_its_members_and_who_cannot_see_it() {
        let v = json!({
            "conversation": { "id": "G1", "name": "team-x", "kind": "private", "memberCount": 3,
                "members": [{ "user": "U1", "name": "Ana" }, { "user": "U2", "name": "Bo" }] },
            "audience": { "connected": "C9", "missing": 2, "notMembers": [{ "user": "U7", "name": "Cid" }] },
        });
        let b = read_banner(&v);
        assert!(b.contains("PRIVATE channel #team-x"), "{b}");
        assert!(
            b.contains("for its 3 members only: Ana (U1), Bo (U2) (+1 more)"),
            "{b}"
        );
        assert!(b.contains("not members (2): Cid (U7) (+1 more)"), "{b}");
        assert!(b.contains("stays out of the connected conversation"), "{b}");
        let all = json!({ "conversation": { "kind": "private", "name": "x", "memberCount": 1, "members": [] },
            "audience": { "missing": 0, "notMembers": [] } });
        assert!(read_banner(&all).contains("Everyone in the connected conversation is a member"));
        let public = json!({ "conversation": { "kind": "public", "name": "general" } });
        assert!(read_banner(&public).starts_with("public channel #general"));
    }

    #[test]
    fn a_message_reads_with_who_when_replies_and_files() {
        let m = json!({ "ts": "1792777100.000001", "user": "U1", "name": "Alex", "owner": false, "you": false, "bot": false,
            "text": "plan", "replies": 2, "threadTs": "1792777100.000001",
            "files": [{ "id": "F01", "name": "plan.png", "mimetype": "image/png", "size": 2048 }] });
        let t = message_text(&m, false);
        assert!(t.starts_with("• Alex (U1) at "), "{t}");
        assert!(
            t.contains("· 2 replies (fleet slack thread … 1792777100.000001)"),
            "{t}"
        );
        assert!(
            t.ends_with("plan\n  [file F01 · plan.png · image/png · 2 KB]"),
            "{t}"
        );
        assert!(!message_text(&m, true).contains("replies"));
    }
}
