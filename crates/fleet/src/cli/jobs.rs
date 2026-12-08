//! `fleet jobs`: scheduled agent sessions (see `core::jobs`) — list, show, run now, the
//! launchd tick that fires them, pause/resume, and the service itself.

use std::path::Path;

use chrono::{DateTime, Local, TimeZone};
use colored::Colorize;
use serde_json::{Value, json};

use crate::cli::commands::clean_model;
use crate::cli::render::{ago, home_rel};
use crate::cli::web::{self, ServiceOpts};
use crate::core::backend::{self, Prompt};
use crate::core::config;
use crate::core::discovery::{self, Backend, Session};
use crate::core::gh_watch::{self, Branch, Fetched, Tracked, WatchError, WatchState};
use crate::core::jobs::{self, Due, Job, PromptSrc, Run, Settings, Subject, Tag};
use crate::core::tools;
use crate::error::{Error, Result};

pub const LAUNCHD_LABEL: &str = "fleet.jobs";
pub const SERVICE_LOG: &str = "Library/Logs/fleet.jobs.log";
/// A session is closed by `keep` only once it has also been quiet this long — someone
/// may have picked the conversation up.
const QUIET_BEFORE_CLOSE_MS: i64 = 3600 * 1000;

/// A triggered run's session name when the bot sets no `sessionName`.
const DEFAULT_SESSION_NAME: &str = "{bot} {branch}";
/// A triggered run's prompt when the bot sets none.
const DEFAULT_TRIGGER_PROMPT: &str = "New branch {branch} in {repo} (head {sha}): {url}";

fn warn_problems(s: &Settings) {
    for p in &s.problems {
        eprintln!("{} {p}", "warning:".yellow());
    }
}

fn job<'a>(s: &'a Settings, name: &str) -> Result<&'a Job> {
    s.get(name).ok_or_else(|| {
        let names: Vec<&str> = s.jobs.iter().map(|j| j.name.as_str()).collect();
        Error::Other(if names.is_empty() {
            format!("no bot `{name}` — none configured (config `bots`)")
        } else {
            format!("no bot `{name}` — configured: {}", names.join(", "))
        })
    })
}

fn local(ms: i64) -> DateTime<Local> {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Local::now)
}

pub(crate) fn when(t: DateTime<Local>) -> String {
    let now = Local::now();
    if t.date_naive() == now.date_naive() {
        t.format("today %H:%M").to_string()
    } else if t.date_naive() == now.date_naive().succ_opt().unwrap_or_default() {
        t.format("tomorrow %H:%M").to_string()
    } else {
        t.format("%a %d.%m. %H:%M").to_string()
    }
}

/// The live sessions of a job, from one discovery pass.
fn live_of<'a>(rows: &'a [Session], job: &str) -> Vec<&'a Session> {
    rows.iter()
        .filter(|r| r.origin.as_ref().is_some_and(|o| o.job == job))
        .collect()
}

fn job_json(j: &Job, st: &jobs::JobState, rows: &[Session], runs: usize) -> Value {
    let live: Vec<Value> = live_of(rows, &j.name)
        .into_iter()
        .map(|r| {
            json!({
                "run": r.origin.as_ref().map(|o| o.run.clone()),
                "sessionId": r.session_id,
                "tmuxSession": r.tmux_session,
                "status": r.status,
                "title": r.headline(),
            })
        })
        .collect();
    let prompt = match &j.prompt {
        PromptSrc::None => json!(null),
        PromptSrc::Inline(p) => json!({ "inline": p }),
        PromptSrc::File(f) => json!({ "file": f }),
    };
    let take = st.runs.len().saturating_sub(runs);
    json!({
        "name": j.name,
        "schedule": j.schedule,
        "scheduleText": j.trigger_text(),
        "on": match (&j.github, &j.slack) {
            (Some(g), _) => json!({ "github": {
                "repo": g.repo, "branch": g.branch, "every": g.every, "backfill": g.backfill,
            } }),
            (None, Some(sl)) => json!({ "slack": {
                "channel": sl.url, "channelId": sl.channel, "mode": sl.mode, "task": sl.task,
            } }),
            (None, None) if j.always => json!({ "always": {} }),
            (None, None) => Value::Null,
        },
        "sessionName": j.session_name,
        "github": st.github,
        "enabled": j.enabled,
        "dir": j.dir,
        "harness": j.harness.id(),
        "model": j.model,
        "command": j.command,
        "keep": j.keep,
        "closeDone": j.close_done,
        "pull": j.pull,
        "prompt": prompt,
        "nextRun": j.enabled.then(|| j.next_run(Local::now()).map(|t| t.timestamp_millis())).flatten(),
        "lastSlot": st.last_slot,
        "runs": st.runs[take..].iter().rev().collect::<Vec<&Run>>(),
        "live": live,
        // An `on.always` resident's own session (§bots.always), never one it spawned.
        "resident": j.always.then(|| always_session(j, st, rows)).flatten().map(|s| json!({
            "sessionId": s.session_id,
            "tmuxSession": s.tmux_session,
            "status": s.status,
        })),
    })
}

