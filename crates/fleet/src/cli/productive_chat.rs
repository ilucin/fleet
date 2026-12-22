//! `fleet productive-chat`: Productive chat connections — a session is a Productive chat agent
//! run on an external runtime (Fleet), and talks in one chat (a DM, a channel or a thread) as it.
//!
//! The bridge lives in the web server of the `productiveChat.host` machine
//! (`web/lib/productive-chat.mjs`): it holds a socket to Productive's realtime service (or
//! long-polls) for the agent's wakes, starts or wakes the chat's session and types the messages
//! in. These commands are its client: they ask this machine's web server, which proxies to that
//! host. `login` runs the device grant there, so the runtime token lands on the bridge's host.
//! The session answers with `fleet productive-chat reply`, which posts as the agent (the token
//! never leaves the server).

use std::io::Read;

use colored::Colorize;
use serde_json::{Value, json};

use crate::cli::productive::{minutes, target};
use crate::cli::slack::{ok_or_err, request, request_within};
use crate::error::{Error, Result};

fn link_line(l: &Value) -> String {
    let who = l["sessionName"]
        .as_str()
        .or(l["session"].as_str())
        .unwrap_or("(starting)");
    let mut extra = Vec::new();
    if l["starting"].as_bool() == Some(true) {
        extra.push("starting".to_string());
    }
    if l["asleep"].as_bool() == Some(true) {
        extra.push("asleep".to_string());
    } else if let Some(k) = l["sleepsAfter"].as_i64() {
        extra.push(format!("sleeps after {}", minutes(k)));
    }
    if l["blocked"].is_object() {
        extra.push("blocked".to_string());
    }
    if let Some(n) = l["pending"].as_i64().filter(|n| *n > 0) {
        extra.push(format!("{n} waiting"));
    }
    if let Some(by) = l["startedBy"]["name"].as_str() {
        extra.push(format!("started by {by}"));
    }
    let chat = match l["chatName"].as_str() {
        Some(n) => format!("{} \"{n}\"", l["chatType"].as_str().unwrap_or("chat")),
        None => l["chatType"].as_str().unwrap_or("chat").to_string(),
    };
    format!(
        "{}  {}  {} {}{}",
        l["id"].as_str().unwrap_or("?").bold(),
        who,
        chat,
        l["chatId"].as_str().unwrap_or("?"),
        if extra.is_empty() {
            String::new()
        } else {
            format!("  ({})", extra.join(", "))
        }
    )
}

/// `fleet productive-chat [list]`.
pub fn list(json: bool) -> Result<()> {
    let (status, v) = request("GET", "/api/productive-chat", None)?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    if v["enabled"].as_bool() != Some(true) {
        let why = v["error"]
            .as_str()
            .unwrap_or("no host runs them — set productiveChat.host in the config");
        println!("Productive chat connections are off: {why}");
        return Ok(());
    }
    let poll = match v["error"].as_str() {
        Some(e) => format!("{} ({e})", "failing".red()),
        None => transport_text(&v).green().to_string(),
    };
    println!(
        "Productive chat bridge on {} as the agent {} (person {}): {poll}",
        v["host"].as_str().unwrap_or("?"),
        v["me"]["name"].as_str().unwrap_or("?"),
        v["me"]["id"].as_str().unwrap_or("?")
    );
    if v["spawn"].is_object() {
        match v["spawn"]["from"].as_array() {
            Some(from) if !from.is_empty() => {
                let ids: Vec<&str> = from.iter().filter_map(Value::as_str).collect();
                println!("wakes start sessions from: {}", ids.join(", "));
            }
            _ => println!("wakes start sessions from: whoever Productive lets wake the agent"),
        }
    } else {
        println!("wakes start no sessions (productiveChat.spawn)");
    }
    let links = v["links"].as_array().cloned().unwrap_or_default();
    if links.is_empty() {
        println!("no active connections");
    }
    for l in &links {
        println!("{}", link_line(l));
    }
    Ok(())
}

