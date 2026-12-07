//! Lanes: a handful of kinds of work the user defines up front (`grouping.lanes`, e.g. "My
//! work" and "Reviewing"), and every live session in exactly one of them.
//!
//! Lanes ride on the smart-grouping pass ([`crate::core::grouping`]): the same incremental,
//! fingerprinted run and the same model call place a session in a topic group *and* a lane.
//! Where a session goes, first match wins:
//! 1. **manual** — the user pinned it; no pass ever changes that until it is unpinned;
//! 2. **rule** — a lane's rules match (no model call);
//! 3. **llm** — the model picks a lane from the lanes' descriptions;
//! 4. **fallback** — the default lane, when the model is off, failed or skipped it; placed
//!    again once the model is back.
//!
//! A lane assignment is kept while the session's fingerprint is unchanged, so a session
//! moves lanes on its own only when its work visibly changes. A change of the lanes config
//! places every session that is not pinned again.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::grouping::{Item, Observed, PrHint};
use crate::core::naming::input_hash;

/// Characters of a lane id, label and description.
pub const MAX_ID: usize = 32;
pub const MAX_LABEL: usize = 48;
pub const MAX_DESCRIPTION: usize = 300;
/// Lanes one config may define.
pub const MAX_LANES: usize = 12;

pub const MANUAL: &str = "manual";
pub const RULE: &str = "rule";
pub const LLM: &str = "llm";
pub const FALLBACK: &str = "fallback";

/// One rule of a lane: every field it sets must match (case-insensitive); a lane matches when
/// any of its rules does.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Rule {
    /// `mine`, `others` or `any`: the session works on a pull request (linked by the web
    /// server) by the user, by someone else, or by anyone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<String>,
    /// Text the first prompt contains.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// Text the cwd contains.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Text the session's name or title contains.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The session's host, exactly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Lane {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub default: bool,
    pub rules: Vec<Rule>,
}

/// The lanes when `grouping.lanes` is absent.
pub fn default_lanes() -> Vec<Lane> {
    vec![
        Lane {
            id: "mine".into(),
            label: "My work".into(),
            description: Some(
                "The developer's own work: features, fixes, research, tooling, writing.".into(),
            ),
            default: true,
            rules: vec![],
        },
        Lane {
            id: "review".into(),
            label: "Reviewing".into(),
            description: Some(
                "Reviewing or testing someone else's work: their pull request, branch or change."
                    .into(),
            ),
            default: false,
            rules: vec![Rule {
                pr: Some("others".into()),
                ..Default::default()
            }],
        },
    ]
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
}

fn one_line(s: &str, cap: usize) -> Option<String> {
    let out: String = s
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(cap)
        .collect();
    let out = out.trim().to_string();
    (!out.is_empty()).then_some(out)
}

fn parse_rule(v: &Value, at: &str, warn: &mut Vec<String>) -> Option<Rule> {
    let Some(o) = v.as_object() else {
        warn.push(format!("{at}: a rule must be an object"));
        return None;
    };
    let text = |k: &str| {
        o.get(k)
            .and_then(Value::as_str)
            .and_then(|s| one_line(s, 200))
    };
    let pr = text("pr").map(|p| p.to_ascii_lowercase());
    if let Some(p) = &pr
        && !matches!(p.as_str(), "mine" | "others" | "any")
    {
        warn.push(format!("{at}.pr: \"{p}\" is not mine, others or any"));
        return None;
    }
    let r = Rule {
        pr,
        prompt: text("prompt"),
        cwd: text("cwd"),
        name: text("name"),
        host: text("host"),
    };
    if r == Rule::default() {
        warn.push(format!("{at}: an empty rule matches nothing"));
        return None;
    }
    Some(r)
}