/// `fleet jobs [list]`.
pub fn list(json_out: bool) -> Result<()> {
    let s = Settings::load();
    warn_problems(&s);
    let rows = if s.jobs.is_empty() {
        Vec::new()
    } else {
        discovery::discover()
    };
    if json_out {
        let v: Vec<Value> = s
            .jobs
            .iter()
            .map(|j| job_json(j, &jobs::load_state(&j.name), &rows, 1))
            .collect();
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    if s.jobs.is_empty() {
        println!(
            "no bots — add one under `bots` in {}",
            home_rel(&config::path().display().to_string())
        );
        return Ok(());
    }
    let now = Local::now();
    let mut links: Option<Option<Vec<Value>>> = None;
    for j in &s.jobs {
        let st = jobs::load_state(&j.name);
        let next = if !j.enabled {
            "paused".into()
        } else if let Some(on) = &j.slack {
            resident_words(
                j,
                on,
                links.get_or_insert_with(crate::cli::slack::active_links),
            )
        } else if j.always {
            always_words(always_session(j, &st, &rows))
        } else if j.github.is_some() {
            poll_words(st.github.as_ref())
        } else {
            j.next_run(now).map(when).unwrap_or_else(|| "never".into())
        };
        let last = st
            .runs
            .last()
            .map(|r| format!("{} {}", r.outcome, ago(Some(r.started_at))))
            .unwrap_or_else(|| "never ran".into());
        let live = live_of(&rows, &j.name);
        let busy = live.iter().filter(|r| r.status == "busy").count();
        let waiting = live.iter().filter(|r| r.status == "waiting").count();
        let mut live_s = format!("{} live", live.len());
        if busy + waiting > 0 {
            live_s.push_str(&format!(" ({busy} working, {waiting} need you)"));
        }
        let name = if j.enabled {
            j.name.bold()
        } else {
            j.name.dimmed()
        };
        let next_label = if j.is_resident() {
            "now "
        } else if j.github.is_some() {
            "poll"
        } else {
            "next"
        };
        println!(
            "{:<24} {:<28} {next_label} {:<18} last {:<20} {}",
            name,
            j.trigger_text(),
            next,
            last,
            live_s.dimmed()
        );
        if let Some(w) = &st.github {
            print_branches(w, &st, &rows, "    ", false);
        }
    }
    Ok(())
}

/// `fleet jobs show <name>`.
pub fn show(name: &str, json_out: bool) -> Result<()> {
    let s = Settings::load();
    warn_problems(&s);
    let j = job(&s, name)?;
    let st = jobs::load_state(&j.name);
    let rows = discovery::discover();
    if json_out {
        let v = job_json(j, &st, &rows, jobs::KEEP_RUNS);
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    println!(
        "{}  {}",
        j.name.bold(),
        if j.enabled {
            "enabled".green()
        } else {
            "paused".yellow()
        }
    );
    if let Some(on) = &j.slack {
        let links = crate::cli::slack::active_links();
        println!("  trigger   {}", on.describe());
        println!("  channel   {}", on.url);
        println!("  now       {}", resident_words(j, on, &links));
        println!(
            "  session   {}",
            j.session_name.as_deref().unwrap_or(&j.name)
        );
        if let Some(t) = &on.task {
            println!("  task      {}", crate::cli::render::fit(t, 80));
        }
    }
    if j.always {
        println!("  trigger   Always on");
        println!(
            "  now       {}",
            always_words(always_session(j, &st, &rows))
        );
        println!(
            "  session   {}",
            j.session_name.as_deref().unwrap_or(&j.name)
        );
    }
    match &j.github {
        _ if j.is_resident() => {}
        Some(g) => {
            println!(
                "  trigger   {} (every {})",
                g.describe(),
                crate::cli::repos::span(g.every)
            );
            println!("  polled    {}", poll_words(st.github.as_ref()));
            println!(
                "  session   {}",
                j.session_name.as_deref().unwrap_or(DEFAULT_SESSION_NAME)
            );
        }
        None => println!(
            "  schedule  {}  ({})  next: {}",
            j.trigger_text(),
            j.schedule,
            j.next_run(Local::now())
                .map(when)
                .unwrap_or_else(|| "never".into())
        ),
    }
    println!(
        "  dir       {}{}",
        j.dir,
        if j.pull {
            "  (pulled before each run)"
        } else {
            ""
        }
    );
    match &j.prompt {
        PromptSrc::None => println!("  prompt    (none)"),
        PromptSrc::Inline(p) => println!("  prompt    {}", crate::cli::render::fit(p, 80)),
        PromptSrc::File(f) => println!("  prompt    {f}"),
    }
    let launcher = j.command.clone().unwrap_or_else(|| j.harness.command());
    println!(
        "  launcher  {}{}",
        launcher,
        j.model
            .as_deref()
            .map(|m| format!(" --model {m}"))
            .unwrap_or_default()
    );
    if let Some(g) = &j.gh_identity {
        println!("  github    as {g} (ghIdentity)");
    }
    println!(
        "  keep      {}",
        j.keep
            .map(crate::cli::repos::span)
            .unwrap_or_else(|| "never".into())
    );
    println!(
        "  close     {}",
        j.close_done
            .map(|d| format!("{} after done", crate::cli::repos::span(d)))
            .unwrap_or_else(|| "never when done".into())
    );
    if let Some(w) = &st.github {
        println!("\n  branches");
        print_branches(w, &st, &rows, "    ", true);
    }
    if st.runs.is_empty() {
        println!("\n  never ran");
        return Ok(());
    }
    println!();
    for r in st.runs.iter().rev().take(10) {
        let outcome = match r.outcome.as_str() {
            "spawned" => r.outcome.green(),
            "failed" => r.outcome.red(),
            _ => r.outcome.yellow(),
        };
        let about = r
            .subject
            .as_ref()
            .map(|s| {
                let gone = if s.gone_at.is_some() {
                    ", branch gone"
                } else {
                    ""
                };
                format!("  ({}{gone})", s.branch)
            })
            .unwrap_or_default();
        println!(
            "  {}  {:<8} {}{}{}",
            r.id.bold(),
            r.trigger.dimmed(),
            outcome,
            r.reason
                .as_deref()
                .map(|x| format!(" — {x}"))
                .unwrap_or_default(),
            about.dimmed()
        );
        if let Some(p) = &r.pull {
            match &p.warning {
                Some(w) => println!("    {} {}", "! not pulled:".yellow(), w),
                None if p.pulled > 0 => {
                    println!("    {}", format!("pulled {} commits", p.pulled).dimmed())
                }
                None => {}
            }
        }
        for sess in &r.sessions {
            let live: Vec<&Session> = rows
                .iter()
                .filter(|x| x.tmux_session.as_deref() == Some(sess.tmux_session.as_str()))
                .collect();
            let state = match (live.first(), sess.closed_at) {
                (Some(x), _) => x.status.clone(),
                (None, Some(_)) => "closed".into(),
                (None, None) => "gone".into(),
            };
            let indent = if sess.parent.is_some() {
                "      └ "
            } else {
                "    · "
            };
            println!("{indent}{:<32} {}", sess.tmux_session, state.dimmed());
        }
    }
    Ok(())
}

/// Whether any session of `job` is still working (a new run would overlap it).
fn busy_reason(rows: &[Session], job: &str) -> Option<String> {
    let busy: Vec<String> = live_of(rows, job)
        .into_iter()
        .filter(|r| r.status == "busy")
        .filter_map(|r| r.tmux_session.clone())
        .collect();
    (!busy.is_empty()).then(|| format!("still working: {}", busy.join(", ")))
}

fn push_run(job: &str, run: Run) -> Result<()> {
    let mut st = jobs::load_state(job);
    st.runs.push(run);
    jobs::save_state(job, &st)
}

fn read_prompt(j: &Job) -> std::result::Result<String, String> {
    match &j.prompt {
        PromptSrc::None => Ok(String::new()),
        PromptSrc::Inline(p) => Ok(p.clone()),
        PromptSrc::File(f) => {
            let path = tools::expand_tilde(f);
            std::fs::read_to_string(&path)
                .map(|t| strip_frontmatter(&t).to_string())
                .map_err(|e| format!("cannot read promptFile {f}: {e}"))
        }
    }
}

/// The recipe's prompt with a run's task (`bots run --prompt`) after it.
fn with_task(base: &str, task: &str) -> String {
    let base = base.trim_end();
    if base.is_empty() {
        return task.to_string();
    }
    format!("{base}\n\n{task}")
}

/// A prompt file may be a note with YAML frontmatter (`---` … `---`): the agent gets the body.
fn strip_frontmatter(text: &str) -> &str {
    let Some(rest) = text.strip_prefix("---\n") else {
        return text;
    };
    match rest.find("\n---\n") {
        Some(end) => rest[end + 5..].trim_start_matches('\n'),
        None => text,
    }
}

/// Start one run of `j` now: its record first (so the spawn lands in it), then the session.
/// `branch`: the branch a GitHub trigger starts it for — `{branch}` & co. in the prompt and the
/// session name are filled from it, and the run records it as its `subject`.
fn start(j: &Job, trigger: &str, slot: Option<i64>, branch: Option<&Branch>) -> Result<Run> {
    let now = Local::now();
    let id = match branch {
        Some(b) => jobs::trigger_run_id(now, &b.name),
        None => jobs::run_id(now, trigger != "schedule"),
    };
    let repo = j
        .github
        .as_ref()
        .map(|g| g.repo.as_str())
        .unwrap_or_default();
    let mut run = Run {
        id: id.clone(),
        trigger: trigger.into(),
        started_at: now.timestamp_millis(),
        slot,
        outcome: "spawned".into(),
        subject: branch.map(|b| Subject {
            kind: "branch".into(),
            repo: repo.into(),
            branch: b.name.clone(),
            sha: b.sha.clone(),
            url: gh_watch::render("{url}", &j.name, repo, b),
            gone_at: None,
        }),
        ..Default::default()
    };
    let fail = |mut run: Run, why: String| -> Result<Run> {
        run.outcome = "failed".into();
        run.reason = Some(why.clone());
        let mut st = jobs::load_state(&j.name);
        match st.runs.iter_mut().rev().find(|r| r.id == run.id) {
            Some(r) => {
                r.outcome = run.outcome.clone();
                r.reason = run.reason.clone();
            }
            None => st.runs.push(run.clone()),
        }
        jobs::save_state(&j.name, &st)?;
        Err(Error::Other(format!("{}: {why}", j.name)))
    };
    let dir = tools::expand_tilde(&j.dir);
    if !Path::new(&dir).is_dir() {
        return fail(run, format!("dir does not exist: {}", j.dir));
    }
    let model = match j.model.as_deref().map(clean_model).transpose() {
        Ok(m) => m.flatten(),
        Err(e) => return fail(run, e.to_string()),
    };
    // `pull: true`: before the prompt is read — a promptFile in `dir` is read fresh.
    let pull_note = if j.pull && !crate::core::hosts::dry_run() {
        let p = jobs::pull_dir(Path::new(&dir));
        let note = p
            .warning
            .as_deref()
            .map(|w| jobs::pull_warning_line(&j.dir, w));
        run.pull = Some(p);
        note
    } else {
        None
    };
    let text = match read_prompt(j) {
        Ok(t) => t,
        Err(e) => return fail(run, e),
    };
    let text = match branch {
        Some(b) if text.trim().is_empty() => {
            gh_watch::render(DEFAULT_TRIGGER_PROMPT, &j.name, repo, b)
        }
        Some(b) => gh_watch::render(&text, &j.name, repo, b),
        None => text,
    };
    let text = match pull_note {
        Some(n) if !text.trim().is_empty() => format!("{n}\n\n{text}"),
        _ => text,
    };
    // A bot session closes itself once its work is done and nothing waits on the user.
    // …but a resident's session stays: it has no work that ends.
    let text = if text.trim().is_empty() || j.is_resident() {
        text
    } else {
        crate::core::done::with_bot_instruction(&text)
    };
    let prompt_file = jobs::prompt_path(&j.name, &id);
    if !text.trim().is_empty() {
        if let Some(d) = prompt_file.parent() {
            std::fs::create_dir_all(d)?;
        }
        std::fs::write(&prompt_file, &text)?;
        run.prompt_file = Some(tools::tildify(&prompt_file.display().to_string()));
    }
    let tag = Tag {
        run: format!("{}/{id}", j.name),
        command: j.command.clone(),
    };
    // At its subscription's limit → the fallback harness (core::fallback), with that harness's
    // own command and default model; both at the limit → held, before the run is recorded.
    let mut harness = j.harness;
    let mut model = model;
    crate::core::fallback::apply(&mut harness, &mut model, crate::core::fallback::Ctx::Bot)
        .map_err(|e| Error::Other(format!("{}: {e}", j.name)))?;
    let command = if harness == j.harness {
        j.command.clone()
    } else {
        None
    };
    let launcher = harness.with_defaults(
        command
            .as_deref()
            .map(String::from)
            .unwrap_or_else(|| harness.command())
            .as_str(),
        model.as_deref(),
    );
    let launcher =
        match crate::core::gh_identity::wrap(&launcher, harness, j.gh_identity.as_deref()) {
            Ok(l) => l,
            Err(e) => return fail(run, e.to_string()),
        };
    let name = match branch {
        Some(b) => session_name_for(j, b),
        None if j.is_resident() => j.session_name.clone().unwrap_or_else(|| j.name.clone()),
        None => jobs::session_name(&j.name, &id),
    };
    let path_s = prompt_file.display().to_string();
    // A resident starts with no prompt: it goes in with the connection's intro, so the session never
    // works on it before it knows it is in Slack (as `fleet spawn --slack`).
    let prompt = if run.prompt_file.is_some() && j.slack.is_none() {
        Prompt::File(&path_s)
    } else {
        Prompt::None
    };
    if crate::core::hosts::dry_run() {
        let line = backend::launch_command(&dir, prompt, Some(&name), &launcher, harness);
        if j.pull {
            println!(
                "dry-run: would pull {} first (fetch, fast-forward only)",
                j.dir
            );
        }
        println!("dry-run: would start {} ({}): {line}", j.name, tag.run);
        if let Some(on) = j.slack.as_ref().filter(|_| trigger != "takeover") {
            println!("dry-run: then link it to {} for good ({})", on.url, on.mode);
        }
        return Ok(run);
    }
    if let Err(e) = crate::core::config::get().ensure_spawn_allowed() {
        return fail(run, e.to_string());
    }
    // A busy host (core::load): refused before the run is recorded — not a failed run.
    crate::core::load::ensure_not_busy().map_err(|e| Error::Other(format!("{}: {e}", j.name)))?;
    // A takeover is not connected here: the bridge that asked for it moves its connection.
    let link = j.slack.as_ref().filter(|_| trigger != "takeover");
    if link.is_some()
        && let Err(e) = crate::cli::slack::check_linkable()
    {
        return fail(run, e.to_string());
    }
    push_run(&j.name, run.clone())?;
    match backend::spawn_tagged(
        Backend::Tmux,
        &dir,
        prompt,
        Some(&name),
        None,
        false,
        &launcher,
        harness,
        Some(&tag),
    ) {
        Ok((_, tmux)) => {
            if let Some(on) = link {
                let linked = tmux
                    .ok_or_else(|| Error::Other("the session has no tmux session to link".into()))
                    .and_then(|t| {
                        crate::cli::slack::link_spawned(&t, &resident_link(j, on), &text)
                    });
                if let Err(e) = linked {
                    return fail(run, e.to_string());
                }
            }
            Ok(jobs::load_state(&j.name)
                .runs
                .into_iter()
                .rev()
                .find(|r| r.id == id)
                .unwrap_or(run))
        }
        Err(e) => fail(run, e.to_string()),
    }
}

// --- residents (on.slack, on.always) ------------------------------------------------

/// After a resident's start, the next one waits this long: the session may still be registering,
/// and a failing bridge is not hammered every minute.
const RESIDENT_RETRY_MS: i64 = 5 * 60 * 1000;

/// The task a resident's connection carries: `on.slack.task`, else the default.
fn resident_task(j: &Job, on: &jobs::SlackOn) -> String {
    on.task.clone().unwrap_or_else(|| {
        format!(
            "You are the resident {} bot of this channel: follow the instructions that come with this message.",
            j.name
        )
    })
}

/// The Slack connection a resident's session gets: its channel, for good, marked as this bot's.
fn resident_link(j: &Job, on: &jobs::SlackOn) -> crate::cli::slack::SpawnLink {
    crate::cli::slack::SpawnLink {
        url: on.url.clone(),
        duration: "forever".into(),
        task: Some(resident_task(j, on)),
        proactive: on.mode == "proactive",
        // `keep: forever` (`0` on the wire, which bridges of every version read): never put to
        // sleep, and brought back at once when its session is gone.
        keep: Some("0".into()),
        bot: Some(j.name.clone()),
    }
}

/// The active connection of the resident's channel as a whole channel: a bridge holds at most one
/// per place (§slack.one-per-place), whoever's it is.
fn channel_link<'a>(on: &jobs::SlackOn, links: &'a [Value]) -> Option<&'a Value> {
    links
        .iter()
        .find(|l| l["channel"].as_str() == Some(on.channel.as_str()) && l["threadTs"].is_null())
}