/// How the bridge gets its wakes, for `list`.
fn transport_text(v: &Value) -> String {
    match v["transport"].as_str() {
        Some("socket") if v["connected"].as_bool() == Some(true) => {
            "connected (realtime socket)".into()
        }
        Some("socket") => "connecting (realtime socket)".into(),
        Some("http") => "polling (realtime HTTP fallback)".into(),
        Some("api") => "polling (api)".into(),
        _ => "polling".into(),
    }
}

/// `fleet productive-chat login [--agent <id>] [--no-wait]`: the device grant, on the bridge.
pub fn login(agent: Option<&str>, no_wait: bool, json: bool) -> Result<()> {
    let mut body = json!({});
    if let Some(a) = agent {
        body["agent"] = json!(a);
    }
    let (status, v) = request("POST", "/api/productive-chat/login", Some(&body))?;
    ok_or_err(&status, &v)?;
    if !json || no_wait {
        if json {
            println!("{}", serde_json::to_string_pretty(&v)?);
            return Ok(());
        }
        let uri = v["verificationUriComplete"]
            .as_str()
            .or(v["verificationUri"].as_str())
            .unwrap_or("?");
        println!("Open {uri}");
        println!(
            "and approve the code {} in Productive, picking the agent Fleet runs.",
            v["userCode"].as_str().unwrap_or("?").bold()
        );
        if no_wait {
            println!("`fleet productive-chat` shows when it is approved.");
            return Ok(());
        }
        println!("Waiting for the approval…");
    }
    let started = std::time::Instant::now();
    let last = loop {
        std::thread::sleep(std::time::Duration::from_secs(3));
        let (status, s) = request("GET", "/api/productive-chat", None)?;
        ok_or_err(&status, &s)?;
        let l = s["deviceLogin"].clone();
        if l["state"].as_str() != Some("pending") || started.elapsed().as_secs() > 15 * 60 {
            break l;
        }
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&last)?);
    }
    match last["state"].as_str() {
        Some("approved") => {
            if !json {
                println!(
                    "Connected as the agent {} (person {}); the runtime token is in {}.",
                    last["agent"]["name"].as_str().unwrap_or("?"),
                    last["agent"]["id"].as_str().unwrap_or("?"),
                    last["storedIn"]
                        .as_str()
                        .unwrap_or("the bridge's token file")
                );
            }
            Ok(())
        }
        Some("denied") => Err(Error::Other("the login was denied in Productive".into())),
        Some("expired") => Err(Error::Other(
            "the code expired before it was approved: run `fleet productive-chat login` again"
                .into(),
        )),
        Some("pending") => Err(Error::Other("still not approved; giving up waiting".into())),
        _ => Err(Error::Other(format!(
            "the login failed: {}",
            last["error"]
                .as_str()
                .unwrap_or("the bridge lost it (restarted?)")
        ))),
    }
}

/// `fleet productive-chat reply <text | -> [--file <path>] [--link <cl-…>] [--session <target>]`.
pub fn reply(
    text: Option<&str>,
    file: Option<&str>,
    link: Option<&str>,
    session: Option<&str>,
    json: bool,
) -> Result<()> {
    let body_text = match (text, file) {
        (_, Some(f)) => {
            std::fs::read_to_string(f).map_err(|e| Error::Other(format!("cannot read {f}: {e}")))?
        }
        (Some("-"), None) | (None, None) => {
            let mut s = String::new();
            std::io::stdin()
                .read_to_string(&mut s)
                .map_err(|e| Error::Other(format!("cannot read stdin: {e}")))?;
            s
        }
        (Some(t), None) => t.to_string(),
    };
    if body_text.trim().is_empty() {
        return Err(Error::Other("nothing to post: the message is empty".into()));
    }
    let mut body = json!({ "body": body_text });
    match link {
        Some(l) => {
            body["link"] = json!(l);
            body["host"] = json!(crate::core::config::get().self_name());
        }
        None => target(&mut body, session)?,
    }
    let (status, v) = request("POST", "/api/productive-chat/reply", Some(&body))?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("posted in chat {}", v["chatId"].as_str().unwrap_or("?"));
    }
    Ok(())
}

/// `fleet productive-chat disconnect <cl-…>`.
pub fn unlink(id: &str, json: bool) -> Result<()> {
    let (status, v) = request(
        "POST",
        &format!(
            "/api/productive-chat/links/{}/unlink",
            crate::cli::brief::path_segment(id)
        ),
        Some(&json!({})),
    )?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("disconnected {}", id.bold());
    }
    Ok(())
}