/// `grouping.lanes` → the lanes, and a warning per part that was left out. Absent (or
/// `null`) is [`default_lanes`]; `[]` turns lanes off. A bad lane is skipped, never the
/// whole list.
pub fn from_config(v: Option<&Value>) -> (Vec<Lane>, Vec<String>) {
    let mut warn = Vec::new();
    let list = match v {
        None | Some(Value::Null) => return (default_lanes(), warn),
        Some(Value::Array(a)) => a,
        Some(other) => {
            warn.push(format!(
                "grouping.lanes must be a list, not {other}: using the default lanes"
            ));
            return (default_lanes(), warn);
        }
    };
    let mut lanes: Vec<Lane> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();
    for (i, l) in list.iter().enumerate() {
        let at = format!("grouping.lanes[{i}]");
        let Some(o) = l.as_object() else {
            warn.push(format!("{at}: a lane must be an object"));
            continue;
        };
        let id = o.get("id").and_then(Value::as_str).unwrap_or("").trim();
        if !valid_id(id) {
            warn.push(format!(
                "{at}.id: \"{id}\" must be 1-{MAX_ID} of a-z, 0-9, - and _"
            ));
            continue;
        }
        if !ids.insert(id.to_string()) {
            warn.push(format!("{at}.id: \"{id}\" is taken"));
            continue;
        }
        if lanes.len() >= MAX_LANES {
            warn.push(format!("{at}: at most {MAX_LANES} lanes"));
            break;
        }
        let label = o
            .get("label")
            .and_then(Value::as_str)
            .and_then(|s| one_line(s, MAX_LABEL))
            .unwrap_or_else(|| id.to_string());
        let description = o
            .get("description")
            .and_then(Value::as_str)
            .and_then(|s| one_line(s, MAX_DESCRIPTION));
        let rules = match o.get("rules") {
            None | Some(Value::Null) => vec![],
            Some(Value::Array(rs)) => rs
                .iter()
                .enumerate()
                .filter_map(|(j, r)| parse_rule(r, &format!("{at}.rules[{j}]"), &mut warn))
                .collect(),
            Some(_) => {
                warn.push(format!("{at}.rules must be a list"));
                vec![]
            }
        };
        lanes.push(Lane {
            id: id.to_string(),
            label,
            description,
            default: o.get("default").and_then(Value::as_bool) == Some(true),
            rules,
        });
    }
    // Exactly one default: the first marked one, else the first lane.
    let first = lanes.iter().position(|l| l.default).unwrap_or(0);
    for (i, l) in lanes.iter_mut().enumerate() {
        l.default = i == first;
    }
    (lanes, warn)
}

pub fn default_lane(lanes: &[Lane]) -> Option<&Lane> {
    lanes.iter().find(|l| l.default).or(lanes.first())
}

/// Changes whenever anything the placement depends on changes.
pub fn config_hash(lanes: &[Lane]) -> String {
    input_hash(&serde_json::to_string(lanes).unwrap_or_default())
}

fn contains(hay: Option<&str>, needle: &str) -> bool {
    hay.is_some_and(|h| h.to_lowercase().contains(&needle.to_lowercase()))
}

impl Rule {
    pub fn matches(&self, it: &Item) -> bool {
        if let Some(p) = &self.pr {
            let ok = match (&it.pr, p.as_str()) {
                (Some(h), "mine") => h.mine,
                (Some(h), "others") => !h.mine,
                (Some(_), "any") => true,
                _ => false,
            };
            if !ok {
                return false;
            }
        }
        if let Some(t) = &self.prompt
            && !contains(it.title.as_deref(), t)
        {
            return false;
        }
        if let Some(t) = &self.cwd
            && !contains(it.cwd.as_deref(), t)
        {
            return false;
        }
        if let Some(t) = &self.name
            && !(contains(it.name.as_deref(), t)
                || contains(it.gen_title.as_deref(), t)
                || contains(it.display_title.as_deref(), t))
        {
            return false;
        }
        if let Some(h) = &self.host
            && !it.host.eq_ignore_ascii_case(h)
        {
            return false;
        }
        true
    }
}

/// The first lane (in config order) with a matching rule.
pub fn by_rules<'a>(lanes: &'a [Lane], it: &Item) -> Option<&'a Lane> {
    lanes.iter().find(|l| l.rules.iter().any(|r| r.matches(it)))
}

// --- state -------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Assignment {
    pub host: String,
    pub id: String,
    pub lane: String,
    /// `manual`, `rule`, `llm` or `fallback`.
    pub source: String,
    /// The session's grouping fingerprint when placed; `""` = place it again.
    pub fingerprint: String,
    /// Its pull request when placed: `mine`, `others`, or absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<String>,
    #[serde(default)]
    pub assigned_at: i64,
}

pub fn pr_class(h: Option<&PrHint>) -> Option<String> {
    h.map(|h| if h.mine { "mine" } else { "others" }.to_string())
}

/// Does this session need a lane (again)? Pinned ones never do; otherwise a new session, a
/// changed fingerprint, a pull request it was not placed with, or (with the model) a
/// fallback placement.
pub fn needs_lane(a: Option<&Assignment>, it: &Item, allow_llm: bool) -> bool {
    let Some(a) = a else { return true };
    if a.source == MANUAL {
        return false;
    }
    if a.fingerprint != it.fingerprint() {
        return true;
    }
    // A pull request that shows up (or changes hands) is news; one that leaves the PR list
    // (approved, merged) is not: the session stays where it is.
    if let Some(now) = pr_class(it.pr.as_ref())
        && a.pr.as_deref() != Some(now.as_str())
    {
        return true;
    }
    allow_llm && a.source == FALLBACK
}