fn link_id(l: &Value) -> &str {
    l["id"].as_str().unwrap_or("?")
}

/// What a resident (`on.slack`) is doing now, in a few words. Its connection is the resident: the
/// session behind it is the bridge's to keep (wake, takeover).
fn resident_words(j: &Job, on: &jobs::SlackOn, links: &Option<Vec<Value>>) -> String {
    let Some(ls) = links else {
        return "link unknown".into();
    };
    match channel_link(on, ls) {
        None => "not linked".into(),
        Some(l) if l["bot"].as_str() == Some(j.name.as_str()) => {
            let id = link_id(l);
            if !l["waking"].is_null() {
                format!("linked {id}, waking")
            } else if l["asleep"].as_bool() == Some(true) {
                format!("linked {id}, asleep")
            } else {
                format!("linked {id}")
            }
        }
        Some(l) => format!(
            "channel held by {} ({})",
            link_id(l),
            l["sessionName"]
                .as_str()
                .or(l["session"].as_str())
                .unwrap_or("?")
        ),
    }
}

/// What a resident's (`on.slack`) tick does, from the bridge's active connections.
#[derive(Debug, PartialEq)]
enum ResidentStep {
    /// Its connection is active (live, asleep or waking: the bridge keeps that session), or another
    /// session holds the channel (`fleet hosts` says so; a person decides).
    Nothing,
    /// No connection to the channel: start a session and connect it.
    Start,
    /// A connection from before connections knew their bot, which is this bot's: mark it so.
    Claim(String),
}

fn resident_step(j: &Job, on: &jobs::SlackOn, links: &[Value]) -> ResidentStep {
    let Some(l) = channel_link(on, links) else {
        return ResidentStep::Start;
    };
    if !l["bot"].is_null() {
        return ResidentStep::Nothing;
    }
    // Its task is the bot's: no other session gets it (a session the bot spawned carries the bot's
    // tag, so the tag would not do).
    let sid = l["session"].as_str().unwrap_or_default();
    let mine = l["task"].as_str() == Some(resident_task(j, on).as_str());
    if mine && !sid.is_empty() && !sid.starts_with("pid-") {
        ResidentStep::Claim(sid.to_string())
    } else {
        ResidentStep::Nothing
    }
}

/// An `on.always` resident's own session: the one the state names (`resident`), else the first
/// session of the newest run that has it live. Never a session it spawned: those carry the bot's
/// tag too, but its runs record them with a parent.
fn always_session<'a>(j: &Job, st: &jobs::JobState, rows: &'a [Session]) -> Option<&'a Session> {
    let mine = live_of(rows, &j.name);
    if let Some(sid) = &st.resident
        && let Some(s) = mine
            .iter()
            .find(|s| s.session_id.as_deref() == Some(sid.as_str()))
    {
        return Some(s);
    }
    st.runs.iter().rev().find_map(|r| {
        let root = r.sessions.iter().find(|x| x.parent.is_none())?;
        mine.iter().copied().find(|s| {
            s.origin.as_ref().is_some_and(|o| o.run == r.id)
                && s.tmux_session.as_deref() == Some(root.tmux_session.as_str())
        })
    })
}

/// What an `on.always` resident is doing now, in a few words.
fn always_words(own: Option<&Session>) -> String {
    match own {
        None => "no session".into(),
        Some(s) => format!("live, {}", s.status),
    }
}

/// One tick of a resident: `on.slack`, start a session when its channel has no connection (the
/// bridge keeps the session of one that has); `on.always`, start one when its own is not live.
/// Never a second one. → whether it started (or failed to start) one.
fn resident_tick(j: &Job, quiet: bool, rows: &mut Option<Vec<Session>>) -> Result<(bool, usize)> {
    if !j.enabled || !j.is_resident() {
        return Ok((false, 0));
    }
    let now_ms = Local::now().timestamp_millis();
    let mut st = jobs::load_state(&j.name);
    if st
        .runs
        .last()
        .is_some_and(|r| r.trigger != "takeover" && now_ms - r.started_at < RESIDENT_RETRY_MS)
    {
        return Ok((false, 0));
    }
    let Some(on) = &j.slack else {
        let all = rows.get_or_insert_with(discovery::discover);
        if let Some(s) = always_session(j, &st, all) {
            let sid = s.session_id.clone().filter(|x| !x.starts_with("pid-"));
            if sid.is_some() && sid != st.resident {
                st.resident = sid;
                jobs::save_state(&j.name, &st)?;
            }
            return Ok((false, 0));
        }
        if st.resident.take().is_some() {
            jobs::save_state(&j.name, &st)?;
        }
        return Ok(started(j, quiet, start(j, "resident", None, None)));
    };
    let Some(links) = crate::cli::slack::active_links() else {
        return Ok((false, 0)); // no bridge to ask: nothing to decide on
    };
    match resident_step(j, on, &links) {
        ResidentStep::Nothing => Ok((false, 0)),
        ResidentStep::Start => Ok(started(j, quiet, start(j, "resident", None, None))),
        ResidentStep::Claim(sid) => {
            match crate::cli::slack::relink_session(&sid, &resident_link(j, on), "") {
                Ok(v) => {
                    log(
                        quiet,
                        &format!("{}: {} is its connection now", j.name, link_id(&v)),
                    );
                    Ok((false, 0))
                }
                Err(e) => {
                    log(
                        quiet,
                        &format!("{}: claiming its connection failed — {e}", j.name),
                    );
                    Ok((false, 1))
                }
            }
        }
    }
}

/// A resident's start, logged → (started, failures).
fn started(j: &Job, quiet: bool, r: Result<Run>) -> (bool, usize) {
    match r {
        Ok(r) => {
            log(quiet, &format!("{}: started {}", j.name, describe(&r)));
            (true, 0)
        }
        Err(e) => {
            log(quiet, &format!("{}: failed — {e}", j.name));
            (true, 1)
        }
    }
}

fn describe(r: &Run) -> String {
    let sess = r
        .sessions
        .first()
        .map(|s| format!(" in tmux session {}", s.tmux_session))
        .unwrap_or_default();
    format!("run {}{sess}", r.id)
}