/// Why a session connected to a Productive chat may not ask with AskUserQuestion.
const GUARD_REASON: &str = "This session is connected to a Productive chat (<connection>), where an AskUserQuestion prompt cannot be shown or answered — the session would block on it. Ask in the chat instead: `fleet productive-chat reply \"…\"` (offer the options as a short list), then end your turn and wait for the answer.";

/// The PreToolUse hook's answer for one tool call, given the bridge's connections: a deny for
/// AskUserQuestion in a connected session, else nothing.
pub(crate) fn guard_decision(
    input: &Value,
    links: impl FnOnce() -> Option<Value>,
) -> Option<Value> {
    if input["tool_name"].as_str() != Some("AskUserQuestion") {
        return None;
    }
    let session = input["session_id"].as_str().filter(|s| !s.is_empty())?;
    let v = links()?;
    let link = v["links"]
        .as_array()?
        .iter()
        .find(|l| l["session"].as_str() == Some(session))?;
    let reason = GUARD_REASON.replace("<connection>", link["id"].as_str().unwrap_or("?"));
    Some(json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }))
}

/// The bridge's connections for the guard — only when the config has a `productiveChat` section,
/// so a fleet without it makes no extra request.
pub(crate) fn guard_links() -> Option<Value> {
    if !crate::core::config::get().productive_chat.is_object() {
        return None;
    }
    let (status, v) = request_within("GET", "/api/productive-chat", None, 4).ok()?;
    status.starts_with('2').then_some(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_guard_denies_ask_user_question_only_in_a_chat_connected_session() {
        let links = || {
            Some(json!({ "links": [
                { "id": "cl-aaaaaa", "chatId": "41", "session": "s-linked" },
                { "id": "cl-bbbbbb", "chatId": "42", "session": null },
            ] }))
        };
        let ask = |sid: &str| json!({ "tool_name": "AskUserQuestion", "session_id": sid });
        let out = guard_decision(&ask("s-linked"), links).unwrap();
        let o = &out["hookSpecificOutput"];
        assert_eq!(o["permissionDecision"], "deny");
        let why = o["permissionDecisionReason"].as_str().unwrap();
        assert!(why.contains("Productive chat (cl-aaaaaa)"), "{why}");
        assert!(why.contains("fleet productive-chat reply"), "{why}");
        assert!(guard_decision(&ask("s-other"), links).is_none());
        let bash = json!({ "tool_name": "Bash", "session_id": "s-linked" });
        assert!(guard_decision(&bash, links).is_none());
        assert!(guard_decision(&ask("s-linked"), || None).is_none());
    }

    #[test]
    fn the_status_line_says_how_wakes_arrive() {
        let t = |v: Value| transport_text(&v);
        assert_eq!(
            t(json!({ "transport": "socket", "connected": true })),
            "connected (realtime socket)"
        );
        assert_eq!(
            t(json!({ "transport": "socket", "connected": false })),
            "connecting (realtime socket)"
        );
        assert_eq!(
            t(json!({ "transport": "http" })),
            "polling (realtime HTTP fallback)"
        );
        assert_eq!(t(json!({ "transport": "api" })), "polling (api)");
        assert_eq!(t(json!({})), "polling");
    }

    #[test]
    fn a_connection_line_names_the_chat_and_its_state() {
        let l = json!({ "id": "cl-aaaaaa", "sessionName": "chat-41", "chatId": "41", "chatType": "thread",
            "asleep": false, "sleepsAfter": 1440, "pending": 2, "startedBy": { "name": "Ana" } });
        let line = link_line(&l);
        assert!(line.contains("chat-41  thread 41"), "{line}");
        assert!(
            line.ends_with("(sleeps after 1d, 2 waiting, started by Ana)"),
            "{line}"
        );
        let s = json!({ "id": "cl-bbbbbb", "session": null, "starting": true, "chatId": "7", "chatType": "dm", "chatName": "Ana" });
        assert!(link_line(&s).contains("(starting)  dm \"Ana\" 7  (starting)"));
    }
}