pub fn assign(
    map: &mut BTreeMap<String, Assignment>,
    it: &Item,
    lane: &str,
    source: &str,
    now: i64,
) {
    map.insert(
        it.key(),
        Assignment {
            host: it.host.clone(),
            id: it.id.clone(),
            lane: lane.to_string(),
            source: source.to_string(),
            fingerprint: it.fingerprint(),
            pr: pr_class(it.pr.as_ref()),
            assigned_at: now,
        },
    );
}

/// Drop what a pass can no longer stand behind: everything not pinned when the lanes config
/// changed, a lane that is gone, and sessions gone from a host that answered.
/// Returns how many assignments were dropped.
pub fn prune(
    map: &mut BTreeMap<String, Assignment>,
    stored_hash: &mut Option<String>,
    lanes: &[Lane],
    obs: &Observed,
) -> usize {
    let before = map.len();
    if lanes.is_empty() {
        map.clear();
        *stored_hash = None;
        return before;
    }
    let hash = config_hash(lanes);
    let changed = stored_hash.as_deref() != Some(hash.as_str());
    *stored_hash = Some(hash);
    let ids: HashSet<&str> = lanes.iter().map(|l| l.id.as_str()).collect();
    let live: HashSet<String> = obs.items.iter().map(Item::key).collect();
    map.retain(|k, a| {
        ids.contains(a.lane.as_str())
            && (!changed || a.source == MANUAL)
            && (!obs.hosts_ok.contains(&a.host) || live.contains(k) || obs.dormant.contains(k))
    });
    before - map.len()
}

/// Pin `host/id` to `lane`, or with `None` unpin it (the next pass places it again).
pub fn set_lane(
    map: &mut BTreeMap<String, Assignment>,
    lanes: &[Lane],
    host: &str,
    id: &str,
    lane: Option<&str>,
    now: i64,
) -> std::result::Result<(), String> {
    if lanes.is_empty() {
        return Err("lanes are off (grouping.lanes is empty)".into());
    }
    let key = format!("{host}/{id}");
    match lane {
        Some(l) => {
            if !lanes.iter().any(|x| x.id == l) {
                let known: Vec<&str> = lanes.iter().map(|x| x.id.as_str()).collect();
                return Err(format!("no lane {l} (one of: {})", known.join(", ")));
            }
            let prev = map.remove(&key);
            map.insert(
                key,
                Assignment {
                    host: host.into(),
                    id: id.into(),
                    lane: l.into(),
                    source: MANUAL.into(),
                    fingerprint: prev
                        .as_ref()
                        .map(|a| a.fingerprint.clone())
                        .unwrap_or_default(),
                    pr: prev.and_then(|a| a.pr),
                    assigned_at: now,
                },
            );
        }
        None => {
            if let Some(a) = map.get_mut(&key)
                && a.source == MANUAL
            {
                a.source = LLM.into();
                a.fingerprint.clear();
                a.assigned_at = now;
            }
        }
    }
    Ok(())
}

// --- the view ----------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LaneMember {
    pub host: String,
    pub id: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LaneView {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub default: bool,
    pub members: Vec<LaneMember>,
}