/// `fleet jobs run <name>`: start a run now, whatever the schedule says.
/// `fleet bots run <name> [--prompt <text>]`: a run now; `--prompt` is added after the recipe's
/// prompt — a task for this run (e.g. acting on the bot's own report), with the recipe's context.
pub fn run_now(name: &str, force: bool, prompt: Option<String>, json_out: bool) -> Result<()> {
    let s = Settings::load();
    warn_problems(&s);
    let recipe = job(&s, name)?;
    let custom = match prompt.filter(|p| !p.trim().is_empty()) {
        Some(task) => {
            let base = read_prompt(recipe).map_err(|e| Error::Other(format!("{name}: {e}")))?;
            Some(Job {
                prompt: PromptSrc::Inline(with_task(&base, &task)),
                ..recipe.clone()
            })
        }
        None => None,
    };
    let j = custom.as_ref().unwrap_or(recipe);
    if !force && let Some(why) = busy_reason(&discovery::discover(), &j.name) {
        return Err(Error::Other(format!(
            "{}: {why} — pass --force to start another run anyway",
            j.name
        )));
    }
    if let Some(on) = &j.slack {
        let links = crate::cli::slack::active_links().ok_or_else(|| {
            Error::Other(format!(
                "{}: the Slack bridge cannot be asked whether its channel is connected — nothing started",
                j.name
            ))
        })?;
        if let Some(l) = channel_link(on, &links) {
            let id = link_id(l);
            return Err(Error::Other(format!(
                "{}: a resident bot keeps one session, and its channel is connected ({id}, {}) — close that session or disconnect {id} first to start a new one",
                j.name,
                l["sessionName"]
                    .as_str()
                    .or(l["session"].as_str())
                    .unwrap_or("?")
            )));
        }
        return report_run(j, start(j, "manual", None, None)?, None, json_out);
    }
    if j.always {
        let rows = discovery::discover();
        if let Some(s) = always_session(j, &jobs::load_state(&j.name), &rows) {
            return Err(Error::Other(format!(
                "{}: a resident bot keeps one session, and {} is live — close it first to start a new one",
                j.name,
                s.tmux_session.as_deref().unwrap_or("?")
            )));
        }
        return report_run(j, start(j, "manual", None, None)?, None, json_out);
    }
    if j.github.is_some() {
        return Err(Error::Other(format!(
            "{}: a GitHub bot runs once per branch, when a poll finds it — see `fleet bots check {0}`; \
`fleet bots forget {0} <branch>` makes the next poll start that branch again",
            j.name
        )));
    }
    report_run(j, start(j, "manual", None, None)?, None, json_out)
}

/// A run just started, for a person or (`--json`) as `{ name, run, tmuxSession, prompt? }`.
fn report_run(j: &Job, r: Run, prompt: Option<String>, json_out: bool) -> Result<()> {
    if json_out {
        let tmux = r.sessions.first().map(|s| s.tmux_session.clone());
        let mut v = json!({ "name": j.name, "run": r, "tmuxSession": tmux });
        if let Some(p) = prompt {
            v["prompt"] = json!(p);
        }
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("{} {} — {}", "→".cyan(), j.name.bold(), describe(&r));
    }
    Ok(())
}

/// `fleet bots run <name> --takeover <link>`: a resident (`on.slack`) started again for its Slack
/// connection, whose session is gone for good — what its bridge runs (§slack.takeover). No new
/// connection: the bridge moves `link` to the new session, the bot's prompt (printed with `--json`)
/// going in with its intro.
pub fn take_over(name: &str, link: &str, json_out: bool) -> Result<()> {
    let s = Settings::load();
    warn_problems(&s);
    let j = job(&s, name)?;
    let Some(on) = &j.slack else {
        return Err(Error::Other(format!(
            "{name}: --takeover is for a resident bot in Slack (on.slack)"
        )));
    };
    if !j.enabled {
        return Err(Error::Other(format!("{name}: paused — nothing started")));
    }
    // The bridge asks for it with its own connection: that one, this bot's, nothing else.
    if let Some(links) = crate::cli::slack::active_links()
        && !channel_link(on, &links)
            .is_some_and(|l| link_id(l) == link && l["bot"].as_str() == Some(j.name.as_str()))
    {
        return Err(Error::Other(format!(
            "{name}: {link} is not this bot's active connection to {} — nothing started",
            on.url
        )));
    }
    let prompt = read_prompt(j).map_err(|e| Error::Other(format!("{name}: {e}")))?;
    let r = start(j, "takeover", None, None)?;
    report_run(j, r, Some(prompt), json_out)
}

fn log(quiet: bool, line: &str) {
    if quiet {
        println!("{} {line}", Local::now().format("%Y-%m-%d %H:%M:%S"));
    } else {
        println!("{line}");
    }
}

/// `fleet jobs tick`: what the launchd agent runs every minute — fire due jobs, record missed
/// slots, close the idle sessions of runs past their `keep`; then the scheduled sessions
/// (`fleet schedule`).
pub fn tick(quiet: bool) -> Result<()> {
    // A host under heavy load holds the round: nothing is consumed, a due slot fires once it
    // has recovered (within jobs::CATCH_UP_SECS).
    if let Some(why) = crate::core::load::hold_reason() {
        log(quiet, &format!("holding: {why}"));
        return Ok(());
    }
    let s = Settings::load();
    if !quiet {
        warn_problems(&s);
    }
    let now = Local::now();
    // One discovery pass, only when something needs it.
    let mut rows: Option<Vec<Session>> = None;
    let rows_now = |rows: &mut Option<Vec<Session>>| -> Vec<Session> {
        rows.get_or_insert_with(discovery::discover).clone()
    };
    let mut failed = 0;
    // A bot whose subscription is at its limit, with no usable fallback (core::fallback), holds:
    // nothing is consumed, a due slot fires once one recovers (within jobs::CATCH_UP_SECS).
    let usage_hold = |j: &Job| -> Option<String> {
        if !j.enabled {
            return None;
        }
        let model = j
            .model
            .as_deref()
            .map(clean_model)
            .transpose()
            .ok()
            .flatten()
            .flatten();
        crate::core::fallback::hold_reason(j.harness, model.as_deref())
    };
    for j in &s.jobs {
        if j.is_resident() {
            if let Some(why) = usage_hold(j) {
                log(quiet, &format!("{}: holding — {why}", j.name));
                continue;
            }
            match resident_tick(j, quiet, &mut rows) {
                Ok((started, f)) => {
                    failed += f;
                    if started {
                        rows = None;
                    }
                }
                Err(e) => {
                    failed += 1;
                    log(quiet, &format!("{}: {e}", j.name));
                }
            }
            continue;
        }
        let Some(cron) = &j.cron else {
            if let Some(why) = usage_hold(j) {
                log(quiet, &format!("{}: holding — {why}", j.name));
                cleanup(j, now, quiet, &mut rows)?;
                continue;
            }
            match github_tick(j, now, quiet, false) {
                Ok(t) => {
                    failed += t.failed;
                    if t.started > 0 {
                        rows = None;
                    }
                }
                Err(e) => {
                    failed += 1;
                    log(quiet, &format!("{}: {e}", j.name));
                }
            }
            cleanup(j, now, quiet, &mut rows)?;
            continue;
        };
        let mut st = jobs::load_state(&j.name);
        let (d, last) = jobs::due(cron, j.enabled, st.last_slot, now);
        let changed = st.last_slot != Some(last);
        st.last_slot = Some(last);
        match d {
            Due::Nothing | Due::Arm => {
                if changed {
                    jobs::save_state(&j.name, &st)?;
                }
            }
            Due::Missed(slot) => {
                st.runs.push(Run {
                    id: jobs::run_id(local(slot), false),
                    trigger: "schedule".into(),
                    started_at: now.timestamp_millis(),
                    slot: Some(slot),
                    outcome: "missed".into(),
                    reason: Some(format!(
                        "{} was too long ago (machine off or asleep?)",
                        when(local(slot))
                    )),
                    ..Default::default()
                });
                jobs::save_state(&j.name, &st)?;
                log(
                    quiet,
                    &format!("{}: missed the {} run", j.name, when(local(slot))),
                );
            }
            Due::Fire(slot) => {
                if let Some(why) = usage_hold(j) {
                    // Not saved: the slot stays due.
                    log(quiet, &format!("{}: holding — {why}", j.name));
                    cleanup(j, now, quiet, &mut rows)?;
                    continue;
                }
                jobs::save_state(&j.name, &st)?;
                if let Some(why) = busy_reason(&rows_now(&mut rows), &j.name) {
                    push_run(
                        &j.name,
                        Run {
                            id: jobs::run_id(now, false),
                            trigger: "schedule".into(),
                            started_at: now.timestamp_millis(),
                            slot: Some(slot),
                            outcome: "skipped".into(),
                            reason: Some(why.clone()),
                            ..Default::default()
                        },
                    )?;
                    log(quiet, &format!("{}: skipped — {why}", j.name));
                    continue;
                }
                match start(j, "schedule", Some(slot), None) {
                    Ok(r) => {
                        rows = None; // a new session exists now
                        log(quiet, &format!("{}: started {}", j.name, describe(&r)));
                    }
                    Err(e) => {
                        failed += 1;
                        log(quiet, &format!("{}: failed — {e}", j.name));
                    }
                }
            }
        }
        cleanup(j, now, quiet, &mut rows)?;
    }
    if !crate::core::done::load().marks.is_empty() {
        for line in crate::core::done::prune(&rows_now(&mut rows))? {
            log(quiet, &line);
        }
    }
    if !crate::core::snooze::load().snoozes.is_empty() {
        for line in crate::core::snooze::prune(&rows_now(&mut rows))? {
            log(quiet, &line);
        }
    }
    failed += crate::cli::schedule::tick(quiet)?;
    if failed > 0 {
        return Err(Error::exit(
            1,
            format!("{failed} bot(s) or scheduled session(s) failed to start"),
        ));
    }
    Ok(())
}

