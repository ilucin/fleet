//! What a Claude session has scheduled for itself: `CronCreate` jobs and a `ScheduleWakeup`
//! (`/loop`). Both live only in the agent process — "session-only, dies when Claude exits" —
//! so a session that waits on one is not idle in the sense `fleet sleep --if-idle` asks: ending
//! it would cancel work nothing else will start again.
//!
//! From the main transcript (`isSidechain` lines skipped), counting only entries written since
//! the process started (what an earlier run scheduled died with it):
//! - a `CronCreate` result (`toolUseResult: { id, recurring, nextFireAt, maxAgeMs }`) adds a
//!   job; a `CronDelete` call (`input.id`) removes it. A recurring job lives until `maxAgeMs`
//!   after it was made (Claude's auto-expiry, 30 days); a one-shot one until it has fired.
//! - a `ScheduleWakeup` call sets the next wake-up (`timestamp + delaySeconds`, clamped to
//!   60–3600 s as Claude does); a later call replaces it, `stop: true` clears it.
//!
//! Not a stable Claude Code API: what is not recognised is simply not counted. The whole
//! transcript is read (a job made days ago counts), but only lines naming one of these tools
//! are parsed, and this runs once per `--if-idle` sleep, never in `fleet list`.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::Path;

use serde_json::Value;

/// A recurring job's lifetime when its result does not say (Claude's 30-day auto-expiry).
const DEFAULT_MAX_AGE_MS: i64 = 30 * 24 * 3600 * 1000;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Wakeups {
    /// Cron jobs still pending: id → when it next fires (ms), when known.
    pub crons: BTreeMap<String, Option<i64>>,
    /// The pending `ScheduleWakeup` (ms), when it is still ahead.
    pub wakeup_at: Option<i64>,
}

impl Wakeups {
    pub fn is_empty(&self) -> bool {
        self.crons.is_empty() && self.wakeup_at.is_none()
    }
}

#[derive(Debug, Clone)]
struct Cron {
    recurring: bool,
    next_fire_at: Option<i64>,
    expires_at: Option<i64>,
}

fn ts(v: &Value) -> Option<i64> {
    let s = v["timestamp"].as_str()?;
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn num(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))
}

/// What the transcript at `path` still has scheduled at `now` (ms), counting entries since
/// `started_at` (the process start, ms; `None`: all of them).
pub fn pending(path: &Path, started_at: Option<i64>, now: i64) -> Wakeups {
    let Ok(file) = std::fs::File::open(path) else {
        return Wakeups::default();
    };
    scan(BufReader::new(file), started_at, now)
}