/// Every configured lane in config order, members by key.
pub fn view(map: &BTreeMap<String, Assignment>, lanes: &[Lane]) -> Vec<LaneView> {
    lanes
        .iter()
        .map(|l| LaneView {
            id: l.id.clone(),
            label: l.label.clone(),
            description: l.description.clone(),
            default: l.default,
            members: map
                .values()
                .filter(|a| a.lane == l.id)
                .map(|a| LaneMember {
                    host: a.host.clone(),
                    id: a.id.clone(),
                    source: a.source.clone(),
                })
                .collect(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(host: &str, id: &str, title: &str, pr: Option<bool>) -> Item {
        Item {
            host: host.into(),
            id: id.into(),
            name: Some(id.into()),
            cwd: Some("~/Code/project".into()),
            title: Some(title.into()),
            pr: pr.map(|mine| PrHint {
                pr: "acme/app#1".into(),
                author: if mine { "me" } else { "alice" }.into(),
                mine,
            }),
            ..Default::default()
        }
    }

    #[test]
    fn absent_config_is_the_default_lanes_and_empty_turns_them_off() {
        let (l, w) = from_config(None);
        assert_eq!(
            l.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(),
            ["mine", "review"]
        );
        assert!(l[0].default && !l[1].default && w.is_empty());
        assert!(from_config(Some(&json!([]))).0.is_empty());
    }

    #[test]
    fn bad_lanes_are_skipped_with_a_warning_and_one_default_remains() {
        let v = json!([
            { "id": "Bad Id" },
            { "id": "ops", "label": "  Ops   work ", "rules": [{ "cwd": "infra" }, { "pr": "maybe" }, {}] },
            { "id": "ops" },
            { "id": "review", "default": true },
            { "id": "x", "default": true },
        ]);
        let (l, w) = from_config(Some(&v));
        assert_eq!(
            l.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(),
            ["ops", "review", "x"]
        );
        assert_eq!(l[0].label, "Ops work");
        assert_eq!(l[0].rules.len(), 1);
        assert_eq!(
            l.iter()
                .filter(|x| x.default)
                .map(|x| x.id.as_str())
                .collect::<Vec<_>>(),
            ["review"]
        );
        assert_eq!(w.len(), 4, "{w:?}");
        assert!(from_config(Some(&json!("nope"))).1[0].contains("must be a list"));
    }

    #[test]
    fn rules_match_every_field_they_set() {
        let lanes = default_lanes();
        assert_eq!(
            by_rules(&lanes, &item("laptop", "a", "x", Some(false))).map(|l| l.id.as_str()),
            Some("review")
        );
        assert!(by_rules(&lanes, &item("laptop", "a", "x", Some(true))).is_none());
        assert!(by_rules(&lanes, &item("laptop", "a", "x", None)).is_none());
        let r = Rule {
            prompt: Some("REVIEW".into()),
            host: Some("laptop".into()),
            ..Default::default()
        };
        assert!(r.matches(&item("laptop", "a", "please review this", None)));
        assert!(!r.matches(&item("workstation", "a", "please review this", None)));
    }

    #[test]
    fn a_session_is_placed_again_only_when_its_work_changed() {
        let it = item("laptop", "a", "x", None);
        let mut m = BTreeMap::new();
        assign(&mut m, &it, "mine", LLM, 1);
        let a = m.get(&it.key());
        assert!(!needs_lane(a, &it, true));
        let pr = item("laptop", "a", "x", Some(false));
        assert!(needs_lane(a, &pr, true), "a pull request showed up");
        assign(&mut m, &pr, "review", RULE, 2);
        assert!(
            !needs_lane(m.get(&it.key()), &it, true),
            "the pull request left the list"
        );
        assign(&mut m, &it, "mine", FALLBACK, 3);
        assert!(needs_lane(m.get(&it.key()), &it, true));
        assert!(!needs_lane(m.get(&it.key()), &it, false));
    }

    #[test]
    fn pinning_holds_and_unpinning_places_again() {
        let lanes = default_lanes();
        let it = item("laptop", "a", "x", None);
        let mut m = BTreeMap::new();
        assign(&mut m, &it, "mine", LLM, 1);
        set_lane(&mut m, &lanes, "laptop", "a", Some("review"), 2).unwrap();
        let changed = item("laptop", "a", "something else", None);
        assert!(!needs_lane(m.get(&it.key()), &changed, true));
        assert!(
            set_lane(&mut m, &lanes, "laptop", "a", Some("nope"), 3)
                .unwrap_err()
                .starts_with("no lane nope")
        );
        set_lane(&mut m, &lanes, "laptop", "a", None, 4).unwrap();
        assert_eq!(m[&it.key()].lane, "review", "stays until the next pass");
        assert!(needs_lane(m.get(&it.key()), &it, false));
        assert!(set_lane(&mut m, &[], "laptop", "a", None, 5).is_err());
    }

    #[test]
    fn a_config_change_drops_all_but_pinned_assignments() {
        let lanes = default_lanes();
        let a = item("laptop", "a", "x", None);
        let b = item("laptop", "b", "y", None);
        let obs = Observed {
            hosts_ok: ["laptop".to_string()].into(),
            items: vec![a.clone(), b.clone()],
            ..Default::default()
        };
        let mut m = BTreeMap::new();
        let mut h = None;
        assert_eq!(prune(&mut m, &mut h, &lanes, &obs), 0);
        assign(&mut m, &a, "mine", LLM, 1);
        set_lane(&mut m, &lanes, "laptop", "b", Some("review"), 1).unwrap();
        assert_eq!(prune(&mut m, &mut h, &lanes, &obs), 0, "same config");
        let mut other = lanes.clone();
        other[0].description = Some("changed".into());
        assert_eq!(prune(&mut m, &mut h, &other, &obs), 1);
        assert_eq!(m.keys().cloned().collect::<Vec<_>>(), ["laptop/b"]);
        // Gone from a host that answered.
        let empty = Observed {
            hosts_ok: ["laptop".to_string()].into(),
            ..Default::default()
        };
        assert_eq!(prune(&mut m, &mut h, &other, &empty), 1);
    }
}