// --- GitHub triggers -------------------------------------------------------------

/// The session name of `j`'s run for `b`.
fn session_name_for(j: &Job, b: &Branch) -> String {
    let repo = j
        .github
        .as_ref()
        .map(|g| g.repo.as_str())
        .unwrap_or_default();
    gh_watch::render(
        j.session_name.as_deref().unwrap_or(DEFAULT_SESSION_NAME),
        &j.name,
        repo,
        b,
    )
}

/// Load the bot's state, change its `github` part, save it.
fn update_watch(job: &str, f: impl FnOnce(&mut WatchState, &mut Vec<Run>)) -> Result<()> {
    let mut st = jobs::load_state(job);
    let mut w = st.github.take().unwrap_or_default();
    f(&mut w, &mut st.runs);
    st.github = Some(w);
    jobs::save_state(job, &st)
}

/// "30s ago, ok" / "2m ago — auth: …" / "never".
fn poll_words(w: Option<&WatchState>) -> String {
    let Some(w) = w.filter(|w| w.last_poll.is_some()) else {
        return "never polled".into();
    };
    match &w.error {
        Some(e) => format!("{} ago — {}", ago(w.last_poll), e.kind),
        None => format!("{} ago, ok", ago(w.last_poll)),
    }
}

/// The branches a GitHub bot remembers, with their sessions' state.
fn print_branches(w: &WatchState, st: &jobs::JobState, rows: &[Session], indent: &str, all: bool) {
    if let Some(e) = &w.error {
        println!("{indent}{} {}", "poll failed:".red(), e.message);
    }
    let tmux = backend::tmux_session_names();
    let mut existing = 0;
    for (name, t) in &w.branches {
        if t.outcome == "existing" && !all {
            existing += 1;
            continue;
        }
        let session = t.tmux_session.as_deref().map(|ts| {
            let live = rows
                .iter()
                .find(|x| x.tmux_session.as_deref() == Some(ts))
                .map(|x| x.status.clone());
            let state = match live {
                Some(s) => s,
                None if tmux.iter().any(|x| x == ts) => "open".into(),
                None => "closed".into(),
            };
            format!("{ts} ({state})")
        });
        let outcome = match t.outcome.as_str() {
            "spawned" | "adopted" => t.outcome.green(),
            "failed" => t.outcome.red(),
            _ => t.outcome.dimmed(),
        };
        println!(
            "{indent}{:<24} {:<9} {}{}",
            name,
            outcome,
            session.unwrap_or_default(),
            t.reason
                .as_deref()
                .map(|r| format!(" — {r}"))
                .unwrap_or_default()
                .dimmed()
        );
    }
    if existing > 0 {
        println!(
            "{indent}{}",
            format!("+{existing} branch(es) that were there before the bot (not run)").dimmed()
        );
    }
    let gone: Vec<&str> = st
        .runs
        .iter()
        .rev()
        .filter_map(|r| r.subject.as_ref())
        .filter(|s| s.gone_at.is_some())
        .map(|s| s.branch.as_str())
        .take(5)
        .collect();
    if all && !gone.is_empty() {
        println!(
            "{indent}{}",
            format!("deleted since their run: {}", gone.join(", ")).dimmed()
        );
    }
}

/// What one GitHub bot's tick did.
#[derive(Default)]
struct TriggerTick {
    started: usize,
    /// Runs that failed to start.
    failed: usize,
    /// The poll itself failed (logged, recorded in the state for `bots` and `doctor`).
    poll_failed: bool,
}

/// Poll one GitHub bot if it is due (or `force`), and act on what changed: start a run for each
/// new branch, remember the rest, drop deleted branches and mark their runs.
fn github_tick(j: &Job, now: DateTime<Local>, quiet: bool, force: bool) -> Result<TriggerTick> {
    let Some(on) = &j.github else {
        return Ok(TriggerTick::default());
    };
    let now_ms = now.timestamp_millis();
    let st = jobs::load_state(&j.name);
    let w = st.github.clone().unwrap_or_default();
    if !j.enabled {
        // Paused: re-arm, so what appears meanwhile is remembered, not run, on re-enable.
        if w.armed {
            update_watch(&j.name, |w, _| {
                w.armed = false;
                w.etag = None;
            })?;
        }
        return Ok(TriggerTick::default());
    }
    if !force && !gh_watch::poll_due(on, &w, now_ms) {
        return Ok(TriggerTick::default());
    }
    let key = WatchState::key(on);
    let same = w.watch == key && w.armed;
    let fetched = gh_watch::gh_for(j.gh_identity.as_deref())
        .map_err(|message| gh_watch::PollError {
            kind: "auth",
            message,
        })
        .map(|gh| gh_watch::fetch(&gh, on, w.etag.as_deref().filter(|_| same)));
    let (res, limits) = match fetched {
        Ok((r, l)) => (r, l),
        Err(e) => (Err(e), Default::default()),
    };
    let branches = match res {
        Err(e) => {
            let retry = gh_watch::retry_at(&e, &limits, now_ms);
            log(
                quiet,
                &format!("{}: poll failed ({}) — {}", j.name, e.kind, e.message),
            );
            update_watch(&j.name, |w, _| {
                if w.watch != key {
                    *w = WatchState {
                        watch: key.clone(),
                        ..Default::default()
                    };
                }
                w.last_poll = Some(now_ms);
                w.next_poll = Some(retry);
                w.rate_remaining = limits.remaining.or(w.rate_remaining);
                w.error = Some(WatchError {
                    kind: e.kind.into(),
                    message: e.message.clone(),
                    at: now_ms,
                });
            })?;
            return Ok(TriggerTick {
                poll_failed: true,
                ..Default::default()
            });
        }
        Ok(Fetched::NotModified) => {
            update_watch(&j.name, |w, _| {
                w.last_poll = Some(now_ms);
                w.last_ok = Some(now_ms);
                w.next_poll = gh_watch::throttle_until(&limits, now_ms);
                w.rate_remaining = limits.remaining.or(w.rate_remaining);
                w.error = None;
            })?;
            return Ok(TriggerTick::default());
        }
        Ok(Fetched::Branches(b, etag)) => {
            let plan = gh_watch::plan(on, &w, &b);
            // Everything but the starts first: a crash mid-spawn must not lose what was learned.
            update_watch(&j.name, |w, runs| {
                if w.watch != key {
                    *w = WatchState {
                        watch: key.clone(),
                        ..Default::default()
                    };
                }
                w.last_poll = Some(now_ms);
                w.last_ok = Some(now_ms);
                w.next_poll = gh_watch::throttle_until(&limits, now_ms);
                w.rate_remaining = limits.remaining.or(w.rate_remaining);
                w.error = None;
                w.etag = etag.clone();
                for r in &plan.remember {
                    w.branches.insert(
                        r.name.clone(),
                        Tracked {
                            sha: r.sha.clone(),
                            first_seen: now_ms,
                            outcome: "existing".into(),
                            ..Default::default()
                        },
                    );
                }
                for (name, sha) in &plan.moved {
                    if let Some(t) = w.branches.get_mut(name) {
                        t.sha = sha.clone();
                    }
                }
                for name in &plan.gone {
                    if let Some(t) = w.branches.remove(name) {
                        mark_gone(runs, &on.repo, name, t.run.as_deref(), now_ms);
                    }
                }
                w.armed = true;
            })?;
            if !plan.remember.is_empty() {
                log(
                    quiet,
                    &format!(
                        "{}: first poll — remembered {} existing branch(es), not run",
                        j.name,
                        plan.remember.len()
                    ),
                );
            }
            for name in &plan.gone {
                log(
                    quiet,
                    &format!(
                        "{}: {name} was deleted — dropped (its session stays)",
                        j.name
                    ),
                );
            }
            plan.start
        }
    };
    let mut out = TriggerTick::default();
    for b in &branches {
        let name = session_name_for(j, b);
        let tmux_name = crate::core::tmux::sanitize_name(&name);
        // A session for this branch is already open (state lost, or `forget` while it runs).
        let tracked = if backend::tmux_session_names().contains(&tmux_name) {
            log(
                quiet,
                &format!(
                    "{}: {} — session {tmux_name} is already open, not starting another",
                    j.name, b.name
                ),
            );
            Tracked {
                sha: b.sha.clone(),
                first_seen: now_ms,
                outcome: "adopted".into(),
                tmux_session: Some(tmux_name),
                ..Default::default()
            }
        } else {
            // Claim the branch before the spawn: a tick that dies mid-spawn finds it claimed.
            update_watch(&j.name, |w, _| {
                w.branches.insert(
                    b.name.clone(),
                    Tracked {
                        sha: b.sha.clone(),
                        first_seen: now_ms,
                        outcome: "starting".into(),
                        ..Default::default()
                    },
                );
            })?;
            match start(j, "github", None, Some(b)) {
                Ok(r) => {
                    out.started += 1;
                    log(
                        quiet,
                        &format!("{}: {} — started {}", j.name, b.name, describe(&r)),
                    );
                    Tracked {
                        sha: b.sha.clone(),
                        first_seen: now_ms,
                        outcome: "spawned".into(),
                        run: Some(r.id.clone()),
                        tmux_session: r.sessions.first().map(|s| s.tmux_session.clone()),
                        reason: None,
                    }
                }
                Err(e) => {
                    out.failed += 1;
                    log(quiet, &format!("{}: {} — failed: {e}", j.name, b.name));
                    Tracked {
                        sha: b.sha.clone(),
                        first_seen: now_ms,
                        outcome: "failed".into(),
                        reason: Some(format!(
                            "{e} — `fleet bots forget {} {}` retries",
                            j.name, b.name
                        )),
                        ..Default::default()
                    }
                }
            }
        };
        update_watch(&j.name, |w, _| {
            w.branches.insert(b.name.clone(), tracked);
        })?;
    }
    Ok(out)
}