fn scan(reader: impl BufRead, started_at: Option<i64>, now: i64) -> Wakeups {
    let mut crons: BTreeMap<String, Cron> = BTreeMap::new();
    let mut wakeup_at: Option<i64> = None;
    for line in reader.split(b'\n').map_while(Result::ok) {
        let Ok(line) = std::str::from_utf8(&line) else {
            continue;
        };
        let call = line.contains("\"CronDelete\"") || line.contains("\"ScheduleWakeup\"");
        let result = line.contains("\"nextFireAt\"");
        if !call && !result {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if v["isSidechain"] == true {
            continue;
        }
        // Entries without a timestamp are replayed copies (compaction); entries from before
        // this process are from a run that has ended.
        let Some(at) = ts(&v) else { continue };
        if started_at.is_some_and(|s| at < s) {
            continue;
        }
        let r = &v["toolUseResult"];
        if result
            && r.is_object()
            && r.get("jobs").is_none()
            && let Some(id) = r["id"].as_str()
        {
            let recurring = r["recurring"].as_bool().unwrap_or(false);
            let max_age = num(&r["maxAgeMs"]).unwrap_or(DEFAULT_MAX_AGE_MS);
            crons.insert(
                id.to_string(),
                Cron {
                    recurring,
                    next_fire_at: num(&r["nextFireAt"]),
                    expires_at: recurring.then_some(at + max_age),
                },
            );
        }
        let Some(content) = v["message"]["content"].as_array() else {
            continue;
        };
        for b in content {
            if b["type"] != "tool_use" {
                continue;
            }
            let input = &b["input"];
            match b["name"].as_str() {
                Some("CronDelete") => {
                    if let Some(id) = input["id"].as_str() {
                        crons.remove(id);
                    }
                }
                Some("ScheduleWakeup") => {
                    wakeup_at = if input["stop"] == true {
                        None
                    } else {
                        num(&input["delaySeconds"]).map(|d| at + d.clamp(60, 3600) * 1000)
                    };
                }
                _ => {}
            }
        }
    }
    Wakeups {
        crons: crons
            .into_iter()
            .filter(|(_, c)| {
                if c.recurring {
                    c.expires_at.is_none_or(|e| e > now)
                } else {
                    c.next_fire_at.is_none_or(|f| f > now)
                }
            })
            .map(|(id, c)| (id, c.next_fire_at))
            .collect(),
        wakeup_at: wakeup_at.filter(|w| *w > now),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: &str = "2026-01-10T10:00:00.000Z";
    const T0_MS: i64 = 1_768_039_200_000;

    fn at(min: i64) -> String {
        chrono::DateTime::from_timestamp_millis(T0_MS + min * 60_000)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    fn create(min: i64, id: &str, recurring: bool, next_min: i64) -> String {
        serde_json::json!({
            "type": "user", "timestamp": at(min),
            "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "t", "content": "Scheduled" }] },
            "toolUseResult": { "id": id, "recurring": recurring, "durable": false,
                "nextFireAt": T0_MS + next_min * 60_000, "maxAgeMs": 2_592_000_000_i64 }
        })
        .to_string()
    }

    fn call(min: i64, name: &str, input: Value) -> String {
        serde_json::json!({
            "type": "assistant", "timestamp": at(min),
            "message": { "role": "assistant", "content": [{ "type": "tool_use", "id": "t", "name": name, "input": input }] }
        })
        .to_string()
    }

    fn run(lines: &[String], started: Option<i64>, now_min: i64) -> Wakeups {
        let text = lines.join("\n");
        scan(text.as_bytes(), started, T0_MS + now_min * 60_000)
    }

    #[test]
    fn timestamp_helper_matches_the_constant() {
        assert_eq!(at(0), T0);
    }

    #[test]
    fn a_recurring_cron_is_pending_until_deleted() {
        let made = create(0, "abc", true, 13);
        let w = run(std::slice::from_ref(&made), None, 600);
        assert_eq!(w.crons.keys().collect::<Vec<_>>(), ["abc"]);
        let w = run(
            &[
                made,
                call(5, "CronDelete", serde_json::json!({ "id": "abc" })),
            ],
            None,
            600,
        );
        assert!(w.is_empty());
    }

    #[test]
    fn a_one_shot_cron_is_done_once_it_has_fired() {
        let lines = [create(0, "one", false, 30)];
        assert!(!run(&lines, None, 20).is_empty());
        assert!(run(&lines, None, 31).is_empty());
    }

    #[test]
    fn what_an_earlier_process_scheduled_does_not_count() {
        let lines = [create(0, "old", true, 13)];
        assert!(run(&lines, Some(T0_MS + 60_000), 120).is_empty());
    }

    #[test]
    fn the_latest_wakeup_wins_and_stop_clears_it() {
        let first = call(
            0,
            "ScheduleWakeup",
            serde_json::json!({ "delaySeconds": 1200 }),
        );
        let w = run(std::slice::from_ref(&first), None, 10);
        assert_eq!(w.wakeup_at, Some(T0_MS + 20 * 60_000));
        assert!(run(std::slice::from_ref(&first), None, 21).is_empty());
        let stop = call(5, "ScheduleWakeup", serde_json::json!({ "stop": true }));
        assert!(run(&[first, stop], None, 10).is_empty());
    }

    #[test]
    fn sidechain_and_replayed_entries_are_ignored() {
        let mut side: Value = serde_json::from_str(&create(0, "sub", true, 13)).unwrap();
        side["isSidechain"] = Value::Bool(true);
        let mut replay: Value = serde_json::from_str(&create(0, "copy", true, 13)).unwrap();
        replay.as_object_mut().unwrap().remove("timestamp");
        assert!(run(&[side.to_string(), replay.to_string()], None, 60).is_empty());
    }
}
