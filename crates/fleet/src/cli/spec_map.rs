//! `fleet spec-map <session>`: print a reviewed session's spec map, or (`--annotate`) write its
//! agent layer — both through this machine's web server, which builds the graph and keeps the
//! layer (core::spec_map; plain/internal/core/spec-map.plain). The command an enrich session runs.

use std::io::Read;
use std::time::Duration;

use serde_json::Value;

use crate::cli::brief::{WebAuthHeader, local_web_base};
use crate::core::config;
use crate::core::hosts;
use crate::core::spec_map;
use crate::error::{Error, Result};

pub struct Args {
    pub session: String,
    pub root: Option<String>,
    pub pr: Option<String>,
    pub json: bool,
    /// a file with the patch, `-` for stdin
    pub annotate: Option<String>,
    pub author: Option<String>,
    /// only what the change touched
    pub changed: bool,
    /// only this node and its neighbourhood
    pub node: Option<String>,
    pub depth: usize,
}

/// Print, but a closed pipe (`| head`) ends quietly instead of panicking.
fn out(text: &str) -> Result<()> {
    use std::io::Write;
    let mut so = std::io::stdout().lock();
    match so.write_all(text.as_bytes()).and_then(|()| so.flush()) {
        Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        r => Ok(r?),
    }
}

/// This process's own session id (the pane it runs in), for `author`.
fn own_session_id() -> Option<String> {
    let rows = crate::core::discovery::discover();
    let pane = crate::core::done::own_pane_from_env(Some(&rows))?;
    crate::core::done::session_in(&rows, &pane)?
        .session_id
        .clone()
        .filter(|s| !s.is_empty())
}

pub fn run(a: Args) -> Result<()> {
    if !spec_map::valid_session(&a.session) {
        return Err(Error::Other(format!(
            "{} is not a session id (the full id, or a unique prefix of at least 8 characters)",
            a.session
        )));
    }
    let base = local_web_base();
    let me = config::get().self_name();
    let write = a.annotate.is_some();
    let url = spec_map::url(
        &base,
        &me,
        &a.session,
        write,
        a.root.as_deref(),
        a.pr.as_deref(),
    );
    let mut input = None;
    if let Some(src) = &a.annotate {
        let mut patch = String::new();
        if src == "-" {
            std::io::stdin().read_to_string(&mut patch)?;
        } else {
            patch = std::fs::read_to_string(crate::core::tools::expand_tilde(src))
                .map_err(|e| Error::Other(format!("cannot read {src}: {e}")))?;
        }
        let author = match a.author.clone().or_else(own_session_id) {
            Some(x) => x,
            None => {
                return Err(Error::Other(
                    "cannot tell which session this is (not in a fleet tmux pane): pass --author <your session id>, or put \"author\" in the patch".into(),
                ));
            }
        };
        input = Some(spec_map::with_author(&patch, &author).map_err(Error::Other)?);
    }
    let mut c = std::process::Command::new("curl");
    c.args(["-sS", "--max-time", "90", "-w", "\n%{http_code}"]);
    if input.is_some() {
        c.args([
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--data-binary",
            "@-",
        ]);
    }
    c.arg(&url);
    let auth = WebAuthHeader::new();
    if let Some(h) = &auth {
        h.apply(&mut c);
    }
    if hosts::dry_run() {
        out(&format!("{}\n", hosts::display_command(&c)))?;
        return Ok(());
    }
    let got = hosts::capture_input(
        c,
        input.as_deref().map(str::as_bytes),
        Duration::from_secs(95),
    )
    .map_err(|e| Error::Other(format!("{e} — curl is needed for fleet spec-map")))?;
    let unreachable = || {
        Error::Other(format!(
            "cannot reach the web server at {base} — the spec map is built by it (start it: fleet web serve; or set hosts.{me}.web)"
        ))
    };
    if got.code != Some(0) {
        return Err(unreachable());
    }
    let (body, status) = got
        .stdout
        .trim_end()
        .rsplit_once('\n')
        .map(|(b, s)| (b.to_string(), s.trim().to_string()))
        .unwrap_or_else(|| (String::new(), got.stdout.trim().to_string()));
    if status == "000" {
        return Err(unreachable());
    }
    let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    if status != "200" {
        let err = v["error"].as_str().unwrap_or(body.trim());
        return Err(Error::Other(format!("spec map ({status}): {err}")));
    }
    let v = if write {
        v
    } else {
        spec_map::filter(&v, a.changed, a.node.as_deref(), a.depth).map_err(Error::Other)?
    };
    if a.json {
        out(&format!("{}\n", serde_json::to_string_pretty(&v)?))?;
    } else if write {
        let c = &v["counts"];
        let mut o = format!(
            "saved (rev {}, {} changed): the layer holds {} groups, {} nodes, {} edges, {} notes",
            v["rev"].as_u64().unwrap_or(0),
            v["changed"].as_u64().unwrap_or(0),
            c["groups"].as_u64().unwrap_or(0),
            c["nodes"].as_u64().unwrap_or(0),
            c["edges"].as_u64().unwrap_or(0),
            c["notes"].as_u64().unwrap_or(0),
        );
        o.push('\n');
        for d in v["dangling"].as_array().into_iter().flatten() {
            let missing: Vec<&str> = d["missing"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            o.push_str(&format!(
                "  not drawn: {} {} points at {} — not in the map\n",
                d["type"].as_str().unwrap_or(""),
                d["id"].as_str().unwrap_or(""),
                missing.join(", ")
            ));
        }
        out(&o)?;
    } else {
        out(&spec_map::render(&v))?;
    }
    Ok(())
}