/// Mark the run for a deleted branch (its own, else the newest about that branch).
fn mark_gone(runs: &mut [Run], repo: &str, branch: &str, run: Option<&str>, now_ms: i64) {
    let found = runs.iter_mut().rev().find(|r| {
        r.subject
            .as_ref()
            .is_some_and(|s| s.repo == repo && s.branch == branch && s.gone_at.is_none())
            && run.is_none_or(|id| r.id == id)
    });
    if let Some(s) = found.and_then(|r| r.subject.as_mut()) {
        s.gone_at = Some(now_ms);
    }
}

/// `fleet bots check <name> [--dry-run]`: poll a GitHub bot now; `--dry-run` prints what it
/// would start without starting anything or touching its state.
pub fn check(name: &str, dry_run: bool, json_out: bool) -> Result<()> {
    let s = Settings::load();
    warn_problems(&s);
    let j = job(&s, name)?;
    let Some(on) = &j.github else {
        return Err(Error::Other(format!(
            "{name} runs on a schedule, not on a GitHub trigger — nothing to check"
        )));
    };
    if !dry_run {
        if !j.enabled {
            return Err(Error::Other(format!(
                "{name} is paused — `fleet bots enable {name}`, or look with --dry-run"
            )));
        }
        let t = github_tick(j, Local::now(), false, true)?;
        let st = jobs::load_state(&j.name);
        if json_out {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "started": t.started, "failed": t.failed, "github": st.github,
                }))?
            );
        } else if let Some(w) = &st.github {
            println!("{} — {}", j.name.bold(), poll_words(Some(w)));
            print_branches(w, &st, &discovery::discover(), "  ", true);
        }
        if t.failed > 0 || t.poll_failed {
            return Err(Error::exit(1, format!("{name}: poll or start failed")));
        }
        return Ok(());
    }
    let gh = gh_watch::gh_for(j.gh_identity.as_deref()).map_err(Error::Other)?;
    let (res, _) = gh_watch::fetch(&gh, on, None);
    let branches = match res {
        Ok(Fetched::Branches(b, _)) => b,
        Ok(Fetched::NotModified) => Vec::new(),
        Err(e) => {
            return Err(Error::Other(format!(
                "{name}: poll failed ({}) — {}",
                e.kind, e.message
            )));
        }
    };
    let st = jobs::load_state(&j.name).github.unwrap_or_default();
    let plan = gh_watch::plan(on, &st, &branches);
    let tmux = backend::tmux_session_names();
    let rows: Vec<Value> = branches
        .iter()
        .map(|b| {
            let session = crate::core::tmux::sanitize_name(&session_name_for(j, b));
            let action = if plan.start.contains(b) {
                if tmux.contains(&session) {
                    "adopt"
                } else {
                    "start"
                }
            } else if plan.remember.contains(b) {
                "remember"
            } else {
                "known"
            };
            json!({ "branch": b.name, "sha": b.sha, "action": action, "session": session })
        })
        .collect();
    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({ "branches": rows, "gone": plan.gone }))?
        );
        return Ok(());
    }
    println!(
        "{} — {} ({} matching now){}",
        j.name.bold(),
        on.describe(),
        branches.len(),
        if j.enabled { "" } else { " — paused" }
    );
    for r in &rows {
        let action = r["action"].as_str().unwrap_or_default();
        let what = match action {
            "start" => format!(
                "would start session {}",
                r["session"].as_str().unwrap_or_default()
            )
            .green(),
            "adopt" => format!(
                "session {} is open — would not start another",
                r["session"].as_str().unwrap_or_default()
            )
            .yellow(),
            "remember" => "first poll: would remember, not run".dimmed(),
            _ => "already handled".dimmed(),
        };
        println!("  {:<24} {what}", r["branch"].as_str().unwrap_or_default());
    }
    for g in &plan.gone {
        println!(
            "  {:<24} {}",
            g,
            "deleted — would drop it (session stays)".dimmed()
        );
    }
    Ok(())
}

/// `fleet bots forget <name> <branch>`: drop a branch from what a GitHub bot remembers — if it
/// still exists, the next poll starts a run for it again.
pub fn forget(name: &str, branch: &str) -> Result<()> {
    let s = Settings::load();
    let j = job(&s, name)?;
    if j.github.is_none() {
        return Err(Error::Other(format!("{name} has no GitHub trigger")));
    }
    let mut found = None;
    update_watch(&j.name, |w, _| {
        found = w.branches.remove(branch);
        if found.is_some() {
            // The next tick polls, with a full answer.
            w.etag = None;
            w.last_poll = None;
            w.next_poll = None;
        }
    })?;
    match found {
        Some(t) => {
            println!(
                "{name}: forgot {branch} ({}) — the next poll starts it again if it still exists{}",
                t.outcome,
                t.tmux_session
                    .map(|s| format!(" (not while session {s} is open)"))
                    .unwrap_or_default()
            );
            Ok(())
        }
        None => Err(Error::Other(format!("{name} does not remember {branch}"))),
    }
}

/// `fleet doctor`: the tick service, when any bot is enabled, and each GitHub bot's last poll.
pub fn health() -> Vec<crate::cli::hosts::BotHealth> {
    use crate::cli::hosts::BotHealth;
    let s = Settings::load();
    let mut out = Vec::new();
    if !s.jobs.iter().any(|j| j.enabled) {
        return out;
    }
    let tick_file = if cfg!(target_os = "macos") {
        format!("Library/LaunchAgents/{LAUNCHD_LABEL}.plist")
    } else {
        ".config/systemd/user/fleet-jobs.timer".to_string()
    };
    if let Some(home) = dirs::home_dir()
        && !home.join(&tick_file).exists()
    {
        out.push(BotHealth {
            name: String::new(),
            ok: false,
            line: "bots: the tick service is not installed — nothing runs them; run: fleet bots install-service".into(),
        });
    }
    let now_ms = Local::now().timestamp_millis();
    if s.jobs.iter().any(|j| j.enabled && j.is_resident()) {
        let rows = discovery::discover();
        let links = crate::cli::slack::active_links();
        for j in s.jobs.iter().filter(|j| j.enabled) {
            if j.always {
                let words = always_words(always_session(j, &jobs::load_state(&j.name), &rows));
                out.push(BotHealth {
                    name: j.name.clone(),
                    ok: words.starts_with("live"),
                    line: format!("bot {} (always on): {words}", j.name),
                });
                continue;
            }
            let Some(on) = &j.slack else { continue };
            let words = resident_words(j, on, &links);
            out.push(BotHealth {
                name: j.name.clone(),
                ok: words.starts_with("linked"),
                line: format!("bot {} ({}): {words}", j.name, on.describe().to_lowercase()),
            });
        }
    }
    for j in s.jobs.iter().filter(|j| j.enabled) {
        let Some(on) = &j.github else { continue };
        let w = jobs::load_state(&j.name).github.unwrap_or_default();
        let (ok, what) = match (&w.error, w.last_ok) {
            (Some(e), _) => (
                false,
                format!(
                    "poll failed {} ago ({}): {}",
                    ago(Some(e.at)),
                    e.kind,
                    e.message
                ),
            ),
            (None, None) => (true, "not polled yet".to_string()),
            // Three missed polls in a row: the tick is not running.
            (None, Some(t)) if now_ms - t > (on.every * 3 + 120) * 1000 => (
                false,
                format!(
                    "last polled {} ago — is the tick service running?",
                    ago(Some(t))
                ),
            ),
            (None, Some(t)) => {
                let started = w
                    .branches
                    .values()
                    .filter(|t| t.outcome == "spawned")
                    .count();
                (
                    true,
                    format!(
                        "polled {} ago, {} branch(es) remembered, {started} started",
                        ago(Some(t)),
                        w.branches.len()
                    ),
                )
            }
        };
        let rate = w
            .rate_remaining
            .map(|r| format!(", rate limit left {r}"))
            .unwrap_or_default();
        out.push(BotHealth {
            name: j.name.clone(),
            ok,
            line: format!(
                "bot {} ({}): {what}{rate}",
                j.name,
                on.describe().to_lowercase()
            ),
        });
    }
    out
}

/// Why one of a run's sessions may be closed now (`None`: keep it). `agents`: the live agents
/// in its tmux session, done marks stamped; none = the agent exited and left a shell behind.
/// Past `keep` (seconds since the run started): every agent idle and quiet for an hour. Past
/// `close_done` (seconds since `fleet done`): every agent idle with a mark that still stands.
fn close_reason(
    agents: &[&Session],
    started_at: i64,
    keep: Option<i64>,
    close_done: Option<i64>,
    now_ms: i64,
) -> Option<&'static str> {
    let idle = agents.iter().all(|x| x.status == "idle");
    if !idle {
        return None;
    }
    if keep.is_some_and(|k| started_at + k * 1000 < now_ms)
        && agents.iter().all(|x| {
            x.updated_at
                .is_none_or(|u| now_ms - u > QUIET_BEFORE_CLOSE_MS)
        })
    {
        return Some("past keep");
    }
    if let Some(cd) = close_done
        && !agents.is_empty()
        && agents
            .iter()
            .all(|x| x.done.as_ref().is_some_and(|d| d.at + cd * 1000 < now_ms))
    {
        return Some("done");
    }
    None
}

