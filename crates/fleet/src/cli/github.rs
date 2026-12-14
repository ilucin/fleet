//! `fleet github`: GitHub links — a session follows one pull request, as the bridge host's `gh`
//! account.
//!
//! The bridge lives in the web server of the `github.host` machine (`web/lib/github.mjs`): it
//! polls that account's notifications and types what is for it (a review request, a reply in
//! its review thread, a mention) into the linked session. These commands are its client: they
//! ask this machine's web server, which proxies to that host. The session answers on GitHub
//! with `gh` itself.

use colored::Colorize;
use serde_json::{Value, json};

use crate::cli::slack::{ok_or_err, request};
use crate::core::discovery;
use crate::error::{Error, Result};

fn link_line(l: &Value) -> String {
    let who = l["sessionName"]
        .as_str()
        .or(l["session"].as_str())
        .unwrap_or("?");
    let mut extra = Vec::new();
    if l["asleep"].as_bool() == Some(true) {
        extra.push("asleep".to_string());
    }
    // `sleepsAfter`: what applies (its own keep, else `connections.keep`); older servers send only `keep`.
    match l["sleepsAfter"]
        .as_i64()
        .or(l["keep"].as_i64().filter(|k| *k > 0))
    {
        Some(k) if l["asleep"].as_bool() != Some(true) => {
            extra.push(format!("sleeps after {}", minutes(k)))
        }
        _ => {}
    }
    if let Some(since) = l["heldSince"].as_i64() {
        extra.push(format!(
            "held {} ({})",
            ago(since),
            held_why(l["heldWhy"].as_str())
        ));
    }
    if let Some(n) = l["pending"].as_i64().filter(|n| *n > 0) {
        extra.push(format!("{n} waiting"));
    }
    if let Some(by) = l["startedBy"]["login"].as_str() {
        extra.push(format!("requested by @{by}"));
    }
    format!(
        "{}  {}  {}{}",
        l["id"].as_str().unwrap_or("?").bold(),
        who,
        l["url"].as_str().unwrap_or("?"),
        if extra.is_empty() {
            String::new()
        } else {
            format!("  ({})", extra.join(", "))
        }
    )
}

/// Why a start or wake waits (§ghc.view `heldWhy`, §ghc.spawn-held `why`).
fn held_why(why: Option<&str>) -> &'static str {
    if why == Some("room") {
        "no room"
    } else {
        "heavy load"
    }
}

/// How long since `at` (epoch ms), in whole minutes, hours or days.
fn ago(at: i64) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(at);
    let m = ((now - at).max(0)) / 60_000;
    match m {
        m if m >= 1440 => format!("{}d", m / 1440),
        m if m >= 60 => format!("{}h", m / 60),
        m => format!("{m}m"),
    }
}

/// `held  <repo>#<n>  <for>  (no room | heavy load)` for one held review request.
fn held_line(h: &Value) -> String {
    format!(
        "held  {}#{}  {}  ({})",
        h["repo"].as_str().unwrap_or("?"),
        h["number"].as_i64().unwrap_or(0),
        h["at"].as_i64().map(ago).unwrap_or_else(|| "?".into()),
        held_why(h["why"].as_str())
    )
}

fn minutes(m: i64) -> String {
    match m {
        m if m % 1440 == 0 => format!("{}d", m / 1440),
        m if m % 60 == 0 => format!("{}h", m / 60),
        m => format!("{m}m"),
    }
}

/// `fleet github [list]`.
pub fn list(json: bool) -> Result<()> {
    let (status, v) = request("GET", "/api/github", None)?;
    ok_or_err(&status, &v)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    if v["enabled"].as_bool() != Some(true) {
        let why = v["error"]
            .as_str()
            .unwrap_or("no host runs them — set github.host in the config");
        println!("GitHub connections are off: {why}");
        return Ok(());
    }
    let poll = match v["error"].as_str() {
        Some(e) => format!("{} ({e})", "failing".red()),
        None => "polling".green().to_string(),
    };
    println!(
        "GitHub bridge on {} as @{}: {poll}",
        v["host"].as_str().unwrap_or("?"),
        v["login"].as_str().unwrap_or("?")
    );
    let list = |k: &str| -> Vec<&str> {
        v["spawn"][k]
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    };
    let (from, repos) = (list("from"), list("repos"));
    if !from.is_empty() {
        println!("review requests start sessions from: {}", from.join(", "));
    }
    if !repos.is_empty() {
        println!("review requests start sessions in: {}", repos.join(", "));
    }
    if from.is_empty() && repos.is_empty() {
        println!("review requests start no sessions (github.spawn)");
    }
    if let Some(max) = v["spawn"]["max"].as_i64() {
        let awake = v["awake"]
            .as_i64()
            .map(|n| n.to_string())
            .unwrap_or_else(|| "?".into());
        println!("awake {awake}/{max} (github.spawn.max)");
    }
    for h in v["held"].as_array().into_iter().flatten() {
        println!("{}", held_line(h));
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

/// `fleet github link <pr> [--session <target>] [--task <text>] [--keep <duration>]`.
pub fn link(
    url: &str,
    session: Option<&str>,
    task: Option<&str>,
    keep: Option<&str>,
    json: bool,
) -> Result<()> {
    let mut body = json!({ "url": url });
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
    let (status, v) = request("POST", "/api/github/link", Some(&body))?;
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

/// `fleet github unlink <link>`.
pub fn unlink(id: &str, json: bool) -> Result<()> {
    let (status, v) = request(
        "POST",
        &format!(
            "/api/github/links/{}/unlink",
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

#[cfg(test)]
mod tests {
    use super::*;

    fn ms_ago(min: i64) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            - min * 60_000
    }

    #[test]
    fn held_requests_and_links_say_how_long_and_why() {
        colored::control::set_override(false);
        let h = json!({ "repo": "acme/web", "number": 9, "at": ms_ago(4), "why": "room" });
        assert_eq!(held_line(&h), "held  acme/web#9  4m  (no room)");
        let h = json!({ "repo": "acme/web", "number": 9, "at": ms_ago(130), "why": "load" });
        assert_eq!(held_line(&h), "held  acme/web#9  2h  (heavy load)");
        // An older bridge sends no `why`: heavy load, the only hold it knew.
        assert_eq!(held_why(None), "heavy load");
        let l = json!({
            "id": "gl-0b7e19", "sessionName": "review-web-3", "url": "https://github.com/acme/web/pull/3",
            "asleep": true, "heldSince": ms_ago(2), "heldWhy": "room", "pending": 1,
        });
        assert_eq!(
            link_line(&l),
            "gl-0b7e19  review-web-3  https://github.com/acme/web/pull/3  (asleep, held 2m (no room), 1 waiting)"
        );
    }
}
