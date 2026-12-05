//! Read marks: when the user last opened a session in the web UI (`fleet read`), so the views
//! can tell a session whose model replied since (`unread` on its `fleet list` row).
//!
//! A session is unread when it has replied (`replied_at`, its last finished turn) after its
//! read mark; with no mark, after its agent process started, so a resumed session's old
//! replies do not count but a spawned session that answered before it was ever opened does.
//!
//! Marks live on the session's own host, in `$FLEET_READ_STATE`, else
//! `${XDG_STATE_HOME:-~/.local/state}/fleet/read.json`: `{ "reads": [{ sessionId, at }] }`,
//! newest first, the last [`KEEP`] kept. A mark outlives its session (a restored session keeps it).

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::core::discovery::Session;
use crate::error::{Error, Result};

/// How many marks the file keeps (the newest).
pub const KEEP: usize = 2000;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ReadMark {
    pub session_id: String,
    /// When it was opened (ms epoch).
    pub at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    pub reads: Vec<ReadMark>,
}

pub fn state_path() -> PathBuf {
    if let Some(p) = std::env::var_os("FLEET_READ_STATE").filter(|p| !p.is_empty()) {
        return PathBuf::from(crate::core::tools::expand_tilde(&p.to_string_lossy()));
    }
    let base = std::env::var_os("XDG_STATE_HOME")
        .filter(|p| !p.is_empty())
        .map(|p| PathBuf::from(crate::core::tools::expand_tilde(&p.to_string_lossy())))
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_default()
                .join(".local")
                .join("state")
        });
    base.join("fleet").join("read.json")
}

pub fn load() -> State {
    std::fs::read_to_string(state_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save(st: &State) -> Result<()> {
    let p = state_path();
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = p.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, serde_json::to_string(st)?)?;
    std::fs::rename(&tmp, &p)?;
    Ok(())
}

/// Mark session `s` read at `now`. → the mark.
pub fn mark(s: &Session, now: i64) -> Result<ReadMark> {
    let sid = s
        .session_id
        .clone()
        .filter(|i| !i.is_empty() && !i.starts_with("pid-"))
        .ok_or_else(|| Error::Other("this session has no session id yet".into()))?;
    let m = ReadMark {
        session_id: sid,
        at: now,
    };
    let mut st = load();
    st.reads.retain(|x| x.session_id != m.session_id);
    st.reads.insert(0, m.clone());
    st.reads.truncate(KEEP);
    save(&st)?;
    Ok(m)
}

/// Pure: the model replied after the user last opened `s` (`read_at`), or, never opened,
/// after its process started.
pub fn is_unread(s: &Session, read_at: Option<i64>) -> bool {
    let Some(replied) = s.replied_at else {
        return false;
    };
    replied > read_at.or(s.started_at).unwrap_or(0)
}

/// Put `read_at` and `unread` on every row. Read-only.
pub fn stamp_reads(rows: &mut [Session]) {
    let st = load();
    for r in rows.iter_mut() {
        r.read_at = r
            .session_id
            .as_deref()
            .and_then(|id| st.reads.iter().find(|m| m.session_id == id).map(|m| m.at));
        r.unread = is_unread(r, r.read_at);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(started: Option<i64>, replied: Option<i64>) -> Session {
        Session {
            session_id: Some("abc".into()),
            status: "idle".into(),
            started_at: started,
            replied_at: replied,
            ..Default::default()
        }
    }

    #[test]
    fn unread_means_a_reply_after_the_last_open() {
        // No reply yet: never unread.
        assert!(!is_unread(&row(Some(1_000), None), None));
        // Never opened, replied after it started (spawned, answered): unread.
        assert!(is_unread(&row(Some(1_000), Some(2_000)), None));
        // Never opened, its replies all before this process (a resumed session): read.
        assert!(!is_unread(&row(Some(3_000), Some(2_000)), None));
        // Opened after the reply: read; a reply after the open: unread again.
        assert!(!is_unread(&row(Some(1_000), Some(2_000)), Some(2_500)));
        assert!(is_unread(&row(Some(1_000), Some(3_000)), Some(2_500)));
        // A mark older than the process start still decides (a reply it never saw).
        assert!(is_unread(&row(Some(5_000), Some(4_000)), Some(3_000)));
    }

    #[test]
    fn mark_needs_a_session_id() {
        let mut s = row(None, None);
        s.session_id = Some("pid-12".into());
        assert!(mark(&s, 1).is_err());
        s.session_id = None;
        assert!(mark(&s, 1).is_err());
    }
}