/// Close the sessions of `j`'s runs that are past `keep`, or done for `closeDone`, and idle;
/// mark the ones that are already gone.
fn cleanup(
    j: &Job,
    now: DateTime<Local>,
    quiet: bool,
    rows: &mut Option<Vec<Session>>,
) -> Result<()> {
    if j.keep.is_none() && j.close_done.is_none() {
        return Ok(());
    }
    let now_ms = now.timestamp_millis();
    let mut st = jobs::load_state(&j.name);
    // A done mark is never older than its run, so a run younger than both spans has nothing due.
    let due = |r: &Run| {
        let past = |span: Option<i64>| span.is_some_and(|k| r.started_at + k * 1000 < now_ms);
        (past(j.keep) || past(j.close_done)) && r.sessions.iter().any(|s| s.closed_at.is_none())
    };
    if !st.runs.iter().any(due) {
        return Ok(());
    }
    let mut live = rows.get_or_insert_with(discovery::discover).clone();
    crate::core::done::stamp_done(&mut live);
    let tmux = backend::tmux_session_names();
    let mut changed = false;
    for r in st.runs.iter_mut() {
        if !due(r) {
            continue;
        }
        for s in r.sessions.iter_mut().filter(|s| s.closed_at.is_none()) {
            if !tmux.contains(&s.tmux_session) {
                s.closed_at = Some(now_ms);
                changed = true;
                continue;
            }
            let agents: Vec<&Session> = live
                .iter()
                .filter(|x| x.tmux_session.as_deref() == Some(s.tmux_session.as_str()))
                .collect();
            let Some(why) = close_reason(&agents, r.started_at, j.keep, j.close_done, now_ms)
            else {
                continue;
            };
            for a in &agents {
                if let Some(id) = a.session_id.as_deref() {
                    let note = format!("bot {}: {why}", j.name);
                    let _ = crate::core::snapshot::mark_closing(id, "auto", Some(&note));
                }
            }
            match crate::core::tmux::kill_session(&s.tmux_session) {
                Ok(()) => {
                    s.closed_at = Some(now_ms);
                    changed = true;
                    log(
                        quiet,
                        &format!(
                            "{}: closed {} (run {}, {why})",
                            j.name, s.tmux_session, r.id
                        ),
                    );
                }
                Err(e) => log(
                    quiet,
                    &format!("{}: could not close {}: {e}", j.name, s.tmux_session),
                ),
            }
        }
    }
    if changed {
        jobs::save_state(&j.name, &st)?;
        *rows = None;
    }
    Ok(())
}

/// `fleet bots set <name> [--keep <span|never>] [--close-done <span|never>]`.
pub fn set_retention(name: &str, keep: Option<String>, close_done: Option<String>) -> Result<()> {
    if keep.is_none() && close_done.is_none() {
        return Err(Error::Other(
            "nothing to set: pass --keep and/or --close-done".into(),
        ));
    }
    let s = Settings::load();
    let section = job(&s, name)?.section;
    let check = |key: &str, v: &str| -> Result<String> {
        let v = v.trim();
        if v != "never" {
            crate::core::tmux::parse_span(v).map_err(|e| Error::Other(format!("{key}: {e}")))?;
        }
        Ok(v.to_string())
    };
    let keep = keep.map(|v| check("keep", &v)).transpose()?;
    let close_done = close_done.map(|v| check("closeDone", &v)).transpose()?;
    if let Some(v) = &keep {
        config::patch(&format!("{section}.{name}.keep"), Value::String(v.clone()))?;
    }
    if let Some(v) = &close_done {
        config::patch(
            &format!("{section}.{name}.closeDone"),
            Value::String(v.clone()),
        )?;
    }
    // The config is read once per process: report from the old job plus what changed.
    let old = job(&s, name)?;
    let span = |v: Option<i64>| {
        v.map(crate::cli::repos::span)
            .unwrap_or_else(|| "never".into())
    };
    let shown = |v: &Option<String>, before: Option<i64>| match v.as_deref() {
        Some("never") => "never".to_string(),
        Some(v) => span(crate::core::tmux::parse_span(v).ok()),
        None => span(before),
    };
    println!(
        "{name}: keep {}, close {} after done",
        shown(&keep, old.keep),
        shown(&close_done, old.close_done)
    );
    Ok(())
}

/// `fleet bots enable|disable <name>`.
pub fn set_enabled(name: &str, enabled: bool) -> Result<()> {
    let s = Settings::load();
    let section = job(&s, name)?.section;
    config::patch(&format!("{section}.{name}.enabled"), Value::Bool(enabled))?;
    if enabled {
        let j = Settings::load();
        let j = j.get(name);
        if let Some(g) = j.and_then(|j| j.github.as_ref()) {
            println!(
                "{name}: enabled — watches {} (branches there now are remembered, not run)",
                g.describe().to_lowercase()
            );
        } else {
            let next = j
                .and_then(|j| j.next_run(Local::now()))
                .map(when)
                .unwrap_or_else(|| "never".into());
            println!("{name}: enabled — next run {next}");
        }
    } else {
        println!("{name}: paused");
    }
    Ok(())
}

pub fn launchd_plist(exe: &Path, config_path: &Path, path_env: &str, log: &Path) -> String {
    let e = |p: &Path| web::xml_escape(&p.display().to_string());
    // Interactive: a session the tick starts may be the first in a fresh tmux server, which
    // inherits this job's QoS — Low Power Mode throttles a Background/Standard one hard.
    // AbandonProcessGroup: that tmux server must outlive the tick.
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>--local</string>
    <string>jobs</string>
    <string>tick</string>
    <string>--quiet</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FLEET_CONFIG</key><string>{cfg}</string>
    <key>PATH</key><string>{path}</string>
  </dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>AbandonProcessGroup</key><true/>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>{tick}</integer>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
        exe = e(exe),
        cfg = e(config_path),
        path = web::xml_escape(path_env),
        tick = jobs::TICK_SECS,
        log = e(log),
    )
}

/// The systemd user units that run the tick elsewhere than macOS: a oneshot service and its
/// timer. `KillMode=process`: a tmux server a tick starts outlives it, as `AbandonProcessGroup`.
pub fn systemd_tick_units(exe: &Path, config_path: &Path, path_env: &str) -> (String, String) {
    (
        format!(
            "[Unit]\nDescription=fleet bots tick\n\n[Service]\nType=oneshot\nExecStart={} --local jobs tick --quiet\nEnvironment=FLEET_CONFIG={}\nEnvironment=PATH={}\nKillMode=process\n",
            exe.display(),
            config_path.display(),
            path_env,
        ),
        format!(
            "[Unit]\nDescription=fleet bots tick, every minute\n\n[Timer]\nOnBootSec=60\nOnUnitActiveSec={}\nAccuracySec=5\n\n[Install]\nWantedBy=timers.target\n",
            jobs::TICK_SECS,
        ),
    )
}

/// `fleet jobs install-service`.
pub fn install_service(o: ServiceOpts) -> Result<()> {
    if !cfg!(target_os = "macos") {
        let exe = crate::cli::hosts::current_exe()?;
        let tmux = tools::find_binary("tmux").unwrap_or_else(|| "/usr/bin/tmux".into());
        let path = web::service_path(
            &tmux,
            &[tools::find_binary("claude"), tools::find_binary("node")],
        );
        let (service, timer) = systemd_tick_units(&exe, &config::path(), &path);
        println!(
            "# systemd user units — save as ~/.config/systemd/user/fleet-jobs.service and fleet-jobs.timer, then:"
        );
        println!(
            "#   systemctl --user daemon-reload && systemctl --user enable --now fleet-jobs.timer"
        );
        println!("# --- fleet-jobs.service");
        print!("{service}");
        println!("# --- fleet-jobs.timer");
        print!("{timer}");
        return Ok(());
    }
    let exe = crate::cli::hosts::current_exe()?;
    let home = dirs::home_dir().ok_or_else(|| Error::Other("no home directory".into()))?;
    let log = home.join(SERVICE_LOG);
    let tmux = tools::find_binary("tmux").unwrap_or_else(|| "/opt/homebrew/bin/tmux".into());
    let path = web::service_path(
        &tmux,
        &[tools::find_binary("claude"), tools::find_binary("node")],
    );
    let plist = launchd_plist(&exe, &config::path(), &path, &log);
    web::launchd_agent(LAUNCHD_LABEL, &plist, &log, &o)?;
    if !o.uninstall && !o.print && !o.no_load && !crate::core::hosts::dry_run() {
        println!("runs due bots every minute — see them with: fleet bots");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_task_follows_the_recipe_prompt() {
        assert_eq!(
            with_task("Deploy ctx.\n", "comment on: 1"),
            "Deploy ctx.\n\ncomment on: 1"
        );
        assert_eq!(with_task("  ", "comment on: 1"), "comment on: 1");
    }

    #[test]
    fn prompt_files_lose_their_frontmatter() {
        assert_eq!(
            strip_frontmatter("---\ntitle: x\n---\n\nDo it.\n"),
            "Do it.\n"
        );
        assert_eq!(strip_frontmatter("Do it.\n---\nmore"), "Do it.\n---\nmore");
        assert_eq!(strip_frontmatter("---\nunterminated"), "---\nunterminated");
    }

    #[test]
    fn a_resident_is_its_channels_connection_not_a_session_it_spawned() {
        let s = jobs::Settings::from_value(
            &json!({ "desk": { "on": { "slack": { "channel": "https://t.slack.com/archives/C0123ABCDEF" } }, "dir": "/tmp" } }),
            "bots",
        );
        let j = s.get("desk").unwrap();
        let on = j.slack.as_ref().unwrap();
        let link = |id: &str, session: &str, thread: Value, extra: Value| {
            let mut l = json!({ "id": id, "session": session, "sessionName": "desk", "channel": "C0123ABCDEF", "threadTs": thread, "task": "other", "asleep": false, "waking": null });
            if let (Value::Object(a), Value::Object(b)) = (&mut l, extra) {
                a.extend(b);
            }
            l
        };
        let words = |links: Vec<Value>| resident_words(j, on, &Some(links));
        let ours = json!({ "bot": "desk" });
        // Its connection: linked, whether its session is live, asleep (gone, the bridge brings it
        // back) or waking.
        assert_eq!(
            words(vec![link("sl-1", "s-root", Value::Null, ours.clone())]),
            "linked sl-1"
        );
        assert_eq!(
            words(vec![link(
                "sl-1",
                "s-root",
                Value::Null,
                json!({ "bot": "desk", "asleep": true })
            )]),
            "linked sl-1, asleep"
        );
        assert_eq!(
            words(vec![link(
                "sl-1",
                "s-root",
                Value::Null,
                json!({ "bot": "desk", "waking": { "tries": 1 } })
            )]),
            "linked sl-1, waking"
        );
        // A session it spawned, linked to a thread of the channel, is not the resident.
        let child = link(
            "sl-2",
            "s-child",
            json!("1.2"),
            json!({ "sessionName": "digest" }),
        );
        assert_eq!(words(vec![child.clone()]), "not linked");
        assert_eq!(
            resident_step(j, on, std::slice::from_ref(&child)),
            ResidentStep::Start
        );
        assert_eq!(
            resident_step(j, on, &[child, link("sl-1", "s-root", Value::Null, ours)]),
            ResidentStep::Nothing
        );
        // Another session holds the whole channel: never a second one; a person decides.
        let other = link(
            "sl-3",
            "s-x",
            Value::Null,
            json!({ "bot": "someone", "sessionName": "x" }),
        );
        assert_eq!(words(vec![other.clone()]), "channel held by sl-3 (x)");
        assert_eq!(resident_step(j, on, &[other]), ResidentStep::Nothing);
        assert_eq!(resident_words(j, on, &None), "link unknown");
    }

    #[test]
    fn a_connection_from_before_bots_were_marked_is_claimed_only_when_it_is_the_residents() {
        let s = jobs::Settings::from_value(
            &json!({ "desk": { "on": { "slack": { "channel": "https://t.slack.com/archives/C0123ABCDEF" } }, "dir": "/tmp" } }),
            "bots",
        );
        let j = s.get("desk").unwrap();
        let on = j.slack.as_ref().unwrap();
        let old = |session: &str, task: &str| json!({ "id": "sl-1", "session": session, "channel": "C0123ABCDEF", "threadTs": null, "task": task });
        let task = resident_task(j, on);
        // The bot's task: claimed.
        assert_eq!(
            resident_step(j, on, &[old("s-a", &task)]),
            ResidentStep::Claim("s-a".into())
        );
        // Another task: someone's own link to the channel, or one a session of the bot made for
        // itself (it carries the bot's tag): left alone.
        assert_eq!(
            resident_step(j, on, &[old("s-a", "x")]),
            ResidentStep::Nothing
        );
        assert_eq!(
            resident_step(j, on, &[old("pid-1", &task)]),
            ResidentStep::Nothing
        );
    }

    #[test]
    fn an_always_on_resident_is_its_runs_first_session_not_what_it_spawned() {
        let s = jobs::Settings::from_value(
            &json!({ "steward": { "on": { "always": {} }, "dir": "/tmp" } }),
            "bots",
        );
        let j = s.get("steward").unwrap();
        let rs = |tmux: &str, parent: Option<&str>| jobs::RunSession {
            tmux_session: tmux.into(),
            parent: parent.map(String::from),
            ..Default::default()
        };
        let mut st = jobs::JobState {
            runs: vec![Run {
                id: "20261201-0900".into(),
                trigger: "resident".into(),
                sessions: vec![rs("steward", None), rs("digest", Some("steward"))],
                ..Default::default()
            }],
            ..Default::default()
        };
        let tagged = |tmux: &str, sid: &str| Session {
            session_id: Some(sid.into()),
            tmux_session: Some(tmux.into()),
            status: "idle".into(),
            origin: jobs::Origin::parse("steward/20261201-0900"),
            ..Default::default()
        };
        let (root, child) = (tagged("steward", "s-root"), tagged("digest", "s-child"));
        let both = vec![child.clone(), root.clone()];
        assert_eq!(
            always_session(j, &st, &both).and_then(|s| s.session_id.as_deref()),
            Some("s-root")
        );
        // Its own session closed, a child live: none — the tick starts it again.
        assert!(always_session(j, &st, std::slice::from_ref(&child)).is_none());
        assert_eq!(
            always_words(always_session(j, &st, std::slice::from_ref(&child))),
            "no session"
        );
        // Once seen, its session id names it, whatever tmux session it is in now.
        st.resident = Some("s-root".into());
        let moved = Session {
            tmux_session: Some("steward-2".into()),
            ..root
        };
        assert_eq!(always_words(always_session(j, &st, &[moved])), "live, idle");
    }

    #[test]
    fn an_always_on_bot_is_a_resident_with_no_slack() {
        let s = jobs::Settings::from_value(
            &json!({
                "steward": { "on": { "always": {} }, "dir": "/tmp", "prompt": "Read CLAUDE.md." },
                "bad": { "on": { "always": true }, "dir": "/tmp" },
                "both": { "on": { "always": {} }, "schedule": "@daily", "dir": "/tmp" },
                "kept": { "on": { "always": {} }, "keep": "1h", "dir": "/tmp" },
            }),
            "bots",
        );
        let j = s.get("steward").unwrap();
        assert!(j.always && j.is_resident() && j.slack.is_none());
        assert_eq!(j.trigger_text(), "Always on");
        assert_eq!((j.keep, j.close_done), (None, None));
        let p = s.problems.join("\n");
        assert!(
            p.contains("bots.bad: on.always must be {}, not true"),
            "{p}"
        );
        assert!(
            p.contains("bots.both: set one of schedule, on.github, on.slack, on.always"),
            "{p}"
        );
        assert!(p.contains("bots.kept: keep: a resident bot (on.always) keeps its session — pause the bot to stop it"), "{p}");
    }

    #[test]
    fn the_tick_units_outlive_their_tmux_server() {
        let (svc, timer) =
            systemd_tick_units(Path::new("/x/fleet"), Path::new("/c.json"), "/usr/bin");
        assert!(svc.contains("ExecStart=/x/fleet --local jobs tick --quiet"));
        assert!(svc.contains("KillMode=process"));
        assert!(timer.contains("OnUnitActiveSec=60"));
    }

    #[test]
    fn a_residents_connection_never_sleeps() {
        let s = jobs::Settings::from_value(
            &json!({ "ci": { "on": { "slack": { "channel": "https://t.slack.com/archives/C0123ABCDEF" } }, "dir": "/tmp" } }),
            "bots",
        );
        let j = s.get("ci").unwrap();
        let l = resident_link(j, j.slack.as_ref().unwrap());
        assert_eq!(l.keep.as_deref(), Some("0"));
        assert_eq!(l.bot.as_deref(), Some("ci"));
        assert_eq!(l.duration, "forever");
    }

    #[test]
    fn close_reason_keep_and_done() {
        use crate::core::done::DoneRef;
        const H: i64 = 3600 * 1000;
        let now = 100 * H;
        let agent = |status: &str, updated: i64, done: Option<i64>| Session {
            status: status.into(),
            updated_at: Some(updated),
            done: done.map(|at| DoneRef { at, note: None }),
            ..Session::default()
        };
        let day = Some(86_400);
        // A fresh run, done 25h ago: closed for being done.
        let a = agent("idle", now - 25 * H, Some(now - 25 * H));
        assert_eq!(
            close_reason(&[&a], now - 26 * H, None, day, now),
            Some("done")
        );
        // Done 2h ago: not yet.
        let a = agent("idle", now - 2 * H, Some(now - 2 * H));
        assert_eq!(close_reason(&[&a], now - 3 * H, None, day, now), None);
        // Not done, run past keep, quiet: past keep.
        let a = agent("idle", now - 2 * H, None);
        assert_eq!(
            close_reason(&[&a], now - 30 * H, day, day, now),
            Some("past keep")
        );
        // Working, or waiting: never.
        let a = agent("working", now - 30 * H, Some(now - 30 * H));
        assert_eq!(close_reason(&[&a], now - 30 * H, day, day, now), None);
        // closeDone never: a done session stays until keep.
        let a = agent("idle", now - 25 * H, Some(now - 25 * H));
        assert_eq!(close_reason(&[&a], now - 26 * H, None, None, now), None);
        // The agent exited (no live agent): only keep closes it.
        assert_eq!(close_reason(&[], now - 26 * H, None, day, now), None);
        assert_eq!(
            close_reason(&[], now - 26 * H, day, day, now),
            Some("past keep")
        );
    }

    #[test]
    fn plist_ticks_every_minute_and_outlives_itself() {
        let p = launchd_plist(
            Path::new("/x/fleet"),
            Path::new("/c.json"),
            "/usr/bin:/bin",
            Path::new("/l.log"),
        );
        assert!(p.contains("<string>jobs</string>"));
        assert!(p.contains("<string>tick</string>"));
        assert!(p.contains("<string>--local</string>"));
        assert!(p.contains("<integer>60</integer>"));
        assert!(p.contains("<key>AbandonProcessGroup</key><true/>"));
        assert!(p.contains(LAUNCHD_LABEL));
    }
}
